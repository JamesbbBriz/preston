import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type HomePaths, homePaths, MOVED_FILE, type MovedPointer } from "../home.js";
import { fileForScope } from "../memory/files.js";
import { writeFileAtomic } from "../util/atomic-write.js";

/**
 * Moving Preston's home to another folder (`preston home move`), for example off the system
 * drive. The daemon is stopped while it runs (see `HomeMover`); the old folder is only copied,
 * never deleted, and keeps a `moved.json` pointer, so a process that still carries its path lands
 * in the new home. Deleting the old copy is left to the user.
 */

/** In the new home: the folders it was moved from, oldest first, and how to undo the move. */
export const HOME_FILE = "home.json";

export interface HomeInfo {
  movedFrom: string[];
  movedAt?: string;
  /** The user's `PRESTON_HOME` before the move (Windows), null when it was not set. */
  previousUserHome?: string | null;
}

/**
 * In a folder a move is still filling (the new home, the backup): which home it is a copy of.
 * It is removed once the move is complete, so a folder that still has it is what an interrupted
 * move left, and the next move of the same home clears and fills it again.
 */
export const INCOMPLETE_FILE = ".preston-move-incomplete";

/** Not copied: the running daemon's lock, temporary files and caches (rebuilt on use). */
const SKIPPED_TOP = new Set(["daemon.lock", MOVED_FILE, "tmp", "cache"]);

/** Not counted in a copy: the marker that says it is not complete yet. */
const SKIPPED_IN_COPY = new Set([INCOMPLETE_FILE]);

/** Small text files whose paths are rewritten (logs and transcripts stay as they were written). */
const REWRITTEN_DIRS = ["memory", "upgrade", "reviews"];
const REWRITTEN_EXTENSIONS = new Set([".json", ".md", ".txt"]);
const REWRITE_MAX_BYTES = 5 * 1024 * 1024;

export class MoveError extends Error {}

export interface TreeStats {
  files: number;
  bytes: number;
  links: number;
}

export interface MoveReport {
  from: string;
  to: string;
  backup?: string;
  copied: TreeStats;
  backedUp?: TreeStats;
  /** Rows per table, the same before and after. */
  tables: Record<string, number>;
  integrity: string;
  /** Values rewritten in the database, by table.column. */
  rewrittenValues: Record<string, number>;
  rewrittenFiles: string[];
  worktrees: { path: string; ok: boolean; detail?: string }[];
  userEnv?: { previous: string | null; set: string };
  warnings: string[];
}

export interface MoveDeps {
  /** Runs a program and returns its exit code and output (git, reg, powershell). */
  exec(
    command: string,
    args: string[],
    cwd?: string,
  ): { code: number; stdout: string; stderr: string };
  /** Reads and sets the user's own PRESTON_HOME (Windows); absent elsewhere. */
  userEnv?: {
    get(): string | null;
    set(value: string | null): void;
  };
  now(): Date;
  log(message: string, data?: Record<string, unknown>): void;
  /** How far the move is, a few times a second while it copies and at every later step. */
  progress?(progress: MoveProgress): void;
}

/** Where a running move is: the step, and while copying how much of the home is done. */
export interface MoveProgress {
  step: "checking" | "backup" | "copy" | "database" | "files" | "worktrees" | "pointing";
  files?: number;
  bytes?: number;
  totalFiles?: number;
  totalBytes?: number;
}

export interface MoveOptions {
  from: HomePaths;
  to: string;
  backup?: string;
}

// --- checks before anything is touched ------------------------------------------------------

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function emptyOrMissing(path: string): boolean {
  if (!existsSync(path)) return true;
  return statSync(path).isDirectory() && readdirSync(path).length === 0;
}

/** Whether a folder is what an interrupted move of this home left (its marker names the home). */
function leftoverOf(path: string, from: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(path, INCOMPLETE_FILE), "utf8")) as {
      from?: unknown;
    };
    return typeof marker.from === "string" && same(resolve(marker.from), resolve(from));
  } catch {
    return false;
  }
}

/** A folder a move can fill: missing, empty (also one left empty), or its own unfinished copy. */
function usable(path: string, from: string): boolean {
  return emptyOrMissing(path) || leftoverOf(path, from);
}

/** Throws a MoveError when the move cannot go ahead; nothing is changed. */
export function checkMove(options: MoveOptions): void {
  const from = resolve(options.from.root);
  const to = resolve(options.to);
  if (!isAbsolute(options.to))
    throw new MoveError(`Give a full path for the new home: ${options.to}`);
  if (same(from, to)) throw new MoveError("The new home is the folder Preston already uses.");
  if (inside(to, from) || inside(from, to)) {
    throw new MoveError("The new home cannot be inside the current one, or contain it.");
  }
  if (!usable(to, from))
    throw new MoveError(`${to} already has files in it; choose an empty folder.`);
  if (options.backup) {
    const backup = resolve(options.backup);
    if (same(backup, to) || inside(backup, from) || inside(from, backup) || inside(backup, to)) {
      throw new MoveError("The backup folder must be separate from both homes.");
    }
    if (!usable(backup, from)) {
      throw new MoveError(`${backup} already has files in it; choose an empty folder.`);
    }
  }
  if (!existsSync(options.from.db)) throw new MoveError(`There is no Preston database in ${from}.`);
}

function same(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The space a copy of the home needs, and whether the target drive has it (twice with a backup). */
export function checkSpace(
  options: MoveOptions,
  home: TreeStats = treeStats(options.from.root, true),
): { needed: number; free: number | undefined } {
  const needed = home.bytes * (options.backup ? 2 : 1);
  const free = freeBytes(options.to);
  if (free !== undefined && free < needed * 1.05) {
    throw new MoveError(
      `Not enough free space for the move: ${mb(needed)} needed, ${mb(free)} free on ${options.to}.`,
    );
  }
  return { needed, free };
}

function freeBytes(path: string): number | undefined {
  let dir = resolve(path);
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  try {
    const st = statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return undefined;
  }
}

const mb = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

// --- copying and comparing ------------------------------------------------------------------

function skippedTop(root: string, path: string): boolean {
  const rel = relative(root, path);
  if (!rel || rel.includes(sep)) return false;
  return SKIPPED_TOP.has(rel);
}

/**
 * Files, bytes and links under a folder (links are not followed), as the copy sees it. With
 * `skipTop`, a home's own skipped entries are left out; `skip` names more top-level entries.
 */
export function treeStats(root: string, skipTop = false, skip?: ReadonlySet<string>): TreeStats {
  const stats: TreeStats = { files: 0, bytes: 0, links: 0 };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (skipTop && skippedTop(root, path)) continue;
      if (skip && dir === root && skip.has(entry.name)) continue;
      if (entry.isSymbolicLink()) stats.links++;
      else if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        stats.files++;
        stats.bytes += lstatSync(path).size;
      }
    }
  };
  walk(root);
  return stats;
}

/** A link as it is (not what it points at); on Windows a folder link may have to be a junction. */
function copyLink(source: string, target: string): void {
  const to = readlinkSync(source);
  try {
    symlinkSync(to, target);
  } catch (err) {
    // Without the right to make symbolic links, Windows still allows a junction to a folder.
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    symlinkSync(to, target, "junction");
  }
}

/** One file with its times (and, outside Windows, its mode); never over an existing file. */
function copyFile(source: string, target: string): number {
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const st = statSync(source);
  // A read-only file (a git object) must be writable while its times are set.
  const readOnly = (st.mode & 0o200) === 0;
  if (readOnly) chmodSync(target, st.mode | 0o200);
  utimesSync(target, st.atime, st.mtime);
  if (readOnly || process.platform !== "win32") chmodSync(target, st.mode);
  return st.size;
}

/**
 * Copies a folder's contents into an existing folder, file by file. Not `fs.cpSync`: Node 24
 * ends the whole process (exit 0xC0000409, nothing thrown) when its target already exists
 * directly under a drive root, which is where a new home usually goes (`D:\preston-data`).
 */
export function copyTree(
  from: string,
  to: string,
  options: { skip?(source: string): boolean; copied?(bytes: number): void } = {},
): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    if (options.skip?.(source)) continue;
    const target = join(to, entry.name);
    if (entry.isSymbolicLink()) copyLink(source, target);
    else if (entry.isDirectory()) {
      mkdirSync(target);
      copyTree(source, target, options);
      if (process.platform !== "win32") chmodSync(target, statSync(source).mode & 0o7777);
    } else if (entry.isFile()) options.copied?.(copyFile(source, target));
    // Anything else (a socket, a device) is not part of a home's data.
  }
}

/** How often a copy says how far it is. */
const PROGRESS_EVERY_MS = 500;

/**
 * Two times of one file are the same when this close: a copy keeps its source's time to the
 * millisecond on NTFS and ext4, to two seconds on FAT.
 */
const SAME_TIME_MS = 2_000;

/** How many times a copy is compared with the home (and brought up to date) before giving up. */
const COMPARE_PASSES = 5;

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Compares a copy with the folder it was made from, entry by entry, and brings up to date what
 * differs: a file with another size or time (or missing) is copied again, an entry the source
 * no longer has is removed. Returns how many entries it had to fix and what the source holds.
 * A pass that fixes nothing has checked every file's presence, size and time.
 */
export function compareAndFix(
  from: string,
  to: string,
  skip: (source: string) => boolean,
): { fixed: number; stats: TreeStats } {
  const stats: TreeStats = { files: 0, bytes: 0, links: 0 };
  let fixed = 0;
  const replace = (target: string) => rmSync(target, { recursive: true, force: true });
  const walk = (sourceDir: string, targetDir: string) => {
    const names = new Set<string>();
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      const source = join(sourceDir, entry.name);
      if (skip(source)) continue;
      const target = join(targetDir, entry.name);
      const there = lstatOrUndefined(target);
      if (entry.isSymbolicLink()) {
        names.add(entry.name);
        stats.links++;
        // Only that it is a link: Windows may give a junction's target back in another form.
        if (!there?.isSymbolicLink()) {
          replace(target);
          copyLink(source, target);
          fixed++;
        }
      } else if (entry.isDirectory()) {
        names.add(entry.name);
        if (!there?.isDirectory() || there.isSymbolicLink()) {
          replace(target);
          mkdirSync(target);
          fixed++;
        }
        walk(source, target);
      } else if (entry.isFile()) {
        names.add(entry.name);
        const st = statSync(source);
        let size = st.size;
        if (
          !there?.isFile() ||
          there.size !== st.size ||
          Math.abs(there.mtimeMs - st.mtimeMs) > SAME_TIME_MS
        ) {
          if (there && (there.mode & 0o200) === 0) chmodSync(target, 0o644);
          replace(target);
          size = copyFile(source, target);
          fixed++;
        }
        stats.files++;
        stats.bytes += size;
      }
    }
    for (const name of readdirSync(targetDir)) {
      if (names.has(name) || (targetDir === to && SKIPPED_IN_COPY.has(name))) continue;
      replace(join(targetDir, name));
      fixed++;
    }
  };
  walk(from, to);
  return { fixed, stats };
}

/**
 * Copies the home (without the lock, temp files and caches) into a folder that is missing,
 * empty, or what an interrupted move of this home left, and checks the copy is complete: every
 * file there, with its size and time. Preston is stopped while this runs, but a line may still
 * reach its log, so a file that changed after it was copied is copied again rather than failing
 * the move; a home that keeps changing does fail it. The folder carries `INCOMPLETE_FILE` until
 * the caller removes it (`finishCopy`).
 */
export function copyHome(
  from: string,
  to: string,
  progress?: (done: { files: number; bytes: number }) => void,
): TreeStats {
  if (leftoverOf(to, from)) rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  writeJson(join(to, INCOMPLETE_FILE), { from, startedAt: new Date().toISOString() });
  const skip = (source: string) => skippedTop(from, source);
  const done = { files: 0, bytes: 0 };
  let told = 0;
  copyTree(from, to, {
    skip,
    copied: (bytes) => {
      done.files++;
      done.bytes += bytes;
      if (!progress || done.files % 32 !== 0) return;
      const now = Date.now();
      if (now - told < PROGRESS_EVERY_MS) return;
      told = now;
      progress(done);
    },
  });
  progress?.(done);
  let fixed = 0;
  for (let pass = 0; pass < COMPARE_PASSES; pass++) {
    const compared = compareAndFix(from, to, skip);
    if (compared.fixed === 0) return compared.stats;
    fixed = compared.fixed;
  }
  throw new MoveError(
    `The copy in ${to} does not match: files in ${from} keep changing (${fixed} at the last look). Is something still using it?`,
  );
}

/** The copy is complete and in use: it is no longer what an interrupted move left. */
export function finishCopy(folder: string): void {
  rmSync(join(folder, INCOMPLETE_FILE), { force: true });
}

/**
 * A finished copy whose move was undone after all: it is marked unfinished again, so that the
 * next move of the same home may clear and fill the folder instead of refusing it.
 */
export function markUnfinished(folder: string, from: string): void {
  try {
    if (!existsSync(folder)) return;
    writeJson(join(folder, INCOMPLETE_FILE), { from, startedAt: new Date().toISOString() });
  } catch {
    // The folder is then simply left as it is.
  }
}

// --- the database ---------------------------------------------------------------------------

interface TableInfo {
  name: string;
  textColumns: string[];
}

function tables(db: DatabaseSync): TableInfo[] {
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as { name: string; sql: string | null }[];
  const virtual = rows.filter((r) => /^CREATE VIRTUAL/i.test(r.sql ?? "")).map((r) => r.name);
  // A virtual table's shadow tables (memory_fts_data, ...) belong to it.
  const shadow = (name: string) => virtual.some((v) => name.startsWith(`${v}_`));
  return rows
    .filter((r) => !virtual.includes(r.name) && !shadow(r.name))
    .map((r) => ({
      name: r.name,
      textColumns: (
        db.prepare(`PRAGMA table_info("${r.name}")`).all() as { name: string; type: string }[]
      )
        .filter((c) => c.type === "" || /TEXT|CHAR|CLOB/i.test(c.type))
        .map((c) => c.name),
    }));
}

/** Rows per table of a database, read-only. */
export function tableCounts(dbPath: string): Record<string, number> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const out: Record<string, number> = {};
    for (const t of tables(db)) {
      out[t.name] = (db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n;
    }
    return out;
  } finally {
    db.close();
  }
}

export function integrityCheck(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    return rows.map((r) => r.integrity_check).join("; ");
  } finally {
    db.close();
  }
}

/**
 * The ways a home path is written in stored text: as is, with forward slashes, and escaped in
 * JSON. Each is replaced by the same form of the new path, only where the path ends (so
 * `.preston-demo` is not taken for `.preston`).
 */
export function pathRewriter(oldRoot: string, newRoot: string, platform = process.platform) {
  const forms = (p: string) => {
    const raw = p.replace(/[\\/]+$/, "");
    const forward = raw.replace(/\\/g, "/");
    const escaped = raw.replace(/\\/g, "\\\\");
    return [escaped, raw, forward];
  };
  const olds = forms(oldRoot);
  const news = forms(newRoot);
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const flags = platform === "win32" ? "gi" : "g";
  const patterns = olds.map((o, i) => ({
    re: new RegExp(`${escapeRe(o)}(?![\\w.-])`, flags),
    to: news[i] as string,
  }));
  const needles = [...new Set(olds)].map((o) => (platform === "win32" ? o.toLowerCase() : o));
  return {
    /** Lower-cased (Windows) needles for a quick SQL filter. */
    needles,
    apply(text: string): string {
      let out = text;
      // Plain strings as replacements: a `$` in a path must stay a `$`.
      for (const p of patterns) out = out.replace(p.re, () => p.to);
      return out;
    },
  };
}

/** Replaces the old home's path by the new one in every text value of the database. */
export function rewriteDatabase(
  dbPath: string,
  oldRoot: string,
  newRoot: string,
): Record<string, number> {
  const rewriter = pathRewriter(oldRoot, newRoot);
  const db = new DatabaseSync(dbPath);
  const counts: Record<string, number> = {};
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of tables(db)) {
        for (const column of table.textColumns) {
          const where = rewriter.needles
            .map(
              (_, i) =>
                `instr(${process.platform === "win32" ? "lower" : ""}("${column}"), :n${i}) > 0`,
            )
            .join(" OR ");
          const params = Object.fromEntries(rewriter.needles.map((n, i) => [`n${i}`, n]));
          const rows = db
            .prepare(
              `SELECT rowid AS rid, "${column}" AS v FROM "${table.name}" WHERE typeof("${column}") = 'text' AND (${where})`,
            )
            .all(params) as { rid: number; v: string }[];
          const update = db.prepare(
            `UPDATE "${table.name}" SET "${column}" = :v WHERE rowid = :rid`,
          );
          let n = 0;
          for (const row of rows) {
            const next = rewriter.apply(row.v);
            if (next === row.v) continue;
            update.run({ v: next, rid: row.rid });
            n++;
          }
          if (n) counts[`${table.name}.${column}`] = n;
        }
      }
      // Memory's search index holds the old text: emptied, it is rebuilt when Preston starts.
      const fts = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'memory_fts'").get() as
        | { x: number }
        | undefined;
      if (fts) db.exec("DELETE FROM memory_fts");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return counts;
}

// --- files ----------------------------------------------------------------------------------

/** Rewrites the home's path in config and the small text files Preston reads back. */
export function rewriteFiles(newRoot: string, oldRoot: string): string[] {
  const rewriter = pathRewriter(oldRoot, newRoot);
  const changed: string[] = [];
  const consider = (path: string) => {
    if (!REWRITTEN_EXTENSIONS.has(extname(path).toLowerCase())) return;
    const st = statSync(path);
    if (st.size > REWRITE_MAX_BYTES) return;
    const text = readFileSync(path, "utf8");
    const next = rewriter.apply(text);
    if (next === text) return;
    writeFileSync(path, next, { mode: st.mode & 0o777 });
    changed.push(relative(newRoot, path));
  };
  for (const entry of readdirSync(newRoot, { withFileTypes: true })) {
    if (entry.isFile()) consider(join(newRoot, entry.name));
  }
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) consider(path);
    }
  };
  for (const name of REWRITTEN_DIRS) {
    const dir = join(newRoot, name);
    if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
  }
  renameMemoryFiles(newRoot);
  return changed;
}

/** A project's memory file is named after its path: one whose path changed gets its new name. */
function renameMemoryFiles(newRoot: string): void {
  const dir = join(newRoot, "memory", "projects");
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const header = /<!--\s*project:\s*(.+?)\s*-->/.exec(readFileSync(path, "utf8"));
    if (!header?.[1]) continue;
    const wanted = fileForScope(join(newRoot, "memory"), `project:${header[1]}`);
    if (same(wanted, path) || existsSync(wanted)) continue;
    renameSync(path, wanted);
  }
}

// --- worktrees ------------------------------------------------------------------------------

/** Linked git worktrees under `<home>/worktrees/<project>/<goal>`. */
export function homeWorktrees(root: string): string[] {
  const dir = join(root, "worktrees");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const project of readdirSync(dir, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const goal of readdirSync(join(dir, project.name), { withFileTypes: true })) {
      const path = join(dir, project.name, goal.name);
      if (
        goal.isDirectory() &&
        existsSync(join(path, ".git")) &&
        statSync(join(path, ".git")).isFile()
      ) {
        out.push(path);
      }
    }
  }
  return out;
}

/** Points each copied worktree's repository at its new folder (`git worktree repair`). */
export function repairWorktrees(
  paths: string[],
  deps: Pick<MoveDeps, "exec">,
  relink?: { from: string; to: string },
): { path: string; ok: boolean; detail?: string }[] {
  return paths.map((path) => {
    if (relink) relinkGitFile(path, relink.from, relink.to);
    const repaired = deps.exec("git", ["worktree", "repair"], path);
    if (repaired.code !== 0) {
      return { path, ok: false, detail: (repaired.stderr || repaired.stdout).trim() };
    }
    const top = deps.exec("git", ["rev-parse", "--show-toplevel"], path);
    const ok = top.code === 0 && same(resolve(top.stdout.trim()), resolve(path));
    return ok ? { path, ok } : { path, ok, detail: (top.stderr || top.stdout).trim() };
  });
}

/** Whether git sees this folder as the worktree it is. */
function worktreeHealthy(path: string, deps: Pick<MoveDeps, "exec">): boolean {
  const top = deps.exec("git", ["rev-parse", "--show-toplevel"], path);
  return top.code === 0 && same(resolve(top.stdout.trim()), resolve(path));
}

/**
 * A worktree whose repository was in the home too (a scratch Project) names it in its `.git`
 * file: that path moves with the home.
 */
function relinkGitFile(worktree: string, from: string, to: string): void {
  const file = join(worktree, ".git");
  const text = readFileSync(file, "utf8");
  const next = pathRewriter(from, to).apply(text);
  if (next !== text) writeFileSync(file, next);
}

// --- the move -------------------------------------------------------------------------------

export function readHomeInfo(root: string): HomeInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(join(root, HOME_FILE), "utf8")) as HomeInfo;
    return Array.isArray(info?.movedFrom) ? info : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Backs up, copies, checks and rewrites the home in a new folder, then points the old one (and
 * the user's PRESTON_HOME) at it. The daemon must be stopped. On failure everything done to the
 * old home is undone (`undoMove`) and the error is thrown; the new folder is left for a look.
 */
export function performMove(options: MoveOptions, deps: MoveDeps): MoveReport {
  deps.progress?.({ step: "checking" });
  checkMove(options);
  checkSpace(options);
  const from = resolve(options.from.root);
  const to = resolve(options.to);
  const report: MoveReport = {
    from,
    to,
    ...(options.backup ? { backup: resolve(options.backup) } : {}),
    copied: { files: 0, bytes: 0, links: 0 },
    tables: {},
    integrity: "",
    rewrittenValues: {},
    rewrittenFiles: [],
    worktrees: [],
    warnings: [],
  };
  const before = tableCounts(options.from.db);
  // A worktree already broken before the move (its repository gone) does not stop it.
  const healthyBefore = new Set(
    homeWorktrees(from)
      .filter((path) => worktreeHealthy(path, deps))
      .map((path) => relative(from, path)),
  );
  // Counted now: reading the database above may have made its side files (-wal, -shm).
  const total = treeStats(from, true);
  const copying =
    (step: "backup" | "copy") =>
    ({ files, bytes }: { files: number; bytes: number }) =>
      deps.progress?.({ step, files, bytes, totalFiles: total.files, totalBytes: total.bytes });
  // Both lines are written before their copy starts: the log is one of the files copied.
  if (options.backup) {
    deps.log("backing up the home", { to: report.backup });
    report.backedUp = copyHome(from, resolve(options.backup), copying("backup"));
  }
  deps.log("copying the home", { to });
  report.copied = copyHome(from, to, copying("copy"));
  deps.progress?.({ step: "database" });
  const newPaths = homePaths(to);
  report.integrity = integrityCheck(newPaths.db);
  if (report.integrity !== "ok")
    throw new MoveError(`The copied database is damaged: ${report.integrity}`);
  const after = tableCounts(newPaths.db);
  for (const [name, n] of Object.entries(before)) {
    if (after[name] !== n) {
      throw new MoveError(`The copied database lost rows in ${name}: ${after[name]} of ${n}.`);
    }
  }
  report.tables = after;
  report.rewrittenValues = rewriteDatabase(newPaths.db, from, to);
  const rewrittenCounts = tableCounts(newPaths.db);
  for (const [name, n] of Object.entries(before)) {
    if (rewrittenCounts[name] !== n) {
      throw new MoveError(`Rewriting paths changed the rows of ${name}.`);
    }
  }
  deps.progress?.({ step: "files" });
  report.rewrittenFiles = rewriteFiles(to, from);

  const previousInfo = readHomeInfo(from);
  let pointed = false;
  try {
    deps.progress?.({ step: "worktrees" });
    report.worktrees = repairWorktrees(homeWorktrees(to), deps, { from, to });
    for (const w of report.worktrees.filter(
      (x) => !x.ok && !healthyBefore.has(relative(to, x.path)),
    )) {
      report.warnings.push(`worktree ${w.path} was already broken before the move: ${w.detail}`);
    }
    const broken = report.worktrees.filter((w) => !w.ok && healthyBefore.has(relative(to, w.path)));
    if (broken.length) {
      throw new MoveError(
        `Could not reconnect ${broken.length} worktree(s): ${broken.map((w) => `${w.path} (${w.detail})`).join("; ")}`,
      );
    }
    const previousUserHome = deps.userEnv ? deps.userEnv.get() : undefined;
    const info: HomeInfo = {
      movedFrom: [...(previousInfo?.movedFrom ?? []), from],
      movedAt: deps.now().toISOString(),
      ...(previousUserHome !== undefined ? { previousUserHome } : {}),
    };
    deps.progress?.({ step: "pointing" });
    writeJson(join(to, HOME_FILE), info);
    const pointer: MovedPointer = { to, at: deps.now().toISOString() };
    writeJson(join(from, MOVED_FILE), pointer);
    pointed = true;
    // From here the new home is the home: its copies are complete.
    finishCopy(to);
    if (options.backup) finishCopy(resolve(options.backup));
    if (deps.userEnv) {
      deps.userEnv.set(to);
      report.userEnv = { previous: previousUserHome ?? null, set: to };
    }
  } catch (err) {
    undoMove({ from, to }, deps, { pointed, userEnv: report.userEnv });
    // Kept for a look, and marked again as unfinished so a later move may reuse the folders.
    if (pointed) {
      for (const folder of [to, ...(options.backup ? [resolve(options.backup)] : [])]) {
        markUnfinished(folder, from);
      }
    }
    throw err;
  }
  return report;
}

/**
 * Undoes what a move did to the old home: its pointer, the user's PRESTON_HOME and its
 * worktrees' links. The old home is then used as it was at the move; the new folder is kept.
 */
export function undoMove(
  move: { from: string; to: string },
  deps: MoveDeps,
  done: { pointed: boolean; userEnv?: { previous: string | null } | undefined } = { pointed: true },
): { worktrees: { path: string; ok: boolean; detail?: string }[] } {
  if (done.pointed) rmSync(join(move.from, MOVED_FILE), { force: true });
  if (deps.userEnv && done.userEnv) deps.userEnv.set(done.userEnv.previous);
  const worktrees = repairWorktrees(homeWorktrees(move.from), deps, {
    from: move.to,
    to: move.from,
  });
  for (const w of worktrees.filter((x) => !x.ok)) deps.log("worktree not reconnected", { ...w });
  return { worktrees };
}
