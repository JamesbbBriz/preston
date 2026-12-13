# Where Preston keeps its data (and moving it)

Everything Preston owns lives in one folder, its home: `$PRESTON_HOME`, else `~/.preston`. Every
path derives from it (`HomePaths`, `src/home.ts`): config, database, logs, transcripts, the
Coordinator's folder, attachments, the scratch Project, Goal worktrees, reviews, memory,
migration state, `tmp/`, and `cache/`.

## Temporary files and caches

At start the daemon points itself, and so every process it starts (Workers, the Coordinator,
checks, git, npm), at its home (`applyHomeProcessEnv`):

- `TEMP`, `TMP`, `TMPDIR` -> `<home>/tmp` (`os.tmpdir()` follows).
- `npm_config_cache`, `npm_config_devdir`, `YARN_CACHE_FOLDER`, `npm_config_store_dir`,
  `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GOCACHE`, `GOMODCACHE`, `PLAYWRIGHT_BROWSERS_PATH`,
  `PUPPETEER_CACHE_DIR`, `XDG_CACHE_HOME`, `HF_HOME`, `ELECTRON_CACHE` -> `<home>/cache/<tool>`.
  A cache the user already set is kept, except on Windows when it is on the system drive.
  `PRESTON_SET_VARIABLES` lists what the daemon set, so a daemon started by another daemon
  (a restart, a move) does not take those for the user's own.

## Moving the home

```
preston home move D:\preston-data --backup D:\preston-data-backup
preston home status
```

With Preston running, `home move` asks the daemon (`home.move`); the request is kept in
`<home>/upgrade/move-home.json` and waits, with no time limit, until nothing would be cut off:
the Coordinator idle, no Worker turn or check running, no Goal verifying or landing, and no
self-update running (`HomeMover`, `src/homemove/mover.ts`). A request already in that file when
the daemon starts is picked up again. A newly started daemon never starts a move in its first
minute (`MOVE_SETTLE_MS`), so startup health checks see it answer first. Then (`moveHomeNow`,
`src/homemove/process.ts`):

1. The daemon stops but keeps its lock (`daemon.lock`), and from then on is only the move's
   supervisor: the request names its pid and it touches `<home>/tmp/move-alive` every two
   seconds. That is what "a move is under way" means (`moveInProgress`): another daemon trying
   to start meanwhile refuses to take over the lock.
2. `performMove` (`src/homemove/move.ts`) runs in a process of its own (`preston
   home-move-worker`, `moveInChild`): it refuses a target or backup that has files or overlaps
   the home, checks free space, copies the home to the backup and to the target (not
   `daemon.lock`, `tmp/`, `cache/`), verifies every file's presence, size and timestamp, runs
   `PRAGMA integrity_check` and compares the row count of every table, rewrites the old path in
   every text value of the database (raw, forward-slash and JSON-escaped, only where the path
   ends) and in config, memory, upgrade and review text files, renames memory files named after
   a moved Project path, runs `git worktree repair` in each copied worktree and checks it,
   writes `<new>/home.json` (`movedFrom`), `<old>/moved.json` (`to`) and, on Windows when this
   is the user's own home, the user variable `PRESTON_HOME`. It writes progress to
   `<home>/tmp/move-progress.json` (`preston home status` shows it). There is no overall time
   limit, but a move that makes no progress for ten minutes is stopped.
3. The daemon starts in the new home and must answer within two minutes; it marks the move
   `done`. Otherwise it is stopped, the move is undone (`undoMove`: pointer removed, `PRESTON_HOME`
   restored, the old worktrees reconnected) and Preston starts again in the old home, as it was.

The old folder is never deleted. Without a running Preston, `home move` runs immediately while
holding the lock.

### When a move fails or is cut off

The old home is only read until the very end, so it stays usable whatever happens:

- The move cannot be done (no space, a copy that keeps changing, a worktree that cannot be
  reconnected), its process dies, or it hangs: the supervisor undoes whatever was done to the
  old home, records the move as `failed` with the reason, and starts Preston in the old home.
- The supervisor dies too (a kill, a power cut): the request stays `moving` with nobody moving.
  The next daemon to start reconnects the old worktrees and tries the move once more
  (`attempts`, at most `MOVE_ATTEMPTS`), then records it as `failed`.
- The folders a move was filling carry `.preston-move-incomplete` (naming the home) until the
  move is complete. The next move of the same home clears and fills them again; a folder with
  other files in it is still refused, while an empty one is used as it is.
- The copy is Preston's own (`copyTree`), not `fs.cpSync`: Node 24 can terminate the process
  (exit `0xC0000409`, nothing thrown) when `cpSync`'s target already exists directly under a
  Windows drive root, such as `D:\preston-data-backup`.
- Nothing in the home is written while it is copied (a changed file would require extra copy
  passes): the move's own temporary files go under `<home>/tmp`, and its log entries are written
  before each copy.

### Compatibility after a move

- Anything still holding the old path (a client started before the move, a `PRESTON_HOME` in an
  old environment) follows `<old>/moved.json` (`resolveHome`).
- The daemon also answers on the old home's IPC address (named pipe / Unix domain socket), so a
  client that resolved the old path before the move still connects.
- Coding agent Sessions continue in the moved worktrees; if one cannot resume from the new path,
  Preston's existing fallback starts a fresh Session.
- A login service registered for the default home stays the default one: a moved default home
  keeps the same service names (`serviceSpec`).

### Checking and undoing

- `preston home status`: the home in use, where it was configured, the pointer, the last move
  (`waiting`, `moving`, `done` or `failed` with the reason), how far a running move is, and the
  daemon answering. Exits 1 when the last move failed.
- `preston home undo` (with Preston stopped via `preston stop`): uses the old folder again, as it
  was at the move: removes its pointer, restores the user's `PRESTON_HOME` and reconnects the
  old worktrees. Work done since the move stays in the new folder.

## What stays on the system drive

Preston does not move these:

- The Node.js and git installations, and the agent CLIs themselves.
- Agent CLIs' own configuration folders (such as `~/.claude` or `~/.codex`). Their own
  environment variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, etc.) control where they live.
- The pointer `moved.json` in the old folder (until you delete the old folder) and the user
  variable `PRESTON_HOME` in the Windows registry.
- Caches configured outside Preston (for example a global `.npmrc` `cache=`): Preston's
  environment variables override them for Preston-launched processes only.
