import {
  type CodexChild,
  type CodexSpawn,
  type CodexSpawnOptions,
  defaultSpawn,
  resolveExecutable,
  runCaptured,
} from "../codex/process.js";
import type {
  AgentDetection,
  ModelInfo,
  QuotaReading,
  RunHandle,
  StartRunInput,
  UpdateResult,
  WorkerAdapter,
} from "../types.js";
import {
  agyBucketMetersModel,
  isAuthFailureText,
  parseModelsOutput,
  parseUsageReadings,
} from "./mapping.js";
import { startAgyRun } from "./run.js";

export type {
  CodexChild as AgyChild,
  CodexSpawn as AgySpawn,
  CodexSpawnOptions as AgySpawnOptions,
};

export interface AgyAdapterOptions {
  /** Executable name or path; defaults to `agy` found on PATH. */
  executable?: string;
  /** Environment for every Antigravity CLI process; defaults to Preston's own. */
  env?: NodeJS.ProcessEnv;
  /** Process launcher; tests inject a simulated ACP server and CLI commands. */
  spawn?: CodexSpawn;
  now?: () => Date;
  /** Wait at each shutdown step (stdin closed → SIGTERM → SIGKILL). Default 3000 ms. */
  shutdownGraceMs?: number;
  /** Wait for `session/cancel` to finish the turn before killing. Default 5000 ms. */
  interruptTimeoutMs?: number;
  /** Timeout for non-generative CLI queries (`--version`, `usage --json`, `models`). Default 20000 ms. */
  commandTimeoutMs?: number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const UPDATE_TIMEOUT_MS = 10 * 60_000;

function parseVersion(output: string): string | undefined {
  return output.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0];
}

function tail(text: string): string {
  return text.trim().slice(-500);
}

/**
 * Drives the user's installed `agy` (Antigravity CLI) through `agy acp` (Agent Client Protocol
 * over stdio). Preston never reads or stores Antigravity credentials; quota and login state come
 * from `agy usage --json` (zero tokens), and models come from `agy models`.
 */
export function createAgyAdapter(opts: AgyAdapterOptions = {}): WorkerAdapter {
  const executable = opts.executable ?? "agy";
  const env = opts.env ?? process.env;
  const spawn = opts.spawn ?? defaultSpawn;
  const now = opts.now ?? (() => new Date());
  const shutdownGraceMs = opts.shutdownGraceMs ?? 3000;
  const interruptTimeoutMs = opts.interruptTimeoutMs ?? 5000;
  const commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const resolve = () => resolveExecutable(executable, env);

  async function version(): Promise<string | undefined> {
    const run = await runCaptured(spawn, resolve(), ["--version"], env, commandTimeoutMs);
    return run.code === 0 ? parseVersion(run.stdout) : undefined;
  }

  async function readQuota(): Promise<QuotaReading[]> {
    const run = await runCaptured(spawn, resolve(), ["usage", "--json"], env, commandTimeoutMs);
    if (run.error) throw new Error(`Could not start Antigravity: ${run.error.message}`);
    if (run.timedOut) throw new Error("agy usage timed out");
    if (run.code !== 0) {
      throw new Error(tail(`${run.stdout}\n${run.stderr}`) || `agy usage exited ${run.code}`);
    }
    return parseUsageReadings(run.stdout, now().toISOString());
  }

  return {
    agent: "agy",

    async detect(): Promise<AgentDetection> {
      const exe = resolve();
      const run = await runCaptured(spawn, exe, ["--version"], env, commandTimeoutMs);
      if (run.error || run.code !== 0) {
        const missing = (run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
        return {
          installed: false,
          ...(exe.path ? { path: exe.path } : {}),
          problem: missing
            ? "Antigravity isn't installed (no `agy` command was found). Install Antigravity CLI from https://antigravity.google, then sign in by running `agy`."
            : `Antigravity is installed but won't start: ${run.error?.message ?? (tail(run.stderr) || `exit code ${run.code}`)}`,
        };
      }
      const detection: AgentDetection = {
        installed: true,
        ...(exe.path ? { path: exe.path } : {}),
      };
      const found = parseVersion(run.stdout);
      if (found) detection.version = found;

      // `agy usage --json` (`v1.5.22+`) checks login and quota with zero tokens.
      const usage = await runCaptured(spawn, exe, ["usage", "--json"], env, commandTimeoutMs);
      const output = `${usage.stdout}\n${usage.stderr}`;
      if (usage.code === 0) {
        try {
          const parsed = JSON.parse(usage.stdout) as { status?: string; error?: string };
          if (!parsed.status || parsed.status === "SUCCESS") {
            detection.loggedIn = true;
          } else if (isAuthFailureText(parsed.error ?? output)) {
            detection.loggedIn = false;
          } else {
            detection.loggedIn = "unknown";
          }
        } catch {
          detection.loggedIn = true;
        }
      } else if (isAuthFailureText(output)) {
        detection.loggedIn = false;
      } else if (env.GEMINI_API_KEY?.trim()) {
        detection.loggedIn = true;
      } else {
        detection.loggedIn = "unknown";
      }

      if (detection.loggedIn === false) {
        detection.problem =
          "Antigravity is installed but not signed in. Run `agy` in a terminal and sign in.";
      }
      return detection;
    },

    startRun(input: StartRunInput): RunHandle {
      // Allow rules in the user's Antigravity settings run tools without asking over ACP, so a
      // tools-only run could not be enforced (ADR 0003).
      if (input.access !== "full") {
        throw new Error(
          "Antigravity cannot be limited to Preston's tools, so it only runs Workers",
        );
      }
      return startAgyRun(input, {
        spawn,
        exe: resolve(),
        env,
        now,
        shutdownGraceMs,
        interruptTimeoutMs,
        readQuota,
      });
    },

    readQuota,
    metersModel: agyBucketMetersModel,

    async listModels(): Promise<ModelInfo[]> {
      const run = await runCaptured(spawn, resolve(), ["models"], env, commandTimeoutMs);
      if (run.error) throw new Error(`Could not start Antigravity: ${run.error.message}`);
      if (run.timedOut) throw new Error("agy models timed out");
      if (run.code !== 0) {
        throw new Error(tail(`${run.stdout}\n${run.stderr}`) || `agy models exited ${run.code}`);
      }
      return parseModelsOutput(run.stdout);
    },

    async update(): Promise<UpdateResult> {
      const before = await version();
      const run = await runCaptured(spawn, resolve(), ["update"], env, UPDATE_TIMEOUT_MS);
      const output = tail(`${run.stdout}\n${run.stderr}`);
      const from = before ? { fromVersion: before } : {};
      if (run.error || run.timedOut || run.code !== 0) {
        const why = run.timedOut
          ? "timed out"
          : (run.error?.message ?? `exit code ${run.code ?? "none"}`);
        const managedExternally =
          /\b(?:package manager|homebrew|brew|winget|apt|administrator|sudo|permission denied|eacces|eperm)\b/i.test(
            output,
          );
        return {
          updated: false,
          failed: !managedExternally,
          ...(managedExternally ? { managedExternally: true } : {}),
          ...from,
          detail: `agy update failed (${why})${output ? `: ${output}` : ""}`,
        };
      }
      const after = await version();
      if (!after) {
        return {
          updated: false,
          failed: true,
          ...from,
          detail: "agy update finished but `agy --version` no longer runs",
        };
      }
      const updated = before !== undefined && after !== before;
      return {
        updated,
        ...from,
        toVersion: after,
        detail: updated
          ? `Updated Antigravity from ${before} to ${after}.`
          : output || `Antigravity ${after} is already up to date.`,
      };
    },
  };
}
