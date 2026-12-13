import { z } from "zod";
import { languageSchema } from "../i18n/index.js";

const MINUTE = 60_000;
const ms = (fallback: number) => z.number().int().positive().default(fallback);

export const agentKindSchema = z.enum(["claude", "codex", "agy", "fake"]);

/**
 * The agents that may do Preston's own thinking. The Coordinator reads untrusted text, so its agent
 * must be limited to Preston's tools (ADR 0003). Antigravity cannot be: the allow rules in the
 * user's own Antigravity settings run tools without asking Preston.
 */
export const coordinatorAgentSchema = agentKindSchema.exclude(["agy"], {
  error: (issue) =>
    issue.input === "agy"
      ? "Antigravity can only be a Worker; choose Claude Code or Codex for Preston's own thinking"
      : undefined,
});
export type CoordinatorAgent = z.infer<typeof coordinatorAgentSchema>;

export function canCoordinate(agent: z.infer<typeof agentKindSchema>): agent is CoordinatorAgent {
  return coordinatorAgentSchema.safeParse(agent).success;
}

const modelSettings = {
  /** Unset means: inherit the user's own CLI configuration (or the Coordinator default). */
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
};

/**
 * Preston's config file (`<home>/config.json`). Plain text, owner-only. Unknown keys are
 * rejected so typos are caught; Channel sections are validated by each Channel.
 */
export const configSchema = z.strictObject({
  /** The language Preston speaks to the user in (see src/i18n). */
  language: languageSchema.default("en"),
  agents: z
    .strictObject({
      /** Agent CLIs Preston may use, in order of preference. */
      enabled: z.array(agentKindSchema).default([]),
      /** With more than one agent: spread work across them by remaining quota. */
      balanceByQuota: z.boolean().default(false),
      /** Keep the agent CLIs up to date (only ever while no Run is using that CLI). */
      autoUpdate: z.boolean().default(true),
      /** Base interval between update checks for each agent CLI (spread by jitter). */
      updateIntervalMs: ms(24 * 60 * MINUTE),
    })
    .prefault({}),
  coordinator: z
    .strictObject({
      agent: coordinatorAgentSchema.optional(),
      ...modelSettings,
      /** Settings for the Coordinator on one agent; they win over the two above for that agent. */
      claude: z.strictObject(modelSettings).optional(),
      codex: z.strictObject(modelSettings).optional(),
    })
    .prefault({}),
  workers: z
    .strictObject({
      ...modelSettings,
      /** Settings for Workers on one agent; they win over the two above for that agent. */
      claude: z.strictObject(modelSettings).optional(),
      codex: z.strictObject(modelSettings).optional(),
      agy: z.strictObject(modelSettings).optional(),
    })
    .prefault({}),
  verification: z
    .strictObject({
      checkTimeoutMs: z.number().int().positive().default(600_000),
      /** How many times a Worker is resumed with failing-check evidence before reporting. */
      maxFixAttempts: z.number().int().min(0).max(5).default(1),
    })
    .prefault({}),
  recovery: z
    .strictObject({
      /** Unexpected exits tolerated per Run before the Goal is reported as failed. */
      maxAttempts: z.number().int().min(0).max(10).default(3),
    })
    .prefault({}),
  questions: z
    .strictObject({
      /** How long `ask_preston` waits for the Coordinator before parking the Worker. */
      workerWaitMs: z.number().int().positive().default(45_000),
    })
    .prefault({}),
  quota: z
    .strictObject({
      /** Base interval between token-free quota reads while a bucket is blocked (±jitter). */
      recheckIntervalMs: ms(12.5 * MINUTE),
      /** Base interval between probes (a real resumed turn) when no quota read is available. */
      probeIntervalMs: ms(30 * MINUTE),
      /** Each check that still finds the bucket blocked multiplies the interval by this. */
      backoffFactor: z.number().min(1).max(4).default(1.5),
      maxRecheckIntervalMs: ms(60 * MINUTE),
      /** Spread of each interval, as a fraction of it, so checks do not line up. */
      jitterRatio: z.number().min(0).max(0.5).default(0.2),
      /** Check this long after an advertised reset time. */
      resetGraceMs: ms(MINUTE),
      /** Gap between resuming Runs that waited on the same bucket. */
      resumeStaggerMs: ms(90_000),
      /** First wait after a transient rate limit; doubles per repeat up to the maximum. */
      rateLimitWaitMs: ms(MINUTE),
      rateLimitMaxWaitMs: ms(10 * MINUTE),
      /** A quota wait is told to the user only when it is expected to last longer than this. */
      notifyAfterMs: ms(30 * MINUTE),
      /** A Goal moves to another agent with headroom only when its wait is longer than this. */
      switchAfterMs: ms(60 * MINUTE),
      /** An agent whose metered quota is used up beyond this share has no headroom for new work. */
      headroomPercent: z.number().min(1).max(100).default(90),
    })
    .prefault({}),
  supervision: z
    .strictObject({
      /** Silence after which a turn with no tool running counts as stalled. */
      idleStallMs: ms(10 * MINUTE),
      /** Silence after which a turn with a tool or command still running counts as stalled. */
      toolStallMs: ms(60 * MINUTE),
      /** Coordinator strategy changes per Goal before Preston reports it as Blocked. */
      maxStrategyChanges: z.number().int().min(0).max(5).default(2),
    })
    .prefault({}),
  landing: z
    .strictObject({
      /** How finished work is merged: a merge commit, or one squashed commit. */
      mergeMethod: z.enum(["merge", "squash"]).default("merge"),
      /**
       * Merge without asking even when the merge would also publish something (deploy a site,
       * release a build, publish a package). Off: Preston asks first.
       */
      autoMergePublishing: z.boolean().default(false),
      /** How long to wait for a pull request's required checks before reporting Blocked. */
      requireCiWaitMs: ms(30 * MINUTE),
      /** How often those checks are looked at (no model is involved). */
      ciPollIntervalMs: ms(20_000),
      /** How long to wait for checks to appear on a new pull request before assuming none. */
      ciStartGraceMs: z.number().int().min(0).default(90_000),
      /** Times the Worker is re-run to fix a merge conflict or a failure found while landing. */
      conflictFixAttempts: z.number().int().min(0).max(3).default(1),
      /**
       * How long the working copy of a Goal that ended without its work landing (cancelled,
       * failed, blocked, held) is kept before its folder is removed. The branch always stays.
       */
      worktreeRetentionMs: ms(14 * 24 * 60 * MINUTE),
    })
    .prefault({}),
  outbox: z
    .strictObject({
      maxAttempts: z.number().int().positive().default(8),
      baseDelayMs: z.number().int().positive().default(2_000),
      maxDelayMs: z
        .number()
        .int()
        .positive()
        .default(10 * 60_000),
    })
    .prefault({}),
  outcomes: z
    .strictObject({
      /**
       * How long the Coordinator has to tell the user in its own words that a Goal finished (it
       * can also hold the message until a time the user chose). If it has not by then, Preston's
       * own standard message goes out. 0 sends Preston's standard message at once and the
       * Coordinator is not asked.
       */
      coordinatorWaitMs: z
        .number()
        .int()
        .min(0)
        .default(3 * MINUTE),
    })
    .prefault({}),
  selfUpdate: z
    .strictObject({
      /** Keep Preston itself current when it was installed with `npm install -g`. */
      enabled: z.boolean().default(true),
      /** How often npm is asked for a newer version. */
      checkIntervalMs: ms(6 * 60 * MINUTE),
    })
    .prefault({}),
  review: z
    .strictObject({
      /** Look back over finished work now and then and suggest improvements (never applied unasked). */
      enabled: z.boolean().default(true),
      /** How often Preston looks back, and how far back each look goes. */
      intervalMs: ms(24 * 60 * MINUTE),
    })
    .prefault({}),
  setup: z
    .strictObject({
      /** Set by the Coordinator once the setup conversation has nothing left to do. */
      complete: z.boolean().default(false),
    })
    .prefault({}),
  standing: z
    .strictObject({
      /** Roughly how many tokens of standing orders go into one Worker's guidance (4 chars each). */
      tokenBudget: z.number().int().min(0).max(5_000).default(600),
    })
    .prefault({}),
  schedules: z
    .strictObject({
      /** The longest the scheduler sleeps before looking at the clock again (also detects wake). */
      tickMs: z.number().int().min(1_000).default(60_000),
      /** A missed run is still caught up (once) if it was due no longer ago than this. */
      catchUpWindowMs: z
        .number()
        .int()
        .positive()
        .default(24 * 3_600_000),
    })
    .prefault({}),
  memory: z
    .strictObject({
      /** The most characters of "what you know about the user" shown to the Coordinator. */
      contextChars: z.number().int().min(0).max(20_000).default(2_000),
    })
    .prefault({}),
  /** Per-Channel settings (pairing, credentials), keyed by Channel kind. */
  channels: z.record(z.string(), z.unknown()).default({}),
});

export type Config = z.infer<typeof configSchema>;

/**
 * The model and effort for the Coordinator on `agent`: that agent's own setting, else the
 * top-level `coordinator.model`/`effort` when `agent` is the primary Coordinator (or `primary`
 * is omitted), else unset so a failover agent uses its own defaults instead of the primary's.
 */
export function coordinatorSettings(
  coordinator: Config["coordinator"],
  agent: z.infer<typeof agentKindSchema>,
  primary?: z.infer<typeof agentKindSchema>,
): { model?: string | undefined; effort?: string | undefined } {
  const own = agent === "claude" || agent === "codex" ? coordinator[agent] : undefined;
  const isPrimary = primary === undefined || agent === primary;
  return {
    model: own?.model ?? (isPrimary ? coordinator.model : undefined),
    effort: own?.effort ?? (isPrimary ? coordinator.effort : undefined),
  };
}

/**
 * The model and effort for a Worker on `agent`: that agent's own setting, else the general one,
 * else unset (the user's own CLI configuration applies).
 */
export function workerSettings(
  workers: Config["workers"],
  agent: z.infer<typeof agentKindSchema>,
): { model?: string | undefined; effort?: string | undefined } {
  const own =
    agent === "claude" || agent === "codex" || agent === "agy" ? workers[agent] : undefined;
  return { model: own?.model ?? workers.model, effort: own?.effort ?? workers.effort };
}

export function defaultConfig(): Config {
  return configSchema.parse({});
}
