import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type Clock, isoNow, sleep } from "../clock.js";
import { processAlive } from "../daemon/lock.js";
import type { HomePaths } from "../home.js";
import { pick } from "../i18n/index.js";
import type { Logger } from "../log.js";
import { writeFileAtomic } from "../util/atomic-write.js";
import {
  checkMove,
  checkSpace,
  INCOMPLETE_FILE,
  MoveError,
  type MoveProgress,
  type MoveReport,
} from "./move.js";

/**
 * A move of Preston's home asked for (`preston home move`, IPC `home.move`), kept in
 * `<home>/upgrade/move-home.json`: it waits, however long it takes, until no Goal would be cut
 * off (including checks and landing), then the daemon stops and moves its home (`performMove`).
 * A request found when the daemon starts is picked up again, so one queued earlier runs at the
 * first quiet moment.
 */
export interface MoveRequest {
  state: "waiting" | "moving" | "done" | "failed";
  to: string;
  backup?: string;
  requestedAt: string;
  movingAt?: string;
  endedAt?: string;
  error?: string;
  /** The process moving the home (state `moving`): while it lives, the move is under way. */
  pid?: number;
  /** How many times this move was started (a move cut off once is tried once more). */
  attempts?: number;
  /** When a start of this move was found cut off (its process gone, the home unchanged). */
  interruptedAt?: string;
  /** What was copied and checked, once done. */
  report?: MoveReport;
}

/** A move is started at most this many times: once, and once more when the first was cut off. */
export const MOVE_ATTEMPTS = 2;

/**
 * How long a newly started daemon runs before it begins a queued move, so startup health checks
 * (for example after an update or login) see the daemon answer before it stops to move.
 */
export const MOVE_SETTLE_MS = 60_000;

/** A moving process says it is alive this often (`<home>/tmp/move-alive`)... */
export const MOVE_ALIVE_EVERY_MS = 2_000;
/** ...and one that has not for this long is not moving any more, whatever its pid says. */
export const MOVE_ALIVE_STALE_MS = 30_000;

export function moveRequestFile(paths: HomePaths): string {
  return join(paths.root, "upgrade", "move-home.json");
}

/**
 * While a move runs, what it writes goes under `<home>/tmp`, which is not copied: a file that
 * changed in the home while it is copied would make the copy differ from it.
 */
export function moveAliveFile(paths: HomePaths): string {
  return join(paths.tmp, "move-alive");
}

export function moveProgressFile(paths: HomePaths): string {
  return join(paths.tmp, "move-progress.json");
}

export function readMoveRequest(paths: HomePaths): MoveRequest | undefined {
  try {
    const value = JSON.parse(readFileSync(moveRequestFile(paths), "utf8")) as MoveRequest;
    return value && typeof value.state === "string" && typeof value.to === "string"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeMoveRequest(paths: HomePaths, request: MoveRequest): void {
  mkdirSync(join(paths.root, "upgrade"), { recursive: true, mode: 0o700 });
  writeFileAtomic(moveRequestFile(paths), `${JSON.stringify(request, null, 2)}\n`);
}

/** The moving process is alive (called every `MOVE_ALIVE_EVERY_MS` while it moves the home). */
export function markMoveAlive(paths: HomePaths): void {
  try {
    mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
    writeFileSync(moveAliveFile(paths), String(process.pid));
  } catch {
    // The next beat tries again.
  }
}

/** How far the running move is, with when it last said so; undefined when none is running. */
export function readMoveProgress(paths: HomePaths): (MoveProgress & { at: string }) | undefined {
  try {
    const value = JSON.parse(readFileSync(moveProgressFile(paths), "utf8")) as MoveProgress & {
      at: string;
    };
    return value && typeof value.step === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a process is moving this home right now: the request says `moving`, the process it
 * names is alive, and it said so a moment ago. Nothing answers on the home's endpoint meanwhile,
 * and that is not a daemon that failed to start: nothing may start in this home while it copies.
 */
export function moveInProgress(paths: HomePaths, now: number = Date.now()): boolean {
  const request = readMoveRequest(paths);
  if (request?.state !== "moving" || !request.pid || !processAlive(request.pid)) return false;
  try {
    return now - statSync(moveAliveFile(paths)).mtimeMs < MOVE_ALIVE_STALE_MS;
  } catch {
    return false;
  }
}

export interface HomeMoverDeps {
  paths: HomePaths;
  clock: Clock;
  log: Logger;
  /** Nothing a stop would cut off: no Coordinator turn, Worker turn, check, landing or update. */
  canMove(): boolean;
  /** Stops this daemon, moves the home and starts the daemon there (the daemon process only). */
  move?(request: MoveRequest): void;
  /**
   * Puts back what a cut-off move may have changed outside the home's files (the worktrees'
   * links in their repositories), before the home is used or moved again.
   */
  recover?(request: MoveRequest): void;
  /** How long this daemon runs before a move starts (`MOVE_SETTLE_MS`; tests shorten it). */
  settleMs?: number;
}

/** How long after its start a daemon puts a cut-off move's worktree links back. */
const RECOVER_AFTER_MS = 2_000;

export class HomeMover {
  private pending: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private readonly bornAt: number;
  private readonly abort = new AbortController();

  constructor(private readonly deps: HomeMoverDeps) {
    this.bornAt = deps.clock.now();
  }

  status(): MoveRequest | null {
    return readMoveRequest(this.deps.paths) ?? null;
  }

  /** Stops waiting for a quiet moment (on daemon shutdown). */
  stop(): void {
    this.abort.abort();
  }

  /**
   * At start: a request still waiting is armed again; one this daemon's home was the target of
   * is finished (the move started this daemon); one cut off while moving (its process ended with
   * the home unchanged: a crash, a kill, a power cut) is tried once more, then recorded as
   * failed.
   */
  onStart(): void {
    try {
      this.pickUp();
    } catch (err) {
      // A move's bookkeeping never keeps Preston from starting.
      this.deps.log.error("could not pick up the home move request", { error: err });
    }
  }

  private pickUp(): void {
    const request = readMoveRequest(this.deps.paths);
    if (!request) return;
    const here = samePath(resolve(request.to), this.deps.paths.root);
    if (request.state === "moving" && here) {
      // The marker of an unfinished copy, when the move ended between pointing and removing it.
      try {
        rmSync(join(this.deps.paths.root, INCOMPLETE_FILE), { force: true });
      } catch {
        // A stray file in the home; nothing reads it here.
      }
      const { pid: _pid, ...rest } = request;
      writeMoveRequest(this.deps.paths, {
        ...rest,
        state: "done",
        endedAt: isoNow(this.deps.clock),
      });
      this.deps.log.info("home moved here", { from: request.report?.from });
      return;
    }
    if (request.state === "moving") {
      this.cutOff(request);
      return;
    }
    if (request.state === "waiting" && !here && this.deps.move) {
      this.deps.log.info("a home move is waiting", { to: request.to });
      this.arm(request);
    }
  }

  /** A request left `moving` by a process that is gone: this home is as it was. */
  private cutOff(request: MoveRequest): void {
    const { pid: _pid, movingAt: _movingAt, ...rest } = request;
    // A request written before attempts were counted was started once.
    const attempts = request.attempts ?? 1;
    // Not in the middle of starting: it runs git, and a starting daemon must answer first.
    const recover = this.deps.recover;
    if (recover) {
      this.recovering = (async () => {
        if (!(await this.pause(RECOVER_AFTER_MS))) return;
        try {
          recover(request);
        } catch (err) {
          this.deps.log.warn("could not check the worktrees after a cut-off move", { error: err });
        }
      })();
    }
    if (attempts < MOVE_ATTEMPTS && this.deps.move) {
      const waiting: MoveRequest = {
        ...rest,
        state: "waiting",
        attempts,
        interruptedAt: isoNow(this.deps.clock),
      };
      writeMoveRequest(this.deps.paths, waiting);
      this.deps.log.warn("a home move was cut off; trying it once more", {
        to: request.to,
        attempts,
      });
      this.arm(waiting);
      return;
    }
    writeMoveRequest(this.deps.paths, {
      ...rest,
      state: "failed",
      attempts,
      endedAt: isoNow(this.deps.clock),
      error:
        request.error ??
        (attempts > 1
          ? `The move was cut off ${attempts} times; nothing was changed in this home.`
          : "The move was cut off; nothing was changed in this home."),
    });
    this.deps.log.warn("a home move was cut off; not tried again", { to: request.to, attempts });
  }

  /** Asks for a move; returns where it stands. Checks the target first (nothing is changed). */
  request(to: string, backup?: string): MoveRequest {
    if (!this.deps.move) {
      throw new MoveError(
        pick({
          en: "Only Preston's background service can move its home.",
          "zh-CN": "只有 Preston 的后台服务能搬移它的数据目录。",
        }),
      );
    }
    if (!isAbsolute(to) || (backup !== undefined && !isAbsolute(backup))) {
      throw new MoveError("Give full paths for the new home and the backup.");
    }
    const current = readMoveRequest(this.deps.paths);
    if (this.pending && current) return current;
    const options = {
      from: this.deps.paths,
      to: resolve(to),
      ...(backup ? { backup: resolve(backup) } : {}),
    };
    checkMove(options);
    checkSpace(options);
    const request: MoveRequest = {
      state: "waiting",
      to: options.to,
      ...(options.backup ? { backup: options.backup } : {}),
      requestedAt: isoNow(this.deps.clock),
    };
    writeMoveRequest(this.deps.paths, request);
    this.deps.log.info("home move asked for", { to: request.to });
    this.arm(request);
    return request;
  }

  /** Resolves once the asked-for move has been handed to the daemon (tests). */
  async settled(): Promise<void> {
    await this.recovering;
    await this.pending;
  }

  private async pause(ms: number): Promise<boolean> {
    if (this.abort.signal.aborted) return false;
    try {
      await sleep(this.deps.clock, ms, this.abort.signal);
      return !this.abort.signal.aborted;
    } catch {
      return false;
    }
  }

  private arm(request: MoveRequest): void {
    if (this.pending) return;
    this.pending = this.run(request).finally(() => {
      this.pending = undefined;
    });
  }

  private async run(request: MoveRequest): Promise<void> {
    // Yield first, so the IPC answer goes out before this daemon closes.
    if (!(await this.pause(200))) return;
    // Not while whoever started this daemon may still be checking that it answers.
    const settleMs = this.deps.settleMs ?? MOVE_SETTLE_MS;
    for (;;) {
      const left = settleMs - (this.deps.clock.now() - this.bornAt);
      if (left <= 0) break;
      if (!(await this.pause(Math.min(left, 5_000)))) return;
    }
    await this.recovering;
    if (this.abort.signal.aborted) return;
    const { interruptedAt: _interruptedAt, ...rest } = request;
    for (;;) {
      while (!this.deps.canMove()) {
        if (!(await this.pause(5_000))) return;
      }
      const moving: MoveRequest = {
        ...rest,
        state: "moving",
        movingAt: isoNow(this.deps.clock),
        attempts: (request.attempts ?? 0) + 1,
        // This process moves the home (`moveHomeNow`); it says it is alive from here on.
        pid: process.pid,
      };
      try {
        markMoveAlive(this.deps.paths);
        writeMoveRequest(this.deps.paths, moving);
      } catch (err) {
        // Nothing has started: the request is still waiting, and so is this.
        this.deps.log.warn("could not record the start of the home move; trying again", {
          error: err,
        });
        if (!(await this.pause(5_000))) return;
        continue;
      }
      this.deps.move?.(moving);
      return;
    }
  }
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
