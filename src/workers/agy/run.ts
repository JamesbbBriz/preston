import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import path from "node:path";
import { MCP_SERVER_NAME } from "../../mcp/names.js";
import {
  type CodexChild,
  type CodexSpawn,
  type ResolvedExecutable,
  shutdownChild,
} from "../codex/process.js";
import type { QuotaReading, RunHandle, StartRunInput, TokenUsage, WorkerEvent } from "../types.js";
import {
  approvePermissionRequest,
  classifyAgyError,
  describeToolUpdate,
  isUsageLimitText,
  splitModelAndEffort,
} from "./mapping.js";
import type {
  AcpPromptResponse,
  AcpRequestPermissionParams,
  AcpSessionResponse,
  AcpSessionUpdate,
} from "./protocol.js";
import {
  AcpConnection,
  AcpConnectionClosedError,
  AcpRpcError,
  type IncomingNotification,
  type IncomingRequest,
} from "./rpc.js";

export interface AgyRunDeps {
  spawn: CodexSpawn;
  exe: ResolvedExecutable;
  env: NodeJS.ProcessEnv;
  now(): Date;
  shutdownGraceMs: number;
  interruptTimeoutMs: number;
  readQuota(): Promise<QuotaReading[]>;
}

/** ADR 0003: Workers run unattended with everything the user's own account can do. */
const ACP_ARGS = ["acp", "--disable-telemetry", "--dangerously-skip-permissions"];

type Exit = { code: number | null; signal: NodeJS.Signals | null };

class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function delay(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `: ${trimmed.slice(-500)}` : "";
}

class AgyRun implements RunHandle {
  readonly events = new EventQueue<WorkerEvent>();
  private child: CodexChild | undefined;
  private conn: AcpConnection | undefined;
  private transcript: WriteStream | undefined;
  private nativeSessionId: string | undefined;
  private terminal = false;
  private interruptRequested = false;
  private spawnError: Error | undefined;
  private stderr = "";
  private currentSegment = "";
  private currentMessageId: string | undefined;
  private currentThoughtId: string | undefined;
  private segmentSeq = 0;
  private lastMessageText = "";
  private thinkingActive = false;
  private readonly seenToolStarts = new Set<string>();
  private readonly seenToolEnds = new Set<string>();
  private readonly runningTools = new Set<string>();
  private readonly session: Promise<string>;
  private resolveSession!: (id: string) => void;
  private rejectSession!: (error: Error) => void;
  private readonly terminalReached: Promise<void>;
  private markTerminal!: () => void;
  private readonly done: Promise<void>;
  private markDone!: () => void;
  private exited: Promise<Exit> | undefined;

  constructor(
    private readonly input: StartRunInput,
    private readonly deps: AgyRunDeps,
  ) {
    this.session = new Promise<string>((resolve, reject) => {
      this.resolveSession = resolve;
      this.rejectSession = reject;
    });
    this.session.catch(() => {});
    this.terminalReached = new Promise((resolve) => {
      this.markTerminal = resolve;
    });
    this.done = new Promise((resolve) => {
      this.markDone = resolve;
    });
    this.openTranscript();
    void this.main();
  }

  sessionId(): Promise<string> {
    return this.session;
  }

  processId(): number | undefined {
    return this.child?.pid;
  }

  async interrupt(): Promise<void> {
    if (!this.terminal) {
      this.interruptRequested = true;
      const conn = this.conn;
      if (conn && this.nativeSessionId) {
        conn.notify("session/cancel", { sessionId: this.nativeSessionId });
        const wait = delay(this.deps.interruptTimeoutMs);
        await Promise.race([this.terminalReached, wait.promise]);
        wait.cancel();
      }
      this.emitTerminal({
        type: "failed",
        at: this.at(),
        error: "Interrupted by Preston",
        retryable: false,
      });
    }
    await this.done;
  }

  private at(): string {
    return this.deps.now().toISOString();
  }

  private openTranscript(): void {
    const file = this.input.transcriptPath;
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      this.transcript = createWriteStream(file, { flags: "a", mode: 0o600 });
      this.transcript.on("error", () => {
        this.transcript = undefined;
      });
    } catch {
      this.transcript = undefined;
    }
  }

  private record(dir: "in" | "out" | "stderr", line: string): void {
    if (!this.transcript) return;
    let msg: unknown = line;
    if (dir !== "stderr") {
      try {
        msg = JSON.parse(line);
      } catch {}
    }
    this.transcript.write(`${JSON.stringify({ at: this.at(), dir, msg })}\n`);
  }

  private sessionParams(): Record<string, unknown> {
    const mcpServers = this.input.mcp
      ? [
          {
            name: MCP_SERVER_NAME,
            command: this.input.mcp.command,
            args: this.input.mcp.args,
            env: Object.entries(this.input.mcp.env ?? {}).map(([name, value]) => ({
              name,
              value,
            })),
          },
        ]
      : [];
    const guidance = this.input.appendSystemPrompt?.trim();
    return {
      cwd: this.input.workdir,
      mcpServers,
      ...(guidance ? { _meta: { antigravity: { systemPrompt: { append: guidance } } } } : {}),
    };
  }

  private async main(): Promise<void> {
    const { exe, env } = this.deps;
    let child: CodexChild;
    try {
      child = this.deps.spawn(exe.command, ACP_ARGS, {
        cwd: this.input.workdir,
        env,
        shell: exe.shell,
      });
    } catch (error) {
      this.spawnError = error as Error;
      this.onExit({ code: null, signal: null });
      return;
    }
    this.child = child;
    this.exited = new Promise<Exit>((resolve) => {
      child.on("exit", (code, signal) => {
        const settle = () => resolve({ code, signal });
        if (child.stdout.readableEnded) return settle();
        child.stdout.once("end", settle);
        setTimeout(settle, 200).unref();
      });
      child.on("error", (error) => {
        this.spawnError = error;
        resolve({ code: null, signal: null });
      });
    });
    void this.exited.then((exit) => this.onExit(exit));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
      this.record("stderr", chunk);
    });

    const conn = new AcpConnection(child, {
      onNotification: (n) => this.onNotification(n),
      onRequest: (r) => this.onRequest(r),
      onTraffic: (dir, line) => this.record(dir, line),
    });
    this.conn = conn;

    try {
      await conn.initialize();
      const params = this.sessionParams();
      const resumeId = this.input.resumeSessionId;
      const opened = resumeId
        ? await conn.request<AcpSessionResponse>("session/resume", {
            sessionId: resumeId,
            ...params,
          })
        : await conn.request<AcpSessionResponse>("session/new", params);

      const sessionId = opened.sessionId;
      this.nativeSessionId = sessionId;
      this.events.push({ type: "started", at: this.at(), sessionId });
      this.resolveSession(sessionId);
      if (this.interruptRequested || this.terminal) return;

      await this.configureSession(conn, sessionId, opened);
      if (this.interruptRequested || this.terminal) return;

      this.events.push({
        type: "activity",
        at: this.at(),
        kind: "turn_started",
        toolRunning: false,
      });

      const response = await conn.request<AcpPromptResponse>("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: this.input.prompt }],
      });
      this.finishPrompt(response);
    } catch (error) {
      if (this.terminal || error instanceof AcpConnectionClosedError) return;
      await this.failFromRpc(error);
    }
  }

  private async configureSession(
    conn: AcpConnection,
    sessionId: string,
    opened: AcpSessionResponse,
  ): Promise<void> {
    const modelOption = opened.configOptions?.find(
      (o) => o.id === "model" || o.category === "model",
    );
    const offeredBaseIds = modelOption?.options
      ? new Set(modelOption.options.map((o) => o.value))
      : undefined;
    const split = splitModelAndEffort(this.input.model, offeredBaseIds);
    const model = split.model;
    const effort = this.input.effort ?? split.effort;

    if (model) {
      await conn.request("session/set_config_option", {
        sessionId,
        configId: modelOption?.id ?? "model",
        value: model,
      });
    }
    if (effort) {
      const effortOption = opened.configOptions?.find(
        (o) => o.id === "thought_level" || o.category === "thought_level",
      );
      await conn.request("session/set_config_option", {
        sessionId,
        configId: effortOption?.id ?? "thought_level",
        value: effort,
      });
    }
  }

  private flushMessageSegment(): void {
    if (!this.currentSegment) return;
    const text = this.currentSegment;
    const messageId = this.currentMessageId;
    this.currentSegment = "";
    this.currentMessageId = undefined;
    if (text.trim()) {
      this.lastMessageText = text;
      this.events.push({
        type: "message",
        at: this.at(),
        text,
        ...(this.input.streamText && messageId ? { messageId } : {}),
      });
    }
  }

  private onNotification({ method, params }: IncomingNotification): void {
    if (method !== "session/update" || this.terminal || !this.nativeSessionId) return;
    const p = (params ?? {}) as { sessionId?: string; update?: AcpSessionUpdate };
    if (p.sessionId !== this.nativeSessionId || !p.update) return;
    const update = p.update;
    const toolRunning = () => this.runningTools.size > 0;

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        this.thinkingActive = false;
        this.currentThoughtId = undefined;
        const text = update.content?.type === "text" ? update.content.text : undefined;
        if (text) {
          this.currentMessageId ??= `agy-msg-${++this.segmentSeq}`;
          this.currentSegment += text;
          if (this.input.streamText) {
            this.events.push({
              type: "text_delta",
              at: this.at(),
              messageId: this.currentMessageId,
              text,
            });
          }
        }
        return;
      }
      case "agent_thought_chunk": {
        if (!this.thinkingActive) {
          this.thinkingActive = true;
          this.currentThoughtId = `agy-thought-${++this.segmentSeq}`;
          this.events.push({
            type: "activity",
            at: this.at(),
            kind: "thinking",
            toolRunning: toolRunning(),
          });
        }
        const thought = update.content?.type === "text" ? update.content.text : undefined;
        if (this.input.streamText && thought && this.currentThoughtId) {
          this.events.push({
            type: "text_delta",
            at: this.at(),
            messageId: this.currentThoughtId,
            text: thought,
            thinking: true,
          });
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        this.thinkingActive = false;
        this.currentThoughtId = undefined;
        const id = update.toolCallId ?? `${update.name ?? "tool"}`;
        const callId = update.toolCallId;
        const status = update.status ?? "in_progress";
        const kind = update.name || "tool_call";
        const summary = describeToolUpdate(update);
        if (status === "completed" || status === "failed") {
          this.runningTools.delete(id);
          if (!this.seenToolEnds.has(id)) {
            this.seenToolEnds.add(id);
            this.events.push({
              type: "activity",
              at: this.at(),
              kind: `${kind}_${status}`,
              ...(summary ? { summary } : {}),
              ...(callId ? { callId } : {}),
              toolRunning: toolRunning(),
            });
          }
        } else {
          this.flushMessageSegment();
          this.runningTools.add(id);
          if (!this.seenToolStarts.has(id)) {
            this.seenToolStarts.add(id);
            this.events.push({
              type: "activity",
              at: this.at(),
              kind,
              ...(summary ? { summary } : {}),
              ...(callId ? { callId } : {}),
              toolRunning: true,
            });
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private onRequest(request: IncomingRequest): void {
    const conn = this.conn;
    if (!conn) return;
    if (request.method === "session/request_permission") {
      conn.respond(
        request.id,
        approvePermissionRequest(request.params as AcpRequestPermissionParams | undefined),
      );
      return;
    }
    conn.respondError(request.id, -32601, `Preston does not handle ${request.method}`);
  }

  private finishPrompt(response: AcpPromptResponse): void {
    if (this.terminal) return;
    this.flushMessageSegment();
    if (response.stopReason === "cancelled" || this.interruptRequested) {
      this.emitTerminal({
        type: "failed",
        at: this.at(),
        error: this.interruptRequested
          ? "Interrupted by Preston"
          : "Antigravity cancelled the turn",
        retryable: !this.interruptRequested,
      });
      return;
    }
    if (response.stopReason === "refusal") {
      this.emitTerminal({
        type: "failed",
        at: this.at(),
        error: `Antigravity declined to continue${this.lastMessageText ? `: ${this.lastMessageText}` : ""}`,
        retryable: false,
      });
      return;
    }
    const u = response.usage;
    const usage: TokenUsage | undefined = u
      ? {
          ...(typeof u.inputTokens === "number" ? { inputTokens: u.inputTokens } : {}),
          ...(typeof u.outputTokens === "number" ? { outputTokens: u.outputTokens } : {}),
          ...(typeof u.cachedReadTokens === "number"
            ? { cachedInputTokens: u.cachedReadTokens }
            : {}),
        }
      : undefined;
    this.emitTerminal({
      type: "completed",
      at: this.at(),
      finalText: this.lastMessageText,
      ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
    });
  }

  private async failFromRpc(error: unknown): Promise<void> {
    if (this.terminal) return;
    const resumeMsg = resumeFailure(this.input.resumeSessionId, error);
    if (resumeMsg) {
      this.emitTerminal({ type: "failed", at: this.at(), error: resumeMsg, retryable: false });
      return;
    }
    const code = error instanceof AcpRpcError ? error.code : undefined;
    const detail =
      error instanceof AcpRpcError
        ? error.rawMessage
        : error instanceof Error
          ? error.message
          : String(error);

    let readings: QuotaReading[] = [];
    if (isUsageLimitText(detail) || /\b429\b|rate[_ -]?limit/i.test(detail)) {
      readings = await this.deps.readQuota().catch(() => []);
    }
    const classified = classifyAgyError(detail, code, readings, this.input.model);
    this.emitTerminal({ ...classified, at: this.at() });
  }

  private emitTerminal(event: WorkerEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    this.events.push(event);
    this.markTerminal();
    this.rejectSession(new Error("Run ended before an Antigravity session was started"));
    if (this.child && this.exited) {
      void shutdownChild(this.child, this.exited, this.deps.shutdownGraceMs);
    }
  }

  private onExit(exit: Exit): void {
    this.conn?.close();
    if (!this.terminal) {
      const notFound = (this.spawnError as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      const error = this.spawnError
        ? notFound
          ? `Could not start Antigravity: "${this.deps.exe.command}" was not found`
          : `Could not start Antigravity: ${this.spawnError.message}`
        : `agy acp exited unexpectedly (code ${exit.code ?? "none"}${
            exit.signal ? `, signal ${exit.signal}` : ""
          })${stderrTail(this.stderr)}`;
      if (!this.spawnError && this.stderr) {
        const classified = classifyAgyError(this.stderr, undefined, [], this.input.model);
        if (classified.type !== "failed") {
          this.emitTerminal({ ...classified, at: this.at() });
        } else {
          this.emitTerminal({ type: "failed", at: this.at(), error, retryable: true });
        }
      } else {
        this.emitTerminal({ type: "failed", at: this.at(), error, retryable: !notFound });
      }
    }
    this.events.push({ type: "exited", at: this.at(), code: exit.code, signal: exit.signal });
    const transcript = this.transcript;
    this.transcript = undefined;
    const finish = () => {
      this.events.end();
      this.markDone();
    };
    if (transcript) {
      transcript.once("close", finish);
      transcript.end();
    } else {
      finish();
    }
  }
}

function resumeFailure(resumeId: string | undefined, error: unknown): string | undefined {
  if (!resumeId || !(error instanceof AcpRpcError) || error.method !== "session/resume")
    return undefined;
  return `Could not resume Antigravity Session ${resumeId}: ${error.rawMessage}`;
}

export function startAgyRun(input: StartRunInput, deps: AgyRunDeps): RunHandle {
  return new AgyRun(input, deps);
}
