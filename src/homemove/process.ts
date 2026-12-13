import { spawn as spawnProcess, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnDaemon, stopDaemon, waitForHealth } from "../daemon/ensure.js";
import { type HomePaths, homePaths, MOVED_FILE } from "../home.js";
import { errorMessage } from "../log.js";
import { writeFileAtomic } from "../util/atomic-write.js";
import {
  type MoveDeps,
  MoveError,
  type MoveReport,
  markUnfinished,
  performMove,
  readHomeInfo,
  undoMove,
} from "./move.js";
import {
  MOVE_ALIVE_EVERY_MS,
  type MoveRequest,
  markMoveAlive,
  moveAliveFile,
  moveProgressFile,
  writeMoveRequest,
} from "./mover.js";

/** How long the daemon in the new home gets to answer before the move is undone. */
const NEW_HOME_HEALTH_MS = 120_000;

/**
 * A move that says nothing for this long is stopped: it says how far it is a few times a second
 * while it copies, and at every step after (the slowest single step is one very large file, or
 * `git worktree repair`, which has two minutes).
 */
export const MOVE_STALL_MS = 10 * 60_000;

function exec(
  command: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs = 120_000,
) {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? errorMessage(result.error) : ""),
  };
}

/** The user's own PRESTON_HOME in the registry (Windows), null when not set. */
function readUserHome(): string | null {
  const out = exec("reg", ["query", "HKCU\\Environment", "/v", "PRESTON_HOME"]);
  if (out.code !== 0) return null;
  const match = /PRESTON_HOME\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(out.stdout);
  return match?.[1]?.trim() || null;
}

/** Sets (or with null removes) the user's PRESTON_HOME and tells running programs it changed. */
function writeUserHome(value: string | null): void {
  const script =
    value === null
      ? "[Environment]::SetEnvironmentVariable('PRESTON_HOME', $null, 'User')"
      : "[Environment]::SetEnvironmentVariable('PRESTON_HOME', $env:PRESTON_MOVE_VALUE, 'User')";
  const out = exec(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    undefined,
    { ...process.env, PRESTON_MOVE_VALUE: value ?? "" },
  );
  if (out.code !== 0) throw new Error(`Could not set PRESTON_HOME: ${out.stderr.trim()}`);
}

function same(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The real programs a move uses. The user's PRESTON_HOME (Windows) is changed only when the
 * home being moved is the one the user's own settings lead to (theirs, or `~/.preston` when
 * they set none), never for a second or test home.
 */
export function systemMoveDeps(
  from: string,
  log: (message: string, data?: Record<string, unknown>) => void,
  options: { execTimeoutMs?: number } = {},
): MoveDeps {
  const deps: MoveDeps = {
    exec: (command, args, cwd) => exec(command, args, cwd, undefined, options.execTimeoutMs),
    now: () => new Date(),
    log,
  };
  if (process.platform === "win32") {
    const current = readUserHome();
    const usersHome = current ?? join(homedir(), ".preston");
    if (same(resolve(usersHome), resolve(from))) {
      deps.userEnv = { get: readUserHome, set: writeUserHome };
    }
  }
  return deps;
}

/** How a move ended: its report, or why not (`crashed`: its process ended without saying). */
export type MoveOutcome =
  | { ok: true; report: MoveReport }
  | { ok: false; error: string; crashed?: boolean };

/** What the process that does the move is given, and where it leaves its answer. */
export interface MoveJob {
  from: string;
  to: string;
  backup?: string;
  /** How far it is, rewritten as it goes (under `<home>/tmp`, which is not copied). */
  progressFile: string;
  /** The outcome, written once at the end. */
  resultFile: string;
}

/** Runs a move (copy, check, rewrite, point) and says how it ended; never rejects. */
export type MovePerformer = (job: {
  paths: HomePaths;
  to: string;
  backup?: string;
}) => Promise<MoveOutcome>;

/** A Windows exit code as it is usually written (0xC0000409), others as they are. */
function exitText(code: number | null, signal: NodeJS.Signals | null): string {
  if (code === null) return `signal ${signal ?? "unknown"}`;
  return code > 255 || code < 0
    ? `exit code 0x${(code >>> 0).toString(16).toUpperCase()}`
    : `exit code ${code}`;
}

function mtimeMs(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

export interface ChildMoveOptions {
  cliPath: string;
  stallMs?: number;
  /** The program to run instead of `node <cli> home-move-worker <job file>` (tests). */
  command?(jobFile: string): { command: string; args: string[] };
}

/**
 * Does the move in a process of its own (`preston home-move-worker`), so that whatever happens
 * to it (a crash inside Node, a kill, a hang) is seen here: this process stays up, says why
 * the move ended, and starts Preston again. The move's steps are synchronous, so in this
 * process they would also keep it from doing anything else for minutes.
 */
export function moveInChild(options: ChildMoveOptions): MovePerformer {
  return (job) =>
    new Promise<MoveOutcome>((done) => {
      const dir = join(job.paths.tmp, "move");
      const jobFile = join(dir, "job.json");
      const moveJob: MoveJob = {
        from: job.paths.root,
        to: job.to,
        ...(job.backup ? { backup: job.backup } : {}),
        progressFile: moveProgressFile(job.paths),
        resultFile: join(dir, "result.json"),
      };
      let child: ReturnType<typeof spawnProcess>;
      try {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        rmSync(moveJob.progressFile, { force: true });
        writeFileSync(jobFile, JSON.stringify(moveJob), { mode: 0o600 });
        const run = options.command?.(jobFile) ?? {
          command: process.execPath,
          args: [
            "--disable-warning=ExperimentalWarning",
            options.cliPath,
            "home-move-worker",
            jobFile,
          ],
        };
        child = spawnProcess(run.command, run.args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        done({ ok: false, error: `The move could not be started: ${errorMessage(err)}` });
        return;
      }
      // What it prints is kept here, not in the home's logs: nothing in the home may change
      // while it is copied.
      let output = "";
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-4_000);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      const started = Date.now();
      const stallMs = options.stallMs ?? MOVE_STALL_MS;
      let stalled = false;
      const watch = setInterval(
        () => {
          const last = Math.max(started, mtimeMs(moveJob.progressFile) ?? 0);
          if (Date.now() - last < stallMs) return;
          stalled = true;
          child.kill("SIGKILL");
        },
        Math.min(1_000, stallMs),
      );
      let ended = false;
      const end = (code: number | null, signal: NodeJS.Signals | null, failure?: string) => {
        if (ended) return;
        ended = true;
        clearInterval(watch);
        let outcome: MoveOutcome | undefined;
        try {
          outcome = JSON.parse(readFileSync(moveJob.resultFile, "utf8")) as MoveOutcome;
        } catch {
          // It ended without an answer.
        }
        try {
          rmSync(dir, { recursive: true, force: true });
          rmSync(moveJob.progressFile, { force: true });
        } catch {
          // Left in the home's temp folder; the next move clears it.
        }
        if (outcome && typeof outcome.ok === "boolean") {
          done(outcome);
          return;
        }
        const said = output.trim().split(/\r?\n/).slice(-3).join(" | ");
        const why = stalled
          ? `The move made no progress for ${Math.round(stallMs / 1000)} s and was stopped`
          : `The move's process ended unexpectedly (${failure ?? exitText(code, signal)})`;
        done({ ok: false, crashed: true, error: `${why}${said ? `: ${said}` : ""}.` });
      };
      child.once("error", (err) => end(null, null, errorMessage(err)));
      child.once("close", (code, signal) => end(code, signal));
    });
}

/** Does the move in this process (tests, with their own `MoveDeps`). */
export function moveInProcess(deps: MoveDeps): MovePerformer {
  return async (job) => {
    try {
      const report = performMove(
        { from: job.paths, to: job.to, ...(job.backup ? { backup: job.backup } : {}) },
        deps,
      );
      return { ok: true, report };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  };
}

/**
 * `preston home-move-worker <job file>`: the move itself, in its own process (see
 * `moveInChild`). Exit 0 when the home was moved, 1 when it could not be (the reason is in the
 * result file); anything else is a crash.
 */
export function runMoveWorker(jobFile: string): number {
  const job = JSON.parse(readFileSync(jobFile, "utf8")) as MoveJob;
  const paths = homePaths(job.from);
  const logFile = join(paths.logs, "preston.log");
  const say = (progress: object) => {
    try {
      writeFileSync(
        job.progressFile,
        JSON.stringify({ ...progress, at: new Date().toISOString() }),
      );
    } catch {
      // Progress is only for whoever is watching.
    }
  };
  const deps = systemMoveDeps(job.from, (message, data) => {
    // The same lines the daemon would write, in the home's log (only between copies).
    const entry = {
      at: new Date().toISOString(),
      level: "info",
      component: "preston.home",
      message,
      ...(data ? { data } : {}),
    };
    try {
      mkdirSync(paths.logs, { recursive: true, mode: 0o700 });
      appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // Logging must never stop a move.
    }
  });
  deps.progress = say;
  let outcome: MoveOutcome;
  try {
    const report = performMove(
      { from: paths, to: job.to, ...(job.backup ? { backup: job.backup } : {}) },
      deps,
    );
    outcome = { ok: true, report };
  } catch (err) {
    outcome = {
      ok: false,
      error: err instanceof MoveError ? err.message : `The move failed: ${errorMessage(err)}`,
    };
  }
  writeFileAtomic(job.resultFile, JSON.stringify(outcome));
  return outcome.ok ? 0 : 1;
}

/**
 * After a move whose process ended without an answer: whatever it had already done to the old
 * home is undone (its pointer, the user's PRESTON_HOME, the worktrees' links), so the old home
 * is used as it was. The folders it was filling are left; the next move of this home clears them.
 */
export function undoCrashedMove(from: string, to: string, deps: MoveDeps): void {
  const info = readHomeInfo(to);
  const restoreEnv = deps.userEnv && info && "previousUserHome" in info;
  undoMove({ from, to }, deps, {
    pointed: existsSync(join(from, MOVED_FILE)),
    ...(restoreEnv ? { userEnv: { previous: info.previousUserHome ?? null } } : {}),
  });
}

/** Says this process is moving the home until the returned function is called. */
export function keepMoveAlive(paths: HomePaths): () => void {
  markMoveAlive(paths);
  const beat = setInterval(() => markMoveAlive(paths), MOVE_ALIVE_EVERY_MS);
  return () => {
    clearInterval(beat);
    try {
      rmSync(moveAliveFile(paths), { force: true });
    } catch {
      // Without new beats it goes stale by itself.
    }
  };
}

export interface MoveNowOptions {
  paths: HomePaths;
  request: MoveRequest;
  cliPath: string;
  /** Stops this daemon, keeping its lock so no other daemon opens the old home meanwhile. */
  close(): Promise<void>;
  releaseLock(): void;
  log(message: string, data?: Record<string, unknown>): void;
  /** Test doubles. */
  deps?: MoveDeps;
  perform?: MovePerformer;
  spawn?: (paths: HomePaths, cliPath: string) => { stop(): void };
  healthy?: (paths: HomePaths, timeoutMs: number) => Promise<boolean>;
}

/**
 * Runs an armed move from the daemon process: stop, move (`performMove`, in a process of its
 * own), start the daemon in the new home and wait for it to answer. When anything fails, also
 * when the move's process dies, the old home is used again, as it was, and the daemon starts
 * there; the request file says what happened either way.
 */
export async function moveHomeNow(options: MoveNowOptions): Promise<"moved" | "failed"> {
  const { paths } = options;
  const spawn = options.spawn ?? ((p, cli) => spawnDaemon(p, cli));
  const healthy = options.healthy ?? waitForHealth;
  const log = options.log;
  // This process is the one moving the home from here to the end (see `moveInProgress`).
  const request: MoveRequest = { ...options.request, state: "moving", pid: process.pid };
  const stopAlive = keepMoveAlive(paths);
  const ended = () => new Date().toISOString();
  const { pid: _pid, ...unowned } = request;
  try {
    // Written before the daemon stops and the copy starts (not during: the home is being copied).
    writeMoveRequest(paths, request);
    await options.close();
    const deps = options.deps ?? systemMoveDeps(paths.root, log);
    const perform =
      options.perform ??
      (options.deps ? moveInProcess(options.deps) : moveInChild({ cliPath: options.cliPath }));
    const outcome = await perform({
      paths,
      to: request.to,
      ...(request.backup ? { backup: request.backup } : {}),
    });
    if (!outcome.ok) {
      if (outcome.crashed) {
        try {
          undoCrashedMove(paths.root, resolve(request.to), deps);
        } catch (err) {
          log("could not undo the cut-off move", { error: errorMessage(err) });
        }
      }
      writeMoveRequest(paths, {
        ...unowned,
        state: "failed",
        endedAt: ended(),
        error: outcome.error,
      });
      log("the home was not moved; starting Preston in it again", { error: outcome.error });
      stopAlive();
      options.releaseLock();
      spawn(paths, options.cliPath);
      return "failed";
    }
    const report = outcome.report;
    const target = homePaths(report.to);
    // The new home's copy of the request: its daemon marks it done once it is up.
    writeMoveRequest(target, { ...unowned, state: "moving", report });
    writeMoveRequest(paths, { ...request, state: "moving", report });
    options.releaseLock();
    log("home moved; starting Preston there", { to: report.to });
    const started = spawn(target, options.cliPath);
    if (await healthy(target, NEW_HOME_HEALTH_MS)) {
      writeMoveRequest(paths, { ...unowned, state: "done", endedAt: ended(), report });
      return "moved";
    }
    // The new home did not come up: back to the old one, as it was.
    // Never two daemons: the one that did not answer is stopped for sure before the old one starts.
    await stopDaemon(target, 5_000).catch(() => false);
    started.stop();
    const error = "Preston did not start in the new home, so the old one is used again.";
    undoMove({ from: paths.root, to: report.to }, deps, {
      pointed: true,
      userEnv: report.userEnv,
    });
    // Kept for a look; a later move of this home may clear and fill the folders again.
    for (const folder of [report.to, ...(report.backup ? [report.backup] : [])]) {
      markUnfinished(folder, paths.root);
    }
    writeMoveRequest(target, { ...unowned, state: "failed", endedAt: ended(), error, report });
    writeMoveRequest(paths, { ...unowned, state: "failed", endedAt: ended(), error, report });
    stopAlive();
    spawn(paths, options.cliPath);
    return "failed";
  } catch (err) {
    // Whatever went wrong here (not in the move itself, which answers for its own failures):
    // Preston must not stay down. It starts again where its home is.
    const error = `The move failed: ${errorMessage(err)}`;
    try {
      log("the home move failed unexpectedly; starting Preston again", { error });
      writeMoveRequest(paths, { ...unowned, state: "failed", endedAt: ended(), error });
    } catch {
      // The daemon that starts finds the request still `moving` and deals with it.
    }
    stopAlive();
    try {
      options.releaseLock();
    } catch {
      // A lock left by a process that is gone is taken over.
    }
    spawn(paths, options.cliPath);
    return "failed";
  } finally {
    stopAlive();
  }
}
