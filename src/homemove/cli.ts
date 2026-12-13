import { resolve } from "node:path";
import { tryConnect } from "../daemon/ensure.js";
import { AlreadyRunningError, acquireLock, processAlive } from "../daemon/lock.js";
import { type HomePaths, homePaths } from "../home.js";
import { pick } from "../i18n/index.js";
import { errorMessage } from "../log.js";
import { type MoveProgress, readHomeInfo, undoMove } from "./move.js";
import { type MoveRequest, readMoveRequest, writeMoveRequest } from "./mover.js";
import {
  keepMoveAlive,
  type MovePerformer,
  moveInChild,
  systemMoveDeps,
  undoCrashedMove,
} from "./process.js";
import { homeStatus } from "./status.js";

export type HomeInvocation =
  | { kind: "home"; action: "status" }
  | { kind: "home"; action: "move"; to: string; backup?: string }
  | { kind: "home"; action: "undo" };

export interface HomeCommandOptions {
  paths: HomePaths;
  /** This executable, which also runs the move itself in a process of its own. */
  cliPath: string;
  print(text: string): void;
  printError(text: string): void;
  /** Does the move (tests). */
  perform?: MovePerformer;
}

/** `preston home ...`: exit code 0 when done (or asked for), 1 when it could not be. */
export async function runHomeCommand(
  invocation: HomeInvocation,
  options: HomeCommandOptions,
): Promise<number> {
  switch (invocation.action) {
    case "status":
      return status(options);
    case "move":
      return move(invocation.to, invocation.backup, options);
    case "undo":
      return undo(options);
  }
}

function describeMove(request: MoveRequest | null): string {
  if (!request) return pick({ en: "none", "zh-CN": "无" });
  const at = request.endedAt ?? request.movingAt ?? request.interruptedAt ?? request.requestedAt;
  const error = request.error ? ` (${request.error})` : "";
  const again =
    request.state === "waiting" && request.interruptedAt
      ? pick({ en: " (cut off once; trying again)", "zh-CN": "（上次被中断，将再试一次）" })
      : "";
  return `${request.state} -> ${request.to} ${at}${error}${again}`;
}

/** "copy 12000/29635 files (41%)", or just the step once the copies are made. */
export function describeProgress(progress: MoveProgress): string {
  if (progress.files === undefined || !progress.totalFiles) return progress.step;
  const percent = progress.totalBytes
    ? Math.min(100, Math.floor(((progress.bytes ?? 0) / progress.totalBytes) * 100))
    : Math.min(100, Math.floor((progress.files / progress.totalFiles) * 100));
  return `${progress.step} ${progress.files}/${progress.totalFiles} files (${percent}%)`;
}

async function status(options: HomeCommandOptions): Promise<number> {
  const { paths, print } = options;
  const info = homeStatus(paths);
  const client = await tryConnect(paths);
  let running: string | undefined;
  if (client) {
    const health = await client
      .request<{ home?: string; pid?: number }>("health")
      .catch(() => undefined);
    running = health?.home ? `${health.home} (pid ${health.pid})` : "?";
    client.close();
  }
  const none = pick({ en: "none", "zh-CN": "无" });
  print(`Home: ${info.home}`);
  print(`Configured (PRESTON_HOME or ~/.preston): ${info.configured}`);
  if (info.pointer) print(`Moved: ${info.configured} -> ${info.pointer.to}`);
  print(`Moved from: ${info.movedFrom.length ? info.movedFrom.join(", ") : none}`);
  print(`Temporary files: ${info.tmp}`);
  print(`Caches: ${info.cache}`);
  print(`Last move: ${describeMove(info.move)}`);
  if (info.moving && info.progress) print(`Moving now: ${describeProgress(info.progress)}`);
  print(`Running: ${running ?? pick({ en: "no", "zh-CN": "否" })}`);
  return info.move?.state === "failed" ? 1 : 0;
}

async function move(
  to: string,
  backup: string | undefined,
  options: HomeCommandOptions,
): Promise<number> {
  const { paths, print, printError } = options;
  const client = await tryConnect(paths);
  if (client) {
    // Preston is running: it moves itself at its next quiet moment.
    try {
      const result = await client.request<{ move: MoveRequest }>("home.move", {
        to: resolve(to),
        ...(backup ? { backup: resolve(backup) } : {}),
      });
      print(
        pick({
          en: `Preston will move its home to ${result.move.to} once no Goal is at work, then start again there. Check with \`preston home status\`.`,
          "zh-CN": `Preston 会在没有 Goal 正在进行时把数据目录搬到 ${result.move.to}，然后在那里重新启动。用 \`preston home status\` 查看进度。`,
        }),
      );
      return 0;
    } catch (err) {
      printError(`preston: ${errorMessage(err)}`);
      return 1;
    } finally {
      client.close();
    }
  }
  // Preston is not running: move now, holding its lock so it cannot start meanwhile.
  let lock: { release(): void };
  try {
    lock = await acquireLock(paths.lock, async (pid) => processAlive(pid));
  } catch (err) {
    printError(`preston: ${err instanceof AlreadyRunningError ? err.message : errorMessage(err)}`);
    return 1;
  }
  const request: MoveRequest = {
    state: "moving",
    to: resolve(to),
    ...(backup ? { backup: resolve(backup) } : {}),
    requestedAt: new Date().toISOString(),
    movingAt: new Date().toISOString(),
    attempts: 1,
  };
  // This process holds the lock and watches the move, which runs in a process of its own.
  const stopAlive = keepMoveAlive(paths);
  try {
    writeMoveRequest(paths, { ...request, pid: process.pid });
    const perform = options.perform ?? moveInChild({ cliPath: options.cliPath });
    const outcome = await perform({
      paths,
      to: request.to,
      ...(request.backup ? { backup: request.backup } : {}),
    });
    if (!outcome.ok) {
      if (outcome.crashed) {
        undoCrashedMove(
          paths.root,
          request.to,
          systemMoveDeps(paths.root, () => {}),
        );
      }
      throw new Error(outcome.error);
    }
    const report = outcome.report;
    const done: MoveRequest = {
      ...request,
      state: "done",
      endedAt: new Date().toISOString(),
      report,
    };
    writeMoveRequest(paths, done);
    writeMoveRequest(homePaths(report.to), done);
    print(
      pick({
        en: `Moved Preston's home to ${report.to} (${report.copied.files} files checked). The old folder ${report.from} is kept; delete it yourself once you are happy.`,
        "zh-CN": `已把 Preston 的数据目录搬到 ${report.to}（已核对 ${report.copied.files} 个文件）。旧目录 ${report.from} 保留着，确认没问题后可自行删除。`,
      }),
    );
    return 0;
  } catch (err) {
    writeMoveRequest(paths, {
      ...request,
      state: "failed",
      endedAt: new Date().toISOString(),
      error: errorMessage(err),
    });
    printError(`preston: ${errorMessage(err)}`);
    return 1;
  } finally {
    stopAlive();
    lock.release();
  }
}

/**
 * Goes back to the folder this home was moved from, as it was at the move: removes the old
 * folder's pointer, restores the user's PRESTON_HOME and reconnects the old worktrees. Preston
 * must be stopped first (`preston stop`). Work done since the move stays in the new folder.
 */
async function undo(options: HomeCommandOptions): Promise<number> {
  const { paths, print, printError } = options;
  const info = readHomeInfo(paths.root);
  const from = info?.movedFrom.at(-1);
  if (!info || !from) {
    printError(
      pick({
        en: `preston: ${paths.root} was not moved here; there is nothing to undo.`,
        "zh-CN": `preston：${paths.root} 不是搬过来的，没有可撤销的搬移。`,
      }),
    );
    return 1;
  }
  const client = await tryConnect(paths);
  if (client) {
    client.close();
    printError(
      pick({
        en: "preston: stop Preston first (`preston stop`), then undo the move.",
        "zh-CN": "preston：请先停止 Preston（`preston stop`），再撤销搬移。",
      }),
    );
    return 1;
  }
  const deps = systemMoveDeps(paths.root, () => {});
  const restoreEnv = deps.userEnv && "previousUserHome" in info;
  const result = undoMove({ from, to: paths.root }, deps, {
    pointed: true,
    ...(restoreEnv ? { userEnv: { previous: info.previousUserHome ?? null } } : {}),
  });
  const request = readMoveRequest(paths);
  if (request) {
    writeMoveRequest(paths, {
      ...request,
      state: "failed",
      error: "Undone by `preston home undo`.",
    });
  }
  const broken = result.worktrees.filter((w) => !w.ok);
  print(
    pick({
      en: `Preston uses ${from} again, as it was when it moved. ${paths.root} is kept. Start Preston to continue.`,
      "zh-CN": `Preston 重新使用 ${from}（保持搬移时的样子）。${paths.root} 保留着。启动 Preston 即可继续。`,
    }),
  );
  for (const w of broken) printError(`worktree not reconnected: ${w.path} (${w.detail})`);
  return broken.length ? 1 : 0;
}
