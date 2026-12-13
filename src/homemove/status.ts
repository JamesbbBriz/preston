import { configuredHome, type HomePaths, readMovedPointer } from "../home.js";
import { readHomeInfo } from "./move.js";
import { moveInProgress, readMoveProgress, readMoveRequest } from "./mover.js";

/** Where a home is, how it got there, and the last move asked for (`preston home status`). */
export function homeStatus(paths: HomePaths, env: NodeJS.ProcessEnv = process.env) {
  const configured = configuredHome(env);
  const moving = moveInProgress(paths);
  return {
    home: paths.root,
    configured,
    pointer: readMovedPointer(configured) ?? null,
    movedFrom: readHomeInfo(paths.root)?.movedFrom ?? [],
    move: readMoveRequest(paths) ?? null,
    /** A process is moving this home right now, and how far it is. */
    moving,
    progress: moving ? (readMoveProgress(paths) ?? null) : null,
    tmp: paths.tmp,
    cache: paths.cache,
  };
}
