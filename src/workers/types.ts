/**
 * Contract between Preston and the coding agents it drives (Workers and the Coordinator).
 * Adapters translate a native CLI protocol into these shapes. Keep changes additive.
 */

export type AgentKind = "claude" | "codex" | "agy" | "fake";

export interface AgentDetection {
  installed: boolean;
  /** Absolute path of the executable that would be run. */
  path?: string;
  version?: string;
  /** Whether the CLI has a usable login; "unknown" when it cannot be checked cheaply. */
  loggedIn?: boolean | "unknown";
  /** Plain-language description of what is wrong, for the setup conversation. */
  problem?: string;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  efforts?: string[];
  isDefault?: boolean;
}

/** Why work cannot proceed for quota reasons. Only these pause a Run as waiting_for_quota. */
export type QuotaKind = "usage_limit" | "rate_limit" | "spend_limit";

export interface QuotaReading {
  /** Provider + account + metered bucket, e.g. "codex:primary" or "claude:five_hour". */
  bucket: string;
  available: boolean | "unknown";
  usedPercent?: number;
  /** ISO timestamp when the bucket is expected to reset, if the provider says. */
  resetsAt?: string;
  checkedAt: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

/** How an agent CLI should launch Preston's MCP server (`preston mcp --token ...`). */
export interface McpLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * What an agent may do on the machine.
 * - `full`: everything the user's own account can do, with no sandbox and no permission prompts
 *   (Workers, ADR 0003).
 * - `tools_only`: nothing but Preston's own MCP tools (the Coordinator, which reads untrusted text).
 */
export type AgentAccess = "full" | "tools_only";

export interface StartRunInput {
  /** Preston's Run ID, for logging and MCP token scoping. */
  runId: string;
  workdir: string;
  /** The user-turn input for this invocation (Brief for a Worker, event/message for the Coordinator). */
  prompt: string;
  /** Resume this native Session instead of starting a new one. */
  resumeSessionId?: string;
  /** Guidance appended to the agent's own system prompt; never replaces native instructions. */
  appendSystemPrompt?: string;
  /** Unset means: inherit the user's own CLI configuration. */
  model?: string;
  effort?: string;
  /** Preston's MCP server for this Run. */
  mcp?: McpLaunchSpec;
  access: AgentAccess;
  /** Where the adapter writes the raw transcript/log for this invocation. */
  transcriptPath?: string;
  /**
   * Emit `text_delta` events for top-level assistant text (and thinking) where the agent supports it.
   * Only callers displaying live text ask for this; background runs omit it to keep transcripts compact.
   */
  streamText?: boolean;
}

export type WorkerEvent =
  | { type: "started"; at: string; sessionId: string }
  | {
      type: "activity";
      at: string;
      kind: string;
      summary?: string;
      /**
       * The agent's own id for one tool call, where it has one: a tool's start and its end carry
       * the same id, so a consumer can pair them even when two calls look alike.
       */
      callId?: string;
      /** True while a tool or shell command is still executing (long silence is then plausible). */
      toolRunning: boolean;
    }
  | {
      type: "message";
      at: string;
      text: string;
      /**
       * Set when the run streamed this message's pieces: the `messageId` those `text_delta`
       * events carried, so a consumer settles exactly the pieces this message completes.
       */
      messageId?: string;
    }
  /**
   * A piece of top-level assistant text as it is written, only when the run was started with
   * `streamText`. The whole `message` event still follows, so consumers reconcile by `messageId`.
   * Never a turn end.
   */
  | {
      type: "text_delta";
      at: string;
      /** Identifies the assistant message (or text block) the piece belongs to; a new id starts a new segment. */
      messageId: string;
      text: string;
      /** True for the model's reasoning (thinking) rather than its answer text. */
      thinking?: boolean;
    }
  | {
      type: "quota_blocked";
      at: string;
      bucket: string;
      kind: QuotaKind;
      resetsAt?: string;
      detail?: string;
    }
  | { type: "auth_error"; at: string; detail: string }
  | { type: "completed"; at: string; finalText: string; usage?: TokenUsage }
  | { type: "failed"; at: string; error: string; retryable: boolean }
  | { type: "exited"; at: string; code: number | null; signal?: string | null };

export interface RunHandle {
  /** Ends after a terminal event (`completed`, `failed`, `quota_blocked`, `auth_error`) and `exited`. */
  readonly events: AsyncIterable<WorkerEvent>;
  /** Resolves once the native Session ID is known. */
  sessionId(): Promise<string>;
  interrupt(): Promise<void>;
  /**
   * PID of the agent process serving this turn, once it is running. Preston records it (with the
   * process start identity) so a restarted daemon can terminate agent processes it orphaned.
   */
  processId?(): number | undefined;
}

export interface UpdateResult {
  updated: boolean;
  fromVersion?: string;
  toVersion?: string;
  /** The updater itself failed (as opposed to finding nothing newer). */
  failed?: boolean;
  /** The install is managed by something else (a package manager, an administrator). */
  managedExternally?: boolean;
  detail: string;
}

export interface WorkerAdapter {
  readonly agent: AgentKind;
  detect(): Promise<AgentDetection>;
  startRun(input: StartRunInput): RunHandle;
  /** Token-free quota read, where the provider supports one. */
  readQuota?(): Promise<QuotaReading[]>;
  /**
   * Whether a `readQuota` bucket counts against work on `model` (unset: the agent's own default),
   * for a provider that meters model families apart. Absent means every bucket counts.
   */
  metersModel?(bucket: string, model: string | undefined): boolean;
  listModels?(): Promise<ModelInfo[]>;
  /** Bring the CLI up to date using its own updater. Only called when no Run uses this CLI. */
  update?(): Promise<UpdateResult>;
}
