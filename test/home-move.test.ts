import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { parseArgs } from "../src/cli-args.js";
import {
  applyHomeProcessEnv,
  homePaths,
  homeProcessEnv,
  MOVED_FILE,
  resolveHome,
  SET_MARKER,
} from "../src/home.js";
import { describeProgress, runHomeCommand } from "../src/homemove/cli.js";
import {
  checkMove,
  compareAndFix,
  copyHome,
  copyTree,
  HOME_FILE,
  INCOMPLETE_FILE,
  type MoveDeps,
  MoveError,
  type MoveProgress,
  pathRewriter,
  performMove,
  readHomeInfo,
  undoMove,
} from "../src/homemove/move.js";
import {
  HomeMover,
  MOVE_ALIVE_STALE_MS,
  MOVE_SETTLE_MS,
  type MoveRequest,
  markMoveAlive,
  moveAliveFile,
  moveInProgress,
  moveProgressFile,
  readMoveRequest,
  writeMoveRequest,
} from "../src/homemove/mover.js";
import { moveHomeNow, moveInChild } from "../src/homemove/process.js";
import { homeStatus } from "../src/homemove/status.js";
import { fileForScope } from "../src/memory/files.js";
import { type ServiceHost, serviceSpec } from "../src/service/index.js";
import { openDatabase } from "../src/store/db.js";
import { writeFileAtomic } from "../src/util/atomic-write.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "preston-move-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/**
 * A folder name directly under the drive root of the temp folder (Windows), removed after the
 * test; undefined where a folder cannot be made there. `D:\preston-data` is such a folder.
 */
function underDriveRoot(name: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const root = parse(tmpdir()).root;
  const dir = join(root, `preston-test-${name}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(dir);
    rmSync(dir, { recursive: true });
  } catch {
    return undefined;
  }
  dirs.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

const realExec: MoveDeps["exec"] = (command, args, cwd) => {
  try {
    const stdout = execFileSync(command, args, { cwd, encoding: "utf8", windowsHide: true });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
};

function deps(overrides: Partial<MoveDeps> = {}): MoveDeps {
  return {
    exec: realExec,
    now: () => new Date("2026-11-23T10:00:00Z"),
    log: () => {},
    ...overrides,
  };
}

/** A home with a database that names its own folders, a memory file and a linked worktree. */
function makeHome(base: string) {
  const root = join(base, "old-home");
  const paths = homePaths(root);
  mkdirSync(paths.scratch, { recursive: true });
  mkdirSync(join(root, "attachments", "2026-11"), { recursive: true });
  writeFileSync(join(root, "attachments", "2026-11", "a.png"), Buffer.from([1, 2, 3]));
  writeFileSync(paths.config, JSON.stringify({ language: "en", note: `${paths.scratch}` }));
  writeFileSync(paths.ipcToken, "token");
  writeFileSync(paths.lock, "123");
  const db = openDatabase(paths.db);
  db.prepare("INSERT INTO projects (id, path, name, created_at) VALUES (?, ?, ?, ?)").run(
    "p-1",
    paths.scratch,
    "scratch",
    "2026-11-23",
  );
  db.prepare("INSERT INTO projects (id, path, name, created_at) VALUES (?, ?, ?, ?)").run(
    "p-2",
    `${root}-demo${process.platform === "win32" ? "\\" : "/"}x`,
    "lookalike",
    "2026-11-23",
  );
  db.close();
  // A memory file for the scratch Project, named after its path.
  const scope = `project:${paths.scratch}`;
  const memoryFile = fileForScope(join(root, "memory"), scope);
  mkdirSync(join(root, "memory", "projects"), { recursive: true });
  writeFileSync(
    memoryFile,
    `# What Preston knows about this project\n\n<!-- project: ${paths.scratch} -->\n\n- A fact.\n`,
  );
  // A repository outside the home with a Goal worktree inside it.
  const repo = join(base, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(
    repo,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  const worktree = join(root, "worktrees", "repo-1", "g-1");
  git(repo, "worktree", "add", "-q", "-b", "g-1", worktree);
  return { root, paths, repo, worktree, scope };
}

describe("home CLI argument parsing", () => {
  it("parses home status, move, undo and errors", () => {
    expect(parseArgs(["home"])).toEqual({ kind: "home", action: "status" });
    expect(parseArgs(["home", "status"])).toEqual({ kind: "home", action: "status" });
    expect(parseArgs(["home", "undo"])).toEqual({ kind: "home", action: "undo" });
    expect(parseArgs(["home", "move", "/new/home"])).toEqual({
      kind: "home",
      action: "move",
      to: "/new/home",
    });
    expect(parseArgs(["home", "move", "/new/home", "--backup", "/bak"])).toEqual({
      kind: "home",
      action: "move",
      to: "/new/home",
      backup: "/bak",
    });
    expect(parseArgs(["home", "move", "/new/home", "--backup=/bak"])).toEqual({
      kind: "home",
      action: "move",
      to: "/new/home",
      backup: "/bak",
    });
    expect(parseArgs(["home", "-h"])).toEqual({ kind: "help" });
    expect(parseArgs(["home", "move"]).kind).toBe("error");
    expect(parseArgs(["home", "move", "/new", "--backup"]).kind).toBe("error");
    expect(parseArgs(["home", "move", "/new", "--backup="]).kind).toBe("error");
    expect(parseArgs(["home", "move", "/new", "extra"]).kind).toBe("error");
    expect(parseArgs(["home", "bogus"]).kind).toBe("error");
  });
});

describe("home resolution", () => {
  it("follows a moved home's pointer, and ignores one to a missing folder or a loop", () => {
    const base = tempDir();
    const a = join(base, "a");
    const b = join(base, "b");
    mkdirSync(a);
    mkdirSync(b);
    expect(resolveHome({ PRESTON_HOME: a })).toBe(a);
    writeFileSync(join(a, MOVED_FILE), JSON.stringify({ to: b }));
    expect(resolveHome({ PRESTON_HOME: a })).toBe(b);
    writeFileSync(join(b, MOVED_FILE), JSON.stringify({ to: a }));
    expect(resolveHome({ PRESTON_HOME: a })).toBe(b);
    rmSync(join(b, MOVED_FILE));
    writeFileSync(join(a, MOVED_FILE), JSON.stringify({ to: join(base, "gone") }));
    expect(resolveHome({ PRESTON_HOME: a })).toBe(a);
    writeFileSync(join(a, MOVED_FILE), "not json");
    expect(resolveHome({ PRESTON_HOME: a })).toBe(a);
  });

  it("keeps the default login service names for a moved default home", () => {
    const base = tempDir();
    const userHome = join(base, "user");
    const standard = join(userHome, ".preston");
    const moved = join(base, "moved-home");
    mkdirSync(standard, { recursive: true });
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(standard, MOVED_FILE), JSON.stringify({ to: moved }));
    const host: ServiceHost = {
      platform: process.platform,
      env: {},
      userHome,
      uid: process.platform === "win32" ? undefined : 501,
      username: "ada",
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      fs: { read: () => undefined, write: () => {}, exists: () => false, remove: () => {} },
      sleep: async () => {},
    };
    const spec = serviceSpec({ home: moved, nodePath: "/bin/node", cliPath: "/bin/cli.js" }, host);
    expect(spec.defaultHome).toBe(true);
    expect(spec.ids.task).toBe("Preston");
    expect(spec.ids.unit).toBe("preston.service");
    expect(spec.ids.label).toBe("ai.polyweave.preston");
  });

  it("gives every child process temp and cache folders under the home", () => {
    const paths = homePaths("D:\\preston-data");
    const env = homeProcessEnv(
      paths,
      {
        TEMP: "C:\\Users\\u\\AppData\\Local\\Temp",
        npm_config_cache: "C:\\Users\\u\\npm-cache",
        PIP_CACHE_DIR: "E:\\pip",
        SystemDrive: "C:",
      },
      "win32",
    );
    expect(env.TEMP).toBe(paths.tmp);
    expect(env.TMP).toBe(paths.tmp);
    expect(env.TMPDIR).toBe(paths.tmp);
    // On the system drive: replaced. Elsewhere: the user's own choice is kept.
    expect(env.npm_config_cache).toBe(join(paths.cache, "npm"));
    expect(env.PIP_CACHE_DIR).toBeUndefined();
    for (const name of ["GOCACHE", "GOMODCACHE", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME"]) {
      expect(env[name]?.startsWith(paths.cache)).toBe(true);
    }
    // Outside Windows a variable the user set is always theirs.
    expect(homeProcessEnv(paths, { GOCACHE: "/home/u/go" }, "linux").GOCACHE).toBeUndefined();
  });

  it("replaces values an earlier daemon set, and Windows' differently cased names", () => {
    const paths = homePaths(join(tempDir(), "home"));
    const env: NodeJS.ProcessEnv = {
      Temp: "C:\\Temp",
      GOCACHE: "E:\\old-home\\cache\\go-build",
      [SET_MARKER]: "GOCACHE",
    };
    applyHomeProcessEnv(paths, env, "win32");
    expect(env.Temp).toBeUndefined();
    expect(env.TEMP).toBe(paths.tmp);
    expect(env.GOCACHE).toBe(join(paths.cache, "go-build"));
    expect(env[SET_MARKER]?.split(",")).toContain("TEMP");
    expect(existsSync(paths.tmp) && existsSync(paths.cache)).toBe(true);
  });
});

describe("pathRewriter", () => {
  it("rewrites raw, forward-slash and JSON-escaped forms, only where the path ends", () => {
    const r = pathRewriter("C:\\Users\\A\\.preston", "D:\\preston-data", "win32");
    expect(r.apply("at C:\\Users\\A\\.preston\\scratch and c:/users/a/.preston/x")).toBe(
      "at D:\\preston-data\\scratch and D:/preston-data/x",
    );
    expect(r.apply('{"p":"C:\\\\Users\\\\A\\\\.preston\\\\db"}')).toBe(
      '{"p":"D:\\\\preston-data\\\\db"}',
    );
    expect(r.apply("C:\\Users\\A\\.preston-demo\\x")).toBe("C:\\Users\\A\\.preston-demo\\x");
    expect(r.apply("C:\\Users\\A\\.preston")).toBe("D:\\preston-data");
  });
});

describe("performMove", () => {
  it("backs up, copies, checks and rewrites the home, and points the old one at it", () => {
    const base = tempDir();
    const { root, paths, repo, worktree, scope } = makeHome(base);
    const to = join(base, "new-home");
    const backup = join(base, "backup");
    const report = performMove({ from: paths, to, backup }, deps());

    // Everything copied (but the lock), and a backup of the same.
    expect(report.copied.files).toBeGreaterThan(5);
    expect(report.backedUp).toEqual(report.copied);
    expect(existsSync(join(to, "daemon.lock"))).toBe(false);
    expect(readFileSync(join(to, "attachments", "2026-11", "a.png"))).toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(report.integrity).toBe("ok");
    expect(report.tables.projects).toBe(2);

    // Paths in the database and config now name the new home; a lookalike folder is untouched.
    const db = new DatabaseSync(join(to, "preston.db"), { readOnly: true });
    const rows = db.prepare("SELECT id, path FROM projects ORDER BY id").all() as {
      path: string;
    }[];
    db.close();
    expect(rows[0]?.path).toBe(join(to, "scratch"));
    expect(rows[1]?.path).toContain("old-home-demo");
    expect(JSON.parse(readFileSync(join(to, "config.json"), "utf8")).note).toBe(
      join(to, "scratch"),
    );
    // The Project's memory file has the name of its new path.
    const newScope = `project:${join(to, "scratch")}`;
    expect(existsSync(fileForScope(join(to, "memory"), newScope))).toBe(true);
    expect(existsSync(fileForScope(join(to, "memory"), scope))).toBe(false);

    // The worktree's repository knows its new folder; the old copy is still there.
    const newWorktree = join(to, "worktrees", "repo-1", "g-1");
    expect(report.worktrees).toEqual([{ path: newWorktree, ok: true }]);
    expect(git(newWorktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("g-1");
    expect(git(repo, "worktree", "list")).toContain(newWorktree.replace(/\\/g, "/"));
    expect(existsSync(worktree)).toBe(true);

    // The old home points at the new one; nothing was deleted.
    expect(resolveHome({ PRESTON_HOME: root })).toBe(to);
    expect(readHomeInfo(to)?.movedFrom).toEqual([root]);
    expect(existsSync(paths.db)).toBe(true);
  });

  it("refuses a target that has files, or is inside the home", () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const busy = join(base, "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "x"), "x");
    expect(() => checkMove({ from: paths, to: busy })).toThrow(MoveError);
    expect(() => checkMove({ from: paths, to: join(root, "inner") })).toThrow(MoveError);
    expect(() => checkMove({ from: paths, to: root })).toThrow(MoveError);
    expect(() => checkMove({ from: paths, to: join(base, "ok"), backup: busy })).toThrow(MoveError);
  });

  it("undoes everything done to the old home when a worktree cannot be reconnected", () => {
    const base = tempDir();
    const { root, paths, repo, worktree } = makeHome(base);
    const to = join(base, "new-home");
    const set = vi.fn();
    const failing = deps({
      exec: (command, args, cwd) =>
        cwd?.startsWith(to) && args[0] === "worktree"
          ? { code: 1, stdout: "", stderr: "repair failed" }
          : realExec(command, args, cwd),
      userEnv: { get: () => null, set },
    });
    expect(() => performMove({ from: paths, to }, failing)).toThrow(/reconnect 1 worktree/);
    expect(existsSync(join(root, MOVED_FILE))).toBe(false);
    expect(resolveHome({ PRESTON_HOME: root })).toBe(root);
    expect(set).not.toHaveBeenCalledWith(to);
    expect(git(repo, "worktree", "list")).toContain(worktree.replace(/\\/g, "/"));
    expect(existsSync(join(to, HOME_FILE))).toBe(false);
  });

  it("does not let a worktree that was already broken stop the move", () => {
    const base = tempDir();
    const { paths, repo } = makeHome(base);
    // Its repository forgot it (pruned): the folder is left with a dangling .git file.
    rmSync(join(repo, ".git", "worktrees"), { recursive: true, force: true });
    const to = join(base, "new-home");
    const report = performMove({ from: paths, to }, deps());
    expect(report.worktrees[0]?.ok).toBe(false);
    expect(report.warnings[0]).toMatch(/already broken/);
    expect(existsSync(join(paths.root, MOVED_FILE))).toBe(true);
  });

  it("sets the user's PRESTON_HOME, and undoMove puts it and the old worktrees back", () => {
    const base = tempDir();
    const { root, paths, repo, worktree } = makeHome(base);
    const to = join(base, "new-home");
    let value: string | null = null;
    const env = { get: () => value, set: (v: string | null) => (value = v) };
    const report = performMove({ from: paths, to }, deps({ userEnv: env }));
    expect(value).toBe(to);
    expect(readHomeInfo(to)?.previousUserHome).toBeNull();
    undoMove({ from: root, to }, deps({ userEnv: env }), {
      pointed: true,
      userEnv: report.userEnv,
    });
    expect(value).toBeNull();
    expect(resolveHome({ PRESTON_HOME: root })).toBe(root);
    expect(git(repo, "worktree", "list")).toContain(worktree.replace(/\\/g, "/"));
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("g-1");
  });

  it("uses a backup folder an earlier try left empty, and says how far it is", () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    const backup = join(base, "backup");
    // An earlier attempt created the backup folder and stopped before copying into it.
    mkdirSync(backup);
    const seen: MoveProgress[] = [];
    const report = performMove(
      { from: paths, to, backup },
      deps({ progress: (p) => seen.push({ ...p }) }),
    );
    expect(report.backedUp).toEqual(report.copied);
    expect(seen.map((p) => p.step).filter((s, i, all) => all[i - 1] !== s)).toEqual([
      "checking",
      "backup",
      "copy",
      "database",
      "files",
      "worktrees",
      "pointing",
    ]);
    const lastCopy = seen.filter((p) => p.step === "copy").at(-1);
    expect(lastCopy).toMatchObject({
      files: report.copied.files,
      totalFiles: report.copied.files,
      bytes: lastCopy?.totalBytes,
    });
    expect(
      describeProgress({ step: "backup", files: 5, bytes: 50, totalFiles: 20, totalBytes: 200 }),
    ).toBe("backup 5/20 files (25%)");
    // A finished move leaves no "unfinished" marker in either folder.
    expect(existsSync(join(to, INCOMPLETE_FILE))).toBe(false);
    expect(existsSync(join(backup, INCOMPLETE_FILE))).toBe(false);
  });

  it("clears and fills again what an interrupted move of this home left, and nothing else", () => {
    const base = tempDir();
    const { root, paths } = makeHome(base);
    const to = join(base, "new-home");
    const backup = join(base, "backup");
    // Cut off while copying: half a copy in each folder, both still marked unfinished.
    for (const folder of [to, backup]) {
      mkdirSync(join(folder, "scratch"), { recursive: true });
      writeFileSync(join(folder, "config.json"), "half");
      writeFileSync(join(folder, "scratch", "stale.txt"), "from the first try");
      writeFileSync(join(folder, INCOMPLETE_FILE), JSON.stringify({ from: root }));
    }
    expect(() => checkMove({ from: paths, to, backup })).not.toThrow();
    const report = performMove({ from: paths, to, backup }, deps());
    expect(report.backedUp).toEqual(report.copied);
    expect(existsSync(join(to, "scratch", "stale.txt"))).toBe(false);
    expect(existsSync(join(backup, "scratch", "stale.txt"))).toBe(false);
    expect(JSON.parse(readFileSync(join(backup, "config.json"), "utf8")).language).toBe("en");
    expect(readdirSync(to)).not.toContain(INCOMPLETE_FILE);

    // Another home's unfinished copy, or a folder with files and no marker, is never cleared.
    const other = makeHome(tempDir());
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, INCOMPLETE_FILE), JSON.stringify({ from: root }));
    expect(() => checkMove({ from: other.paths, to: foreign })).toThrow(/already has files/);
    expect(existsSync(join(foreign, INCOMPLETE_FILE))).toBe(true);
  });

  it("marks the new folder unfinished again when the move is undone after pointing", () => {
    const base = tempDir();
    const { root, paths } = makeHome(base);
    const to = join(base, "new-home");
    const failing = deps({
      userEnv: {
        get: () => null,
        set: (value) => {
          if (value) throw new Error("registry refused");
        },
      },
    });
    expect(() => performMove({ from: paths, to }, failing)).toThrow(/registry refused/);
    expect(existsSync(join(root, MOVED_FILE))).toBe(false);
    expect(existsSync(join(to, INCOMPLETE_FILE))).toBe(true);
    // So asking again works: the folder is the same move's own leftover.
    const report = performMove({ from: paths, to }, deps());
    expect(report.to).toBe(to);
  });
});

describe("copying the home", () => {
  it("copies files with their times, read-only files and links, and never over a file", () => {
    const base = tempDir();
    const from = join(base, "from");
    mkdirSync(join(from, "deep", "er"), { recursive: true });
    writeFileSync(join(from, "deep", "er", "a.txt"), "aaa");
    const when = new Date("2026-01-02T03:04:05Z");
    utimesSync(join(from, "deep", "er", "a.txt"), when, when);
    writeFileSync(join(from, "locked.bin"), Buffer.from([9, 9]));
    chmodSync(join(from, "locked.bin"), 0o444);
    let linked = true;
    try {
      symlinkSync(join(from, "deep"), join(from, "link"), "junction");
    } catch {
      linked = false;
    }
    const to = join(base, "to");
    mkdirSync(to);
    const sizes: number[] = [];
    copyTree(from, to, { copied: (bytes) => sizes.push(bytes) });
    expect(readFileSync(join(to, "deep", "er", "a.txt"), "utf8")).toBe("aaa");
    expect(statSync(join(to, "deep", "er", "a.txt")).mtime.toISOString()).toBe(when.toISOString());
    expect(readFileSync(join(to, "locked.bin"))).toEqual(Buffer.from([9, 9]));
    expect(statSync(join(to, "locked.bin")).mode & 0o200).toBe(0);
    expect(sizes.sort()).toEqual([2, 3]);
    if (linked) expect(readFileSync(join(to, "link", "er", "a.txt"), "utf8")).toBe("aaa");
    expect(() => copyTree(from, to)).toThrow(/EEXIST/);
    // So the temp folder can be removed.
    chmodSync(join(from, "locked.bin"), 0o644);
    chmodSync(join(to, "locked.bin"), 0o644);
  });

  it("leaves out the lock, temp files and caches, and counts what it copied", () => {
    const base = tempDir();
    const { root } = makeHome(base);
    mkdirSync(join(root, "tmp", "x"), { recursive: true });
    writeFileSync(join(root, "tmp", "x", "t.txt"), "temp");
    mkdirSync(join(root, "cache"), { recursive: true });
    writeFileSync(join(root, "cache", "c.bin"), "cache");
    const to = join(base, "copy");
    const stats = copyHome(root, to);
    expect(readdirSync(to)).not.toContain("tmp");
    expect(readdirSync(to)).not.toContain("cache");
    expect(readdirSync(to)).not.toContain("daemon.lock");
    // Still marked unfinished: the move removes the marker once the home is in use.
    expect(readdirSync(to)).toContain(INCOMPLETE_FILE);
    expect(stats.files).toBeGreaterThan(4);
  });

  it("copies again what changed in the home after it was copied, instead of failing the move", () => {
    const base = tempDir();
    const { root, paths } = makeHome(base);
    mkdirSync(paths.logs, { recursive: true });
    const log = join(paths.logs, "preston.log");
    writeFileSync(log, "line 1\n");
    writeFileSync(join(root, "scratch", "going.tmp"), "about to be deleted");
    const to = join(base, "copy");
    let late = 0;
    const stats = copyHome(root, to, () => {
      // Preston is stopped, but a last line still reaches its log, and a leftover file goes.
      if (late++ === 0) {
        writeFileSync(log, "line 1\nline 2, written while the home was copied\n");
        rmSync(join(root, "scratch", "going.tmp"));
      }
    });
    expect(readFileSync(join(to, "logs", "preston.log"), "utf8")).toMatch(/line 2/);
    expect(existsSync(join(to, "scratch", "going.tmp"))).toBe(false);
    expect(stats.bytes).toBe(
      readdirSync(to, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && e.name !== INCOMPLETE_FILE)
        .reduce((sum, e) => sum + statSync(join(e.parentPath, e.name)).size, 0),
    );

    // The same look at a finished copy fixes nothing; then it finds and repairs each difference.
    const skip = () => false;
    rmSync(join(to, INCOMPLETE_FILE));
    rmSync(join(root, "daemon.lock"));
    expect(compareAndFix(root, to, skip).fixed).toBe(0);
    writeFileSync(join(to, "config.json"), "{}");
    rmSync(join(to, "attachments", "2026-11", "a.png"));
    writeFileSync(join(to, "scratch", "extra.txt"), "not in the home");
    rmSync(join(to, "memory"), { recursive: true });
    writeFileSync(join(to, "memory"), "a file where a folder belongs");
    const second = compareAndFix(root, to, skip);
    expect(second.fixed).toBeGreaterThanOrEqual(4);
    expect(compareAndFix(root, to, skip)).toEqual({ fixed: 0, stats: second.stats });
    expect(JSON.parse(readFileSync(join(to, "config.json"), "utf8")).language).toBe("en");
    expect(existsSync(join(to, "scratch", "extra.txt"))).toBe(false);
    expect(statSync(join(to, "memory")).isDirectory()).toBe(true);
  });

  it("writes a state file again when a reader has it open, as Windows refuses the rename", () => {
    const base = tempDir();
    const file = join(base, "state.json");
    writeFileSync(file, "old");
    // Refused a few times (a client reading it), then let through.
    let refusals = 3;
    const renames: string[] = [];
    writeFileAtomic(file, "new", {
      rename: (from, to) => {
        renames.push(String(from));
        if (refusals-- > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        writeFileSync(String(to), readFileSync(String(from)));
        rmSync(String(from));
      },
    });
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(renames).toHaveLength(4);
    // Refused for good: written in place rather than lost.
    writeFileAtomic(file, "newer", {
      rename: () => {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      },
    });
    expect(readFileSync(file, "utf8")).toBe("newer");
    expect(existsSync(`${file}.tmp`)).toBe(false);
    // Any other error is an error.
    expect(() =>
      writeFileAtomic(file, "x", {
        rename: () => {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        },
      }),
    ).toThrow(/ENOSPC/);
    expect(readFileSync(file, "utf8")).toBe("newer");
  });

  it.skipIf(process.platform !== "win32")(
    "moves into folders directly under a drive root, the backup one already there and empty",
    { timeout: 60_000 },
    async () => {
      // fs.cpSync into a folder that exists directly under a drive root ends the Node process
      // (0xC0000409, nothing to catch), so this runs the move as Preston does, in its own
      // process: a crash there is a failed move here, not a dead test run.
      const to = underDriveRoot("home");
      const backup = underDriveRoot("backup");
      if (!to || !backup) return;
      mkdirSync(backup);
      const base = tempDir();
      const { root, paths } = makeHome(base);
      const outcome = await moveInChild({ cliPath: inject("cliPath") })({ paths, to, backup });
      expect(outcome).toMatchObject({ ok: true });
      if (!outcome.ok) return;
      expect(outcome.report.copied.files).toBeGreaterThan(5);
      expect(outcome.report.backedUp?.files).toBe(outcome.report.copied.files);
      expect(resolveHome({ PRESTON_HOME: root })).toBe(to);
      expect(existsSync(join(backup, "preston.db"))).toBe(true);
      expect(existsSync(join(to, INCOMPLETE_FILE))).toBe(false);
      // The worktree's repository now names the copy: point it back before the copy is removed.
      undoMove({ from: root, to }, deps());
    },
  );
});

describe("HomeMover", () => {
  const clock = () => {
    let now = Date.parse("2026-11-23T10:00:00Z");
    return {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        const t = setTimeout(() => {
          now += ms;
          fn();
        }, 0);
        return { cancel: () => clearTimeout(t) };
      },
    };
  };
  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    child: () => log,
  };

  it("waits for a quiet moment, then hands the move to the daemon", async () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    let quiet = false;
    let polls = 0;
    const move = vi.fn();
    const mover = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => {
        polls++;
        if (polls > 2) quiet = true;
        return quiet;
      },
      move,
    });
    const asked = mover.request(join(base, "new-home"), join(base, "backup"));
    expect(asked.state).toBe("waiting");
    expect(readMoveRequest(paths)?.state).toBe("waiting");
    await mover.settled();
    expect(move).toHaveBeenCalledOnce();
    expect(readMoveRequest(paths)?.state).toBe("moving");
    expect(polls).toBe(3);
  });

  it("refuses at once when the target cannot be used, and without the daemon's move", () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const mover = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
      move: () => {},
    });
    expect(() => mover.request(join(root, "inside"))).toThrow(MoveError);
    expect(() => mover.request("relative/path")).toThrow(MoveError);
    const noMove = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
    });
    expect(() => noMove.request(join(base, "x"))).toThrow(/background service/);
  });

  it("at start: re-arms a waiting request, and finishes the move that started it", async () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    writeMoveRequest(paths, { state: "waiting", to, requestedAt: "2026-11-23T09:00:00Z" });
    const move = vi.fn();
    const mover = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
      move,
    });
    mover.onStart();
    await mover.settled();
    expect(move).toHaveBeenCalledOnce();

    // The daemon the move started, in the new home, finishes it.
    const target = homePaths(to);
    writeMoveRequest(target, { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" });
    new HomeMover({
      paths: target,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
    }).onStart();
    expect(readMoveRequest(target)?.state).toBe("done");
  });

  it("tries a move that was cut off once more, then records it as failed", async () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    const backup = join(base, "backup");
    // Request left `moving` with its process gone and the backup folder created empty.
    mkdirSync(backup);
    mkdirSync(join(paths.root, "upgrade"), { recursive: true });
    writeFileSync(
      join(paths.root, "upgrade", "move-home.json"),
      JSON.stringify({
        state: "moving",
        to,
        backup,
        requestedAt: "2026-11-23T06:53:48.000Z",
        movingAt: "2026-11-23T07:13:52.388Z",
      }),
    );
    const moves: MoveRequest[] = [];
    const recovered: MoveRequest[] = [];
    const first = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
      move: (request) => moves.push(request),
      recover: (request) => recovered.push(request),
    });
    first.onStart();
    // At once: waiting again, the first start counted; nothing is failed.
    expect(readMoveRequest(paths)).toMatchObject({ state: "waiting", attempts: 1, to, backup });
    expect(readMoveRequest(paths)?.interruptedAt).toBeDefined();
    expect(readMoveRequest(paths)?.movingAt).toBeUndefined();
    await first.settled();
    expect(recovered).toHaveLength(1);
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ state: "moving", attempts: 2, pid: process.pid, to, backup });
    expect(readMoveRequest(paths)).toMatchObject({ state: "moving", attempts: 2 });
    // And the move it hands over works with the empty backup folder still there.
    const report = performMove({ from: paths, to, backup }, deps());
    expect(report.backedUp).toEqual(report.copied);
    undoMove({ from: paths.root, to }, deps());

    // Cut off a second time: failed, with the reason, and never started again.
    const again = vi.fn();
    const second = new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
      move: again,
      recover: (request) => recovered.push(request),
    });
    second.onStart();
    await second.settled();
    expect(again).not.toHaveBeenCalled();
    expect(recovered).toHaveLength(2);
    expect(readMoveRequest(paths)).toMatchObject({ state: "failed", attempts: 2 });
    expect(readMoveRequest(paths)?.error).toMatch(/cut off 2 times; nothing was changed/);
    expect(readMoveRequest(paths)?.pid).toBeUndefined();
    // A later start leaves a failed move alone.
    new HomeMover({
      paths,
      clock: clock() as never,
      log: log as never,
      canMove: () => true,
      move: again,
    }).onStart();
    expect(again).not.toHaveBeenCalled();
  });

  it("does not start a move while whoever started the daemon may still be checking it", async () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    writeMoveRequest(paths, { state: "waiting", to, requestedAt: "2026-11-23T09:00:00Z" });
    const c = clock();
    const born = c.now();
    let asked = 0;
    let movedAfter = -1;
    const mover = new HomeMover({
      paths,
      clock: c as never,
      log: log as never,
      canMove: () => {
        asked++;
        return true;
      },
      move: () => {
        movedAfter = c.now() - born;
      },
    });
    mover.onStart();
    await mover.settled();
    expect(movedAfter).toBeGreaterThanOrEqual(MOVE_SETTLE_MS);
    expect(MOVE_SETTLE_MS).toBeGreaterThan(45_000);
    expect(asked).toBe(1);

    // With settleMs shortened, the move proceeds promptly.
    writeMoveRequest(paths, { state: "waiting", to, requestedAt: "2026-11-23T09:00:00Z" });
    const c2 = clock();
    const born2 = c2.now();
    let movedAfter2 = -1;
    const quick = new HomeMover({
      paths,
      clock: c2 as never,
      log: log as never,
      canMove: () => true,
      move: () => {
        movedAfter2 = c2.now() - born2;
      },
      settleMs: 0,
    });
    quick.onStart();
    await quick.settled();
    expect(movedAfter2).toBeLessThan(1_000);
  });

  it("knows a move is under way only while its process lives and says so", () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    const request: MoveRequest = { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" };
    // A legacy request with no pid is not considered live.
    writeMoveRequest(paths, request);
    expect(moveInProgress(paths)).toBe(false);
    // A live process that says it is moving.
    writeMoveRequest(paths, { ...request, pid: process.pid });
    expect(moveInProgress(paths)).toBe(false);
    markMoveAlive(paths);
    expect(moveInProgress(paths)).toBe(true);
    writeFileSync(
      moveProgressFile(paths),
      JSON.stringify({ step: "copy", files: 3, totalFiles: 6, bytes: 1, totalBytes: 4, at: "t" }),
    );
    expect(homeStatus(paths)).toMatchObject({ moving: true, progress: { step: "copy", files: 3 } });
    // It stopped saying so (hung, or its pid now belongs to another program).
    expect(moveInProgress(paths, Date.now() + MOVE_ALIVE_STALE_MS + 1_000)).toBe(false);
    // Its process is gone.
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = gone.pid as number;
    return new Promise<void>((done) => {
      gone.once("exit", () => {
        writeMoveRequest(paths, { ...request, pid });
        markMoveAlive(paths);
        expect(moveInProgress(paths)).toBe(false);
        expect(homeStatus(paths)).toMatchObject({ moving: false, progress: null });
        // Not moving: any other state.
        writeMoveRequest(paths, { ...request, state: "waiting", pid: process.pid });
        expect(moveInProgress(paths)).toBe(false);
        expect(existsSync(moveAliveFile(paths))).toBe(true);
        done();
      });
    });
  });
});

describe("moveHomeNow", () => {
  it("moves, starts Preston in the new home and records it done", async () => {
    const base = tempDir();
    const { paths } = makeHome(base);
    const to = join(base, "new-home");
    const started: string[] = [];
    const order: string[] = [];
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => void order.push("close"),
      releaseLock: () => order.push("release"),
      log: () => {},
      deps: deps(),
      spawn: (p) => {
        started.push(p.root);
        order.push("spawn");
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(result).toBe("moved");
    expect(order).toEqual(["close", "release", "spawn"]);
    expect(started).toEqual([to]);
    expect(readMoveRequest(paths)?.state).toBe("done");
    expect(readMoveRequest(homePaths(to))?.report?.integrity).toBe("ok");
  });

  it("goes back to the old home when Preston does not start in the new one", async () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const to = join(base, "new-home");
    const started: string[] = [];
    const stop = vi.fn();
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => {},
      releaseLock: () => {},
      log: () => {},
      deps: deps(),
      spawn: (p) => {
        started.push(p.root);
        return { stop };
      },
      healthy: async () => false,
    });
    expect(result).toBe("failed");
    expect(stop).toHaveBeenCalledOnce();
    expect(started).toEqual([to, root]);
    expect(resolveHome({ PRESTON_HOME: root })).toBe(root);
    expect(readMoveRequest(paths)?.state).toBe("failed");
  });

  it("starts Preston again in the old home when the move itself fails", async () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const to = join(base, "busy");
    mkdirSync(to);
    writeFileSync(join(to, "x"), "x");
    const started: string[] = [];
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => {},
      releaseLock: () => {},
      log: () => {},
      deps: deps(),
      spawn: (p) => {
        started.push(p.root);
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(result).toBe("failed");
    expect(started).toEqual([root]);
    expect(readMoveRequest(paths)?.error).toMatch(/already has files/);
  });

  it("starts Preston again whatever goes wrong around the move, and a folder kept after an undone move can be used again", async () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const to = join(base, "new-home");
    const started: string[] = [];
    let released = 0;
    // Something outside the move itself throws (here: stopping the daemon).
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => {
        throw new Error("the daemon would not stop");
      },
      releaseLock: () => void released++,
      log: () => {},
      deps: deps(),
      spawn: (p) => {
        started.push(p.root);
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(result).toBe("failed");
    expect(started).toEqual([root]);
    expect(released).toBe(1);
    expect(readMoveRequest(paths)).toMatchObject({ state: "failed" });
    expect(readMoveRequest(paths)?.error).toMatch(/The move failed: the daemon would not stop/);
    expect(moveInProgress(paths)).toBe(false);

    // Moved, but Preston did not start there: undone, and the folder is the move's own leftover.
    const undone = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => {},
      releaseLock: () => {},
      log: () => {},
      deps: deps(),
      spawn: () => ({ stop: () => {} }),
      healthy: async () => false,
    });
    expect(undone).toBe("failed");
    expect(existsSync(join(to, INCOMPLETE_FILE))).toBe(true);
    expect(() => checkMove({ from: paths, to })).not.toThrow();
  });

  it("`preston home move` with Preston stopped moves at once, in a process of its own, and says how it went", {
    timeout: 60_000,
  }, async () => {
    expect(parseArgs(["home-move-worker", "job.json"])).toEqual({
      kind: "home-move-worker",
      job: "job.json",
    });
    expect(parseArgs(["home-move-worker"]).kind).toBe("error");
    const base = tempDir();
    const { paths, root } = makeHome(base);
    rmSync(paths.lock);
    const to = join(base, "new-home");
    const out: string[] = [];
    const err: string[] = [];
    const io = { print: (t: string) => out.push(t), printError: (t: string) => err.push(t) };

    // The move's process dies: exit 1, the reason recorded, the lock given back, nothing changed.
    const died = await runHomeCommand(
      { kind: "home", action: "move", to },
      {
        paths,
        cliPath: "unused",
        ...io,
        perform: moveInChild({
          cliPath: "unused",
          command: () => ({ command: process.execPath, args: ["-e", "process.exit(7)"] }),
        }),
      },
    );
    expect(died).toBe(1);
    expect(err.join("\n")).toMatch(/ended unexpectedly \(exit code 7\)/);
    expect(readMoveRequest(paths)).toMatchObject({ state: "failed", attempts: 1 });
    expect(existsSync(paths.lock)).toBe(false);
    expect(resolveHome({ PRESTON_HOME: root })).toBe(root);

    // Asked again: the real move, through the built executable.
    const moved = await runHomeCommand(
      { kind: "home", action: "move", to },
      { paths, cliPath: inject("cliPath"), ...io },
    );
    expect(err).toHaveLength(1);
    expect(moved).toBe(0);
    expect(out.join("\n")).toMatch(/Moved Preston's home to /);
    expect(readMoveRequest(paths)?.state).toBe("done");
    expect(readMoveRequest(homePaths(to))?.state).toBe("done");
    expect(resolveHome({ PRESTON_HOME: root })).toBe(to);
    expect(existsSync(paths.lock)).toBe(false);
    expect(moveInProgress(paths)).toBe(false);
  });

  /** A move whose own process does `script` (plain Node) instead of the real work. */
  const moveBy = (script: string, stallMs?: number) =>
    moveInChild({
      cliPath: "unused",
      ...(stallMs !== undefined ? { stallMs } : {}),
      command: (jobFile) => ({ command: process.execPath, args: ["-e", script, jobFile] }),
    });

  it("uses the old home again when the move's process dies mid-move", async () => {
    const base = tempDir();
    const { paths, root, repo, worktree } = makeHome(base);
    const to = join(base, "new-home");
    const started: string[] = [];
    const order: string[] = [];
    // Process dies mid-move after having already written moved.json (the worst moment).
    const dies = `
      const { mkdirSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const job = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      mkdirSync(job.to, { recursive: true });
      writeFileSync(join(job.to, "home.json"), JSON.stringify({ movedFrom: [job.from], previousUserHome: null }));
      writeFileSync(join(job.from, "moved.json"), JSON.stringify({ to: job.to }));
      process.exit(134);
    `;
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z", attempts: 1 },
      cliPath: "cli.js",
      close: async () => void order.push("close"),
      releaseLock: () => order.push("release"),
      log: () => {},
      deps: deps(),
      perform: moveBy(dies),
      spawn: (p) => {
        started.push(p.root);
        order.push("spawn");
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(result).toBe("failed");
    // Preston starts again where it was, with the lock released first.
    expect(order).toEqual(["close", "release", "spawn"]);
    expect(started).toEqual([root]);
    const request = readMoveRequest(paths);
    expect(request).toMatchObject({ state: "failed", attempts: 1 });
    expect(request?.error).toMatch(/ended unexpectedly \(exit code 134\)/);
    expect(request?.pid).toBeUndefined();
    // What it had done to the old home is undone: it is the home again, worktree and all.
    expect(resolveHome({ PRESTON_HOME: root })).toBe(root);
    expect(git(repo, "worktree", "list")).toContain(worktree.replace(/\\/g, "/"));
    expect(moveInProgress(paths)).toBe(false);
    expect(existsSync(paths.db)).toBe(true);
  });

  it("stops a move that makes no progress, and says while it runs that it is moving", async () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const to = join(base, "new-home");
    const started: string[] = [];
    let during: boolean | undefined;
    const hangs = `
      const job = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      require("node:fs").writeFileSync(job.progressFile, JSON.stringify({ step: "backup", at: "t" }));
      setInterval(() => {}, 1000);
    `;
    const perform = moveBy(hangs, 1_500);
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, requestedAt: "2026-11-23T09:00:00Z" },
      cliPath: "cli.js",
      close: async () => {},
      releaseLock: () => {},
      log: () => {},
      deps: deps(),
      perform: async (job) => {
        const outcome = perform(job);
        await new Promise((r) => setTimeout(r, 700));
        // What a starting daemon asks while the copy runs.
        during = moveInProgress(paths);
        return outcome;
      },
      spawn: (p) => {
        started.push(p.root);
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(during).toBe(true);
    expect(result).toBe("failed");
    expect(started).toEqual([root]);
    expect(readMoveRequest(paths)?.error).toMatch(/made no progress for 2 s and was stopped/);
    expect(moveInProgress(paths)).toBe(false);
    expect(existsSync(moveProgressFile(paths))).toBe(false);
  });

  it("does the whole move in a process of its own and reports what it copied", {
    timeout: 60_000,
  }, async () => {
    const base = tempDir();
    const { paths, root } = makeHome(base);
    const to = join(base, "new-home");
    const backup = join(base, "backup");
    const started: string[] = [];
    const result = await moveHomeNow({
      paths,
      request: { state: "moving", to, backup, requestedAt: "2026-11-23T09:00:00Z", attempts: 2 },
      cliPath: inject("cliPath"),
      close: async () => {},
      releaseLock: () => {},
      log: () => {},
      spawn: (p) => {
        started.push(p.root);
        return { stop: () => {} };
      },
      healthy: async () => true,
    });
    expect(result).toBe("moved");
    expect(started).toEqual([to]);
    const done = readMoveRequest(paths);
    expect(done).toMatchObject({ state: "done", attempts: 2 });
    expect(done?.pid).toBeUndefined();
    expect(done?.report?.integrity).toBe("ok");
    expect(done?.report?.backedUp?.files).toBe(done?.report?.copied.files);
    expect(resolveHome({ PRESTON_HOME: root })).toBe(to);
    // The worker wrote the move's two lines in the home's log, before each copy.
    const log = readFileSync(join(root, "logs", "preston.log"), "utf8");
    expect(log).toMatch(/backing up the home/);
    expect(log).toMatch(/copying the home/);
    // Nothing of the move's own bookkeeping is left in the home's temp folder.
    expect(existsSync(join(paths.tmp, "move"))).toBe(false);
    expect(existsSync(moveAliveFile(paths))).toBe(false);
  });
});
