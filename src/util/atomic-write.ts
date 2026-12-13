import { renameSync, rmSync, writeFileSync } from "node:fs";

/** Blocks this thread for `ms` (a state file is written from synchronous code). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Rename errors that pass: on Windows a file cannot be replaced while another program reads it. */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/** How many times the rename is tried, and the longest pause between two tries. */
const TRIES = 30;
const LONGEST_PAUSE_MS = 100;

/**
 * Writes a small state file (`<home>/upgrade/*.json`, `home.json`, `moved.json`) so that a reader
 * sees the old text or the new, never half of it: to `<file>.tmp`, then renamed over the file.
 *
 * On Windows the rename fails (EPERM) for as long as another process has the file open, and
 * these files are read by other processes (`preston home status`, a starting daemon). So the
 * rename is tried again for a couple of seconds, and after that the file is written in place: a
 * state that is not recorded loses more than a reader that meets a half-written file once (every
 * reader takes unreadable text for "nothing there").
 */
export function writeFileAtomic(
  file: string,
  data: string,
  options: { mode?: number; rename?: typeof renameSync } = {},
): void {
  const mode = options.mode ?? 0o600;
  const rename = options.rename ?? renameSync;
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, data, { mode });
  for (let attempt = 1; ; attempt++) {
    try {
      rename(tmp, file);
      return;
    } catch (err) {
      if (!BUSY.has((err as NodeJS.ErrnoException).code ?? "")) {
        rmSync(tmp, { force: true });
        throw err;
      }
      if (attempt >= TRIES) break;
      pause(Math.min(LONGEST_PAUSE_MS, 5 * attempt));
    }
  }
  try {
    writeFileSync(file, data, { mode });
  } finally {
    rmSync(tmp, { force: true });
  }
}
