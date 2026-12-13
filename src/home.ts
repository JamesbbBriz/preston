import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Everything Preston owns lives under one per-user directory, never inside a Project. */
export interface HomePaths {
  root: string;
  config: string;
  db: string;
  ipcToken: string;
  /** Unix domain socket path, or a named pipe on Windows. */
  endpoint: string;
  lock: string;
  logs: string;
  transcripts: string;
  /** Working directory of the Coordinator's agent Session. */
  coordinator: string;
  /** Files the user sent through a chat Channel. */
  attachments: string;
  /** A Project folder for one-off requests that belong to no real project (a picture, an answer). */
  scratch: string;
  /** Temporary files of Preston and every process it starts (`TEMP`, `TMP`, `TMPDIR`). */
  tmp: string;
  /** Tool caches of the processes Preston starts (npm, pip, Go, Playwright, ...). */
  cache: string;
}

/**
 * A home that was moved to another folder (`preston home move`) keeps this file, so a process
 * that still carries the old path (a client started before the move, a stale `PRESTON_HOME`)
 * lands in the new home.
 */
export const MOVED_FILE = "moved.json";

export interface MovedPointer {
  to: string;
  at?: string;
}

/** Where a moved home went, or undefined when this folder is not a moved home. */
export function readMovedPointer(root: string): MovedPointer | undefined {
  try {
    const value = JSON.parse(readFileSync(join(root, MOVED_FILE), "utf8")) as MovedPointer;
    if (!value || typeof value.to !== "string" || !isAbsolute(value.to)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** The folder a home path really is: the end of its `moved.json` pointers (at most a few). */
export function followMoved(root: string): string {
  let current = root;
  const seen = new Set<string>([current.toLowerCase()]);
  for (let hop = 0; hop < 4; hop++) {
    const pointer = readMovedPointer(current);
    if (!pointer) return current;
    const next = resolve(pointer.to);
    // A pointer to a folder that is gone (or a loop) is ignored: the old home is used as is.
    if (seen.has(next.toLowerCase()) || !isDirectory(next)) return current;
    seen.add(next.toLowerCase());
    current = next;
  }
  return current;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The home as configured, before following a move: `PRESTON_HOME`, else `~/.preston`. */
export function configuredHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PRESTON_HOME?.trim();
  return resolve(fromEnv ? fromEnv : join(homedir(), ".preston"));
}

/** Preston's home: `PRESTON_HOME`, else `~/.preston`, following a move to another folder. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return followMoved(configuredHome(env));
}

export function homePaths(root: string): HomePaths {
  return {
    root,
    config: join(root, "config.json"),
    db: join(root, "preston.db"),
    ipcToken: join(root, "ipc-token"),
    endpoint: ipcEndpoint(root),
    lock: join(root, "daemon.lock"),
    logs: join(root, "logs"),
    transcripts: join(root, "transcripts"),
    coordinator: join(root, "coordinator"),
    attachments: join(root, "attachments"),
    scratch: join(root, "scratch"),
    tmp: join(root, "tmp"),
    cache: join(root, "cache"),
  };
}

/** Creates the home directory tree, readable only by the owner. */
export function ensureHome(paths: HomePaths): void {
  for (const dir of [
    paths.root,
    paths.logs,
    paths.transcripts,
    paths.coordinator,
    paths.attachments,
    paths.scratch,
    paths.tmp,
    paths.cache,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The modes above apply only to folders just created, and the home may predate them.
  if (process.platform !== "win32") chmodSync(paths.root, 0o700);
}

/**
 * Tool caches kept under the home's `cache` folder for every process Preston starts, so a
 * Worker's installs and downloads land next to the rest of Preston's data (for example on
 * another drive) instead of in the user profile. Each is the tool's own variable.
 */
export const CACHE_VARIABLES: Readonly<Record<string, string>> = {
  npm_config_cache: "npm",
  npm_config_devdir: "node-gyp",
  YARN_CACHE_FOLDER: "yarn",
  npm_config_store_dir: "pnpm-store",
  PIP_CACHE_DIR: "pip",
  UV_CACHE_DIR: "uv",
  GOCACHE: "go-build",
  GOMODCACHE: "go-mod",
  PLAYWRIGHT_BROWSERS_PATH: "ms-playwright",
  PUPPETEER_CACHE_DIR: "puppeteer",
  XDG_CACHE_HOME: "xdg",
  HF_HOME: "huggingface",
  ELECTRON_CACHE: "electron",
};

const TEMP_VARIABLES = ["TEMP", "TMP", "TMPDIR"] as const;

/** Names of the variables a daemon set itself (`applyHomeProcessEnv`), comma-separated. */
export const SET_MARKER = "PRESTON_SET_VARIABLES";

/** The drive of a Windows path (`C:`), upper case, or undefined. */
function driveOf(path: string): string | undefined {
  const match = /^([a-zA-Z]):/.exec(path);
  return match ? `${(match[1] as string).toUpperCase()}:` : undefined;
}

/**
 * Whether a cache variable the user already set is kept: always outside Windows; on Windows only
 * when it points off the system drive (so caches do not spill onto C:).
 */
function keepsOwnValue(value: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return true;
  const system = driveOf(findVariable(env, "SystemDrive") ?? "C:") ?? "C:";
  const drive = driveOf(value);
  return drive !== undefined && drive !== system;
}

/**
 * The variables that put temporary files and tool caches under the home, given the current
 * environment: `TEMP`/`TMP`/`TMPDIR` always, each cache unless the user set it already (on
 * Windows, unless set to the system drive).
 */
export function homeProcessEnv(
  paths: HomePaths,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of TEMP_VARIABLES) out[name] = paths.tmp;
  // Values an earlier daemon set (this one may have been started by it) are not the user's.
  const ours = new Set((findVariable(env, SET_MARKER) ?? "").split(",").filter(Boolean));
  for (const [name, folder] of Object.entries(CACHE_VARIABLES)) {
    const own = ours.has(name) ? undefined : findVariable(env, name);
    if (own && keepsOwnValue(own, env, platform)) continue;
    out[name] = join(paths.cache, folder);
  }
  return out;
}

/** A variable's value; Windows variable names are case-insensitive. */
function findVariable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value?.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Points this process (and so everything it starts: agents, checks, git, npm) at the home's
 * temp and cache folders. Only the daemon process calls it with `process.env`.
 */
export function applyHomeProcessEnv(
  paths: HomePaths,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const values = homeProcessEnv(paths, env, platform);
  for (const [name, value] of Object.entries(values)) {
    // Windows keeps one variable per name whatever its case: replace it, do not add a twin.
    for (const key of Object.keys(env)) {
      if (key !== name && key.toLowerCase() === name.toLowerCase()) delete env[key];
    }
    env[name] = value;
  }
  if (!findVariable(env, SOCKET_TMP_MARKER)) {
    env[SOCKET_TMP_MARKER] = SOCKET_TMP;
  }
  env[SET_MARKER] = Object.keys(values).join(",");
  mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
  mkdirSync(paths.cache, { recursive: true, mode: 0o700 });
  return values;
}

// Unix socket paths are limited to about 104 bytes on macOS.
const MAX_SOCKET_PATH = 100;
const SOCKET_TMP_MARKER = "PRESTON_SOCKET_TMPDIR";
const SOCKET_TMP = process.env[SOCKET_TMP_MARKER]?.trim() || tmpdir();

/** The IPC endpoint of a home folder. */
export function ipcEndpoint(root: string): string {
  const id = createHash("sha256").update(root).digest("hex").slice(0, 16);
  if (process.platform === "win32") return `\\\\.\\pipe\\preston-${id}`;
  const inHome = join(root, "preston.sock");
  if (inHome.length <= MAX_SOCKET_PATH) return inHome;
  // A shared temp folder gets a private folder of this user's own, never a bare socket path.
  // Not `tmpdir()`: the daemon points TMPDIR into its home, and clients must find the same path.
  return join(SOCKET_TMP, `preston-${process.getuid?.() ?? 0}`, `${id}.sock`);
}
