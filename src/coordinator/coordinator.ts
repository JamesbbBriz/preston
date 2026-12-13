import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Outbox } from "../channels/outbox.js";
import type { ChannelKind } from "../channels/types.js";
import { type Clock, isoNow, type Timer } from "../clock.js";
import type { ConfigManager } from "../config/config.js";
import {
  type Config,
  type CoordinatorAgent,
  canCoordinate,
  coordinatorSettings,
} from "../config/schema.js";
import type { GoalEvent } from "../goals/engine.js";
import { signInHow } from "../goals/messages.js";
import type { GoalStore } from "../goals/store.js";
import { coordinatorLanguageGuidance, pick } from "../i18n/index.js";
import { errorMessage, type Logger } from "../log.js";
import { COORDINATOR_RUN_ID } from "../mcp/names.js";
import type { Tokens } from "../mcp/tools.js";
import { COORDINATOR_GUIDANCE } from "../prompts/coordinator.js";
import { GRILLING_GUIDANCE } from "../prompts/grilling.js";
import { TEACHING_GUIDANCE } from "../prompts/teaching.js";
import type { Questions } from "../questions/questions.js";
import { COORDINATOR_OWNER, type QuotaMonitor } from "../quota/monitor.js";
import type { Bucket } from "../quota/store.js";
import { formatResetTime } from "../quota/time.js";
import { type Db, one, run, transaction } from "../store/db.js";
import type { ProcessTracker } from "../supervisor/processes.js";
import type { ModelCatalog } from "../workers/models.js";
import { type Adapters, agentLabel } from "../workers/registry.js";
import type { AgentKind, McpLaunchSpec, RunHandle, WorkerEvent } from "../workers/types.js";
import type { Inbox } from "./inbox.js";
import { type CoordinatorInput, renderInput } from "./input.js";

export { COORDINATOR_DEFAULTS } from "../workers/models.js";

export interface ReplyTarget {
  channel: ChannelKind;
  conversationId: string;
  ref?: string;
}

/** The invocation in progress, visible to coordinator tools. */
export interface Invocation {
  input: CoordinatorInput;
  replyTo: ReplyTarget | undefined;
  /** The agent whose CLI is serving this invocation. */
  agent: AgentKind;
}

export interface CoordinatorDeps {
  db: Db;
  adapters: Adapters;
  config: ConfigManager;
  store: GoalStore;
  questions: Questions;
  outbox: Outbox;
  inbox: Inbox;
  quota: QuotaMonitor;
  processes: ProcessTracker;
  tokens: Tokens;
  clock: Clock;
  log: Logger;
  workdir: string;
  transcriptsDir: string;
  mcpLaunch(token: string): McpLaunchSpec;
  /** Goal events still waiting for a decision (raised again when the Coordinator can run). */
  pendingGoalEvents(): GoalEvent[];
  /** A Goal event invocation finished; the engine applies its fallback if nothing was decided. */
  goalEventHandled(event: GoalEvent): void;
  models: ModelCatalog;
  /**
   * Stable context appended to the system prompt on every invocation (standing orders, what is
   * known about the user). Unchanged text keeps prompt caching effective.
   */
  contextBlocks?(): string[];
}

type TurnEnd = Exclude<WorkerEvent, { type: "activity" | "message" | "exited" | "started" }>;

/**
 * Preston's reasoning step: one persistent agent Session, resumed with a new input per
 * invocation. Invocations are serialised. The final text answers the originating Channel;
 * for events nothing is sent except what the Coordinator sends through its tools.
 *
 * Owner messages come from the durable inbox and are marked handled only with their reply.
 * While the Coordinator's agent is out of quota (or signed out), messages wait there, answered
 * deterministically that they are queued, unless another agent the user allowed has headroom.
 */
export class Coordinator {
  private queue: Promise<void> = Promise.resolve();
  private active: Invocation | undefined;
  private readonly busyListeners = new Set<(busy: boolean, target?: ReplyTarget) => void>();
  private handle: RunHandle | undefined;
  private stopping = false;
  private invocations = 0;
  /** Inbox messages and Goal events already queued in this process. */
  private queued = new Set<string>();
  private retries = new Set<Timer>();

  constructor(private readonly deps: CoordinatorDeps) {}

  submit(input: CoordinatorInput, options: { probe?: boolean } = {}): boolean {
    const key = queueKey(input);
    if (key) {
      if (this.queued.has(key)) return false;
      this.queued.add(key);
    }
    this.queue = this.queue
      .then(() => this.invoke(input, options.probe ?? false))
      .catch((err) => this.deps.log.error("coordinator invocation failed", { error: err }))
      .finally(() => {
        if (key) this.queued.delete(key);
      });
    return true;
  }

  /**
   * Submits everything still waiting: unhandled inbox messages (oldest first) and Goal events.
   * With `probe`, only the oldest item, to find out whether the agent has quota again.
   */
  resume(probe = false): boolean {
    if (this.stopping) return false;
    const inputs: CoordinatorInput[] = [
      ...this.deps.inbox.pending().map(
        (m): CoordinatorInput => ({
          kind: "message",
          message: m.message,
          inboundId: m.id,
          replayed: m.attempts > 0,
        }),
      ),
      ...this.deps.pendingGoalEvents().map((e): CoordinatorInput => ({ kind: "goal_event", ...e })),
    ];
    let submitted = false;
    for (const input of probe ? inputs.slice(0, 1) : inputs) {
      submitted = this.submit(input, { probe }) || submitted;
    }
    return submitted;
  }

  current(): Invocation | undefined {
    return this.active;
  }

  /** The Coordinator is thinking on this agent's CLI right now. */
  usesAgent(agent: AgentKind): boolean {
    return this.active?.agent === agent;
  }

  /** Resolves when every submitted invocation has finished. */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Tells `listener` whenever the Coordinator starts or stops thinking; returns an unsubscribe. */
  onBusyChange(listener: (busy: boolean, target?: ReplyTarget) => void): () => void {
    this.busyListeners.add(listener);
    return () => this.busyListeners.delete(listener);
  }

  isBusy(): boolean {
    return this.active !== undefined;
  }

  /** `target` is the conversation being answered, so a Channel can show "typing…" there. */
  private setBusy(busy: boolean, target?: ReplyTarget): void {
    for (const listener of this.busyListeners) listener(busy, target);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.retries) timer.cancel();
    await this.handle?.interrupt();
    await this.queue;
  }

  private async invoke(
    input: CoordinatorInput,
    probe: boolean,
    afterFallback = false,
    freshSession = false,
  ): Promise<void> {
    if (this.stopping) return;
    const { config, questions, store, tokens, log, quota } = this.deps;
    if (input.kind === "message" && input.inboundId !== undefined) {
      if (!this.deps.inbox.get(input.inboundId)) return; // Handled meanwhile.
    }
    const question =
      input.kind === "worker_question" ? questions.find(input.questionId) : undefined;
    if (input.kind === "worker_question" && question?.state !== "pending_coordinator") return;

    const replyTo = replyTarget(input);
    const currentConfig = config.get();
    const settings = currentConfig.coordinator;
    const settingsVersion = config.version();
    const primary = resolveCoordinatorAgent(currentConfig, this.deps.adapters);
    if (!primary) {
      this.answer(
        input,
        replyTo,
        pick({
          en: "I don't have an agent to think with yet. Run `preston` in a terminal to finish setting me up.",
          "zh-CN": "我还没有可用来思考的助手。请在终端运行 `preston` 完成设置。",
        }),
      );
      this.escalateUnhandled(input);
      this.finishEvent(input);
      return;
    }

    let agent = primary;
    const block = quota.coordinatorBlock(primary);
    if (block && !probe) {
      const alternative = await this.alternative(primary);
      if (this.stopping) return;
      if (!alternative) {
        this.defer(input, replyTo, primary, block);
        return;
      }
      agent = alternative;
    }
    const adapter = this.deps.adapters.get(agent);
    if (!adapter) return;

    const token = tokens.mint({ role: "coordinator" });
    const resumeSessionId = freshSession ? undefined : store.latestSession("coordinator", agent);
    const prompt = renderInput(
      input,
      {
        time: isoNow(this.deps.clock),
        goals: store.listGoals({ finishedLimit: 3 }),
        openQuestions: questions.open(),
      },
      question,
    );
    // Each agent uses its own coordinator override first; top-level settings apply only to the
    // primary agent so quota failover does not send one provider's model name to another.
    const resolved = await this.deps.models.coordinator(
      agent,
      coordinatorSettings(settings, agent, primary),
    );
    const { model, effort } = resolved;
    mkdirSync(this.deps.workdir, { recursive: true });
    if (input.kind === "message" && input.inboundId !== undefined) {
      this.deps.inbox.started(input.inboundId);
    }
    this.active = { input, replyTo, agent };
    this.setBusy(true, replyTo);
    let end: TurnEnd | undefined;
    let sessionStarted = false;
    let tracking: Promise<void> = Promise.resolve();
    try {
      const handle = adapter.startRun({
        runId: COORDINATOR_RUN_ID,
        workdir: this.deps.workdir,
        prompt,
        resumeSessionId,
        appendSystemPrompt: [
          COORDINATOR_GUIDANCE,
          GRILLING_GUIDANCE,
          TEACHING_GUIDANCE,
          coordinatorLanguageGuidance(config.get().language),
          ...(this.deps.contextBlocks?.() ?? []),
        ]
          .filter(Boolean)
          .join("\n\n"),
        model,
        effort,
        mcp: this.deps.mcpLaunch(token),
        access: "tools_only",
        transcriptPath: join(
          this.deps.transcriptsDir,
          "coordinator",
          `invocation-${++this.invocations}.log`,
        ),
      });
      this.handle = handle;
      let trackedPid: number | undefined;
      const trackPid = () => {
        const pid = handle.processId?.();
        if (pid === undefined || pid === trackedPid) return;
        trackedPid = pid;
        tracking = this.deps.processes
          .track(COORDINATOR_OWNER, agent, pid)
          .catch((err) => log.warn("could not record the coordinator process", { error: err }));
      };
      trackPid();
      for await (const event of handle.events) {
        trackPid();
        if (event.type === "started") {
          sessionStarted = true;
          store.recordSession(agent, event.sessionId, "coordinator", this.deps.workdir);
        } else if (event.type === "activity" || event.type === "message") {
          quota.progress(COORDINATOR_OWNER);
        } else if (event.type !== "exited") {
          end ??= event;
        }
      }
    } catch (err) {
      end ??= {
        type: "failed",
        at: isoNow(this.deps.clock),
        error: errorMessage(err),
        retryable: true,
      };
    } finally {
      this.active = undefined;
      this.handle = undefined;
      this.setBusy(false, replyTo);
      tokens.revoke(token);
      await tracking;
      // On shutdown the record stays: the next start verifies the process really is gone.
      if (!this.stopping) this.deps.processes.untrack(COORDINATOR_OWNER);
    }
    // An interrupted invocation leaves its message in the inbox, to be replayed on restart.
    if (this.stopping) return;

    if (
      end?.type === "failed" &&
      !afterFallback &&
      isModelFailure(end.error) &&
      (await this.fallBackToGoodSettings(agent, primary, settings, end.error))
    ) {
      // Same input again, now with the settings that worked.
      return this.invoke(input, probe, true);
    }

    // A Session that cannot be resumed (a newer CLI version cannot read it) is replaced by a new
    // one; the Coordinator's memory, standing orders and the Goal list do not live in it.
    if (resumeSessionId && !sessionStarted && (!end || end.type === "failed")) {
      log.warn("coordinator session could not be resumed; starting a new one", {
        agent,
        error: end?.type === "failed" ? end.error : undefined,
      });
      return this.invoke(input, probe, afterFallback, true);
    }

    switch (end?.type) {
      case "completed":
        quota.progress(COORDINATOR_OWNER);
        if (agent === primary && !resolved.note) this.recordGoodSettings(settingsVersion);
        this.answer(input, replyTo, end.finalText.trim());
        if (!replyTo && end.finalText.trim())
          log.debug("coordinator event reply not sent", { kind: input.kind });
        break;
      case "quota_blocked": {
        log.warn("coordinator out of quota", {
          agent,
          bucket: end.bucket,
          kind: end.kind,
          resetsAt: end.resetsAt,
        });
        if (end.kind === "rate_limit") {
          quota.turnEnded(COORDINATOR_OWNER);
          this.retryLater(input);
          return;
        }
        const bucket = quota.runBlocked({
          owner: COORDINATOR_OWNER,
          agent,
          bucket: end.bucket,
          kind: end.kind,
          resetsAt: end.resetsAt,
          detail: end.detail,
        });
        this.defer(input, replyTo, agent, bucket);
        return;
      }
      case "auth_error": {
        log.warn("coordinator agent needs sign-in", { agent, detail: end.detail });
        const bucket = quota.authBroken({ owner: COORDINATOR_OWNER, agent, detail: end.detail });
        this.defer(input, replyTo, agent, bucket);
        return;
      }
      default:
        quota.turnEnded(COORDINATOR_OWNER);
        log.warn("coordinator turn did not complete", { end: end?.type });
        this.answer(
          input,
          replyTo,
          "Something went wrong on my side while thinking about that. Please try again in a moment.",
        );
    }
    this.escalateUnhandled(input);
    this.finishEvent(input);
  }

  /** Remembers that the Coordinator answered with the settings of this config version. */
  private recordGoodSettings(version: number): void {
    const known = one<{ config_version: number }>(
      this.deps.db,
      "SELECT config_version FROM coordinator_good WHERE id = 1",
    );
    if (known?.config_version === version) return;
    run(
      this.deps.db,
      `INSERT INTO coordinator_good (id, config_version, at) VALUES (1, :version, :at)
       ON CONFLICT (id) DO UPDATE SET config_version = :version, at = :at`,
      { version, at: isoNow(this.deps.clock) },
    );
  }

  /**
   * The configured model or effort does not work for this account: go back to the settings the
   * Coordinator last answered with (or the defaults when there are none), tell the user once,
   * and say whether the same input should be tried again.
   */
  private async fallBackToGoodSettings(
    agent: CoordinatorAgent,
    primary: CoordinatorAgent,
    failed: Config["coordinator"],
    error: string,
  ): Promise<boolean> {
    const { config, log } = this.deps;
    const failedSettings = coordinatorSettings(failed, agent, primary);
    if (!failedSettings.model && !failedSettings.effort) return false;
    const version = config.version();
    let target: Config["coordinator"];
    let restoredGood = false;
    let goodVersion: number | undefined;
    let now = "its default model";

    if (agent === primary) {
      goodVersion = one<{ config_version: number }>(
        this.deps.db,
        "SELECT config_version FROM coordinator_good WHERE id = 1",
      )?.config_version;
      const good = goodVersion ? config.at(goodVersion)?.coordinator : undefined;
      const goodPrimary = good
        ? resolveCoordinatorAgent(
            { coordinator: good, agents: config.get().agents },
            this.deps.adapters,
          )
        : undefined;
      const goodSettings =
        good && goodPrimary ? coordinatorSettings(good, goodPrimary, goodPrimary) : undefined;
      const sameAsFailed =
        goodPrimary === agent &&
        goodSettings !== undefined &&
        goodSettings.model === failedSettings.model &&
        goodSettings.effort === failedSettings.effort;
      if (good && goodPrimary && goodSettings && !sameAsFailed) {
        target = good;
        restoredGood = true;
        now = [
          goodSettings.model ?? "its default model",
          goodSettings.effort && `${goodSettings.effort} effort`,
        ]
          .filter(Boolean)
          .join(", ");
      } else {
        target = clearCoordinatorSettings(failed, agent, true);
      }
    } else {
      target = clearCoordinatorSettings(failed, agent, false);
    }

    config.transform(
      (c) => ({ ...c, coordinator: target }),
      `the Coordinator's model did not work, so I went back to ${restoredGood ? "the settings that worked" : "the defaults"}`,
    );
    log.warn("coordinator model failed; reverted", { error, version, goodVersion });
    const was = [failedSettings.model, failedSettings.effort && `${failedSettings.effort} effort`]
      .filter(Boolean)
      .join(", ");
    this.deps.outbox.broadcast({
      kind: "notice",
      text: `I couldn't think with ${was}: ${agentLabel(agent)} says it isn't available on your account. I've gone back to ${now}, so nothing is lost. Tell me if you'd like to try a different model.`,
      dedupeKey: `coordinator-model:${version}`,
    });
    return true;
  }

  /** Another agent the user allowed Preston to balance onto, with quota headroom now. */
  private async alternative(primary: AgentKind): Promise<CoordinatorAgent | undefined> {
    const { agents } = this.deps.config.get();
    if (!agents.balanceByQuota) return undefined;
    for (const agent of agents.enabled) {
      if (agent === primary || !canCoordinate(agent) || !this.deps.adapters.get(agent)) continue;
      if (this.deps.quota.coordinatorBlock(agent)) continue;
      if (await this.deps.quota.headroom(agent)) return agent;
    }
    return undefined;
  }

  /**
   * The Coordinator's agent cannot run now. Messages stay in the inbox and get a deterministic
   * "queued" reply once; Worker questions go straight to the user; Goal events wait.
   */
  private defer(
    input: CoordinatorInput,
    replyTo: ReplyTarget | undefined,
    agent: AgentKind,
    bucket: Bucket,
  ): void {
    if (input.kind === "message" && replyTo) {
      this.deps.outbox.enqueue({
        channel: replyTo.channel,
        conversationId: replyTo.conversationId,
        kind: "reply",
        text: queuedText(agent, bucket, this.deps.clock.now()),
        replyTo: replyTo.ref,
        dedupeKey: input.inboundId !== undefined ? `queued:${input.inboundId}` : undefined,
      });
    } else if (input.kind === "setup" && replyTo) {
      this.reply(replyTo, queuedText(agent, bucket, this.deps.clock.now()));
    }
    this.escalateUnhandled(input);
  }

  /** A brief rate limit: try the same input again shortly; it is still durable meanwhile. */
  private retryLater(input: CoordinatorInput): void {
    const timer = this.deps.clock.setTimeout(() => {
      this.retries.delete(timer);
      if (!this.stopping) this.submit(input);
    }, this.deps.config.get().quota.rateLimitWaitMs);
    this.retries.add(timer);
  }

  private finishEvent(input: CoordinatorInput): void {
    if (input.kind === "goal_event") this.deps.goalEventHandled(input);
  }

  /** A Worker question the Coordinator could not handle goes to the user as asked. */
  private escalateUnhandled(input: CoordinatorInput): void {
    if (input.kind !== "worker_question") return;
    const question = this.deps.questions.find(input.questionId);
    if (question?.state === "pending_coordinator") {
      this.deps.log.info("escalating unhandled worker question", { questionId: question.id });
      this.deps.questions.escalate(question.id, question.text);
    }
  }

  /** Sends the reply (if any) and marks an inbox message handled, in one write. */
  private answer(input: CoordinatorInput, target: ReplyTarget | undefined, text: string): void {
    const inboundId = input.kind === "message" ? input.inboundId : undefined;
    transaction(this.deps.db, () => {
      if (target && text) {
        this.reply(target, text, inboundId !== undefined ? `reply:${inboundId}` : undefined);
      }
      if (inboundId !== undefined) this.deps.inbox.handled(inboundId);
    });
  }

  private reply(target: ReplyTarget, text: string, dedupeKey?: string): void {
    this.deps.outbox.enqueue({
      channel: target.channel,
      conversationId: target.conversationId,
      kind: "reply",
      text,
      replyTo: target.ref,
      dedupeKey,
    });
  }
}

/** The deterministic reply while the Coordinator's own agent cannot think. */
function queuedText(agent: AgentKind, bucket: Bucket, now: number): string {
  const who = agentLabel(agent);
  const fixed = pick({
    en: "You can still say status, stop, pause or resume.",
    "zh-CN": "您仍然可以发送 status、stop、pause 或 resume（或：状态、停止、暂停、继续）。",
  });
  switch (bucket.state) {
    case "auth_broken":
      return pick({
        en: `${who}, the agent I think with, needs you to sign in again. ${signInHow(agent)} I'll answer this once you have. ${fixed}`,
        "zh-CN": `我用来思考的助手 ${who} 需要您重新登录。${signInHow(agent)} 您登录后我会回答这条消息。${fixed}`,
      });
    case "spend_blocked":
      return pick({
        en: `${who}, the agent I think with, has reached its spending limit, so I'll answer this when it has quota again. I won't buy credits. ${fixed}`,
        "zh-CN": `我用来思考的助手 ${who} 已达到消费上限，额度恢复后我会回答这条消息。我不会购买额度。${fixed}`,
      });
    default: {
      const when =
        bucket.resetsAt && Date.parse(bucket.resetsAt) > now
          ? formatResetTime(bucket.resetsAt, now)
          : undefined;
      return pick({
        en: `My own agent (${who}) is out of quota${when ? ` until ${when}` : ""}, so I'll answer this when it's back. ${fixed}`,
        "zh-CN": `我自己的助手（${who}）额度已用完${when ? `，将在 ${when} 恢复` : ""}，恢复后我会回答这条消息。${fixed}`,
      });
    }
  }
}

function queueKey(input: CoordinatorInput): string | undefined {
  if (input.kind === "message" && input.inboundId !== undefined) return `m:${input.inboundId}`;
  if (input.kind === "goal_event") return `e:${input.runId}`;
  if (input.kind === "goal_outcome") return `o:${input.runId}`;
  if (input.kind === "review") return `r:${input.digest.until}`;
  return undefined;
}

function replyTarget(input: CoordinatorInput): ReplyTarget | undefined {
  switch (input.kind) {
    case "message":
      return {
        channel: input.message.channel,
        conversationId: input.message.conversationId,
        ref: input.message.ref,
      };
    case "setup":
      return { channel: input.channel, conversationId: input.conversationId };
    case "worker_question":
    case "goal_event":
    case "goal_outcome":
    case "review":
      return undefined;
  }
}

/**
 * A failure that says the model (or its effort) is not available to this account, as Claude Code
 * and Codex word it. Matched on their messages, never judged by a model.
 */
const MODEL_FAILURE = [
  /issue with the selected model/i,
  /\b(?:unknown|invalid|unsupported|unrecognized) (?:model|effort|reasoning effort)\b/i,
  /\bmodel[_ ]?not[_ ]?found\b/i,
  /\bmodel\b[^.\n]{0,80}\b(?:does not exist|doesn't exist|not found|not available|unavailable|not supported|isn't supported|may not exist)\b/i,
  /\b(?:do not|don't|does not|doesn't) have access to (?:the )?(?:selected )?model\b/i,
  /\beffort\b[^.\n]{0,60}\b(?:not supported|unsupported|invalid|not available)\b/i,
];

export function isModelFailure(error: string): boolean {
  return MODEL_FAILURE.some((pattern) => pattern.test(error));
}

/**
 * The primary agent that does Preston's own thinking: the configured `coordinator.agent`, or else
 * the first enabled Coordinator-capable agent with an adapter (skipping Worker-only agents such
 * as Antigravity, ADR 0003).
 */
export function resolveCoordinatorAgent(
  config: Pick<Config, "coordinator" | "agents">,
  adapters: Pick<Adapters, "get">,
): CoordinatorAgent | undefined {
  const primary =
    config.coordinator.agent ??
    config.agents.enabled.find((a) => canCoordinate(a) && adapters.get(a));
  if (!primary || !canCoordinate(primary) || !adapters.get(primary)) return undefined;
  return primary;
}

function clearCoordinatorSettings(
  coordinator: Config["coordinator"],
  agent: CoordinatorAgent,
  clearTopLevel: boolean,
): Config["coordinator"] {
  const next: Config["coordinator"] = {};
  if (coordinator.agent !== undefined) next.agent = coordinator.agent;
  if (!clearTopLevel) {
    if (coordinator.model !== undefined) next.model = coordinator.model;
    if (coordinator.effort !== undefined) next.effort = coordinator.effort;
  }
  if (agent !== "claude" && coordinator.claude !== undefined) next.claude = coordinator.claude;
  if (agent !== "codex" && coordinator.codex !== undefined) next.codex = coordinator.codex;
  return next;
}
