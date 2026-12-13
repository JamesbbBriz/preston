import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, inject, test } from "vitest";
import { FAKE_AGENT_ENV, MOVE_SETTLE_ENV, startDaemon } from "../src/daemon/daemon.js";
import { AlreadyRunningError } from "../src/daemon/lock.js";
import { homePaths, ipcEndpoint } from "../src/home.js";
import { HOME_FILE, INCOMPLETE_FILE } from "../src/homemove/move.js";
import {
  type MoveRequest,
  markMoveAlive,
  readMoveRequest,
  writeMoveRequest,
} from "../src/homemove/mover.js";
import { IpcClient } from "../src/ipc/client.js";
import { RpcCallError } from "../src/ipc/protocol.js";
import { fakeAdapterFactory } from "../src/workers/fake/index.js";
import { onCleanup, TEST_CONFIG, tempDir, waitFor } from "./support/harness.js";

describe("a daemon and its home's move", () => {
  test("a home moved here also answers at the old home's address", async () => {
    const fake = fakeAdapterFactory({});
    const home = tempDir("preston-home");
    const old = join(tempDir("preston-old"), ".preston");
    writeFileSync(join(home, HOME_FILE), JSON.stringify({ movedFrom: [old] }));
    const d = await startDaemon({
      home,
      adapters: { fake: fake.factory },
      initialConfig: TEST_CONFIG,
    });
    onCleanup(() => d.close());
    const client = await IpcClient.connect(ipcEndpoint(old), d.paths.ipcToken);
    onCleanup(() => client.close());
    const health = await client.request<{ home: string; features: string[] }>("health");
    expect(health.home).toBe(home);
    expect(health.features).toContain("home.move");
    const status = await client.request<{ home: string; movedFrom: string[] }>("home.status");
    expect(status.movedFrom).toEqual([old]);
  });

  test("home.move checks the target, records the request and moves at a quiet moment", async () => {
    const fake = fakeAdapterFactory({});
    const moves: MoveRequest[] = [];
    const d = await startDaemon({
      home: tempDir("preston-home"),
      adapters: { fake: fake.factory },
      initialConfig: TEST_CONFIG,
      // A daemon that has been up for a while (a fresh one waits first: see the test below).
      homeMove: { move: (request) => moves.push(request), settleMs: 0 },
    });
    onCleanup(() => d.close());
    const client = await IpcClient.connect(d.paths.endpoint, d.paths.ipcToken);
    onCleanup(() => client.close());

    const inside = await client
      .request("home.move", { to: join(d.paths.root, "inner") })
      .catch((e: unknown) => e);
    expect(inside).toBeInstanceOf(RpcCallError);
    expect((inside as RpcCallError).message).toMatch(/inside/);

    const to = join(tempDir("preston-target"), "new-home");
    const asked = await client.request<{ move: MoveRequest }>("home.move", { to });
    expect(asked.move).toMatchObject({ state: "waiting", to });
    await waitFor(() => moves.length === 1, { what: "the move to be handed over" });
    expect(moves[0]).toMatchObject({ state: "moving", to });
    const status = await client.request<{ move: MoveRequest }>("home.status");
    expect(status.move.state).toBe("moving");
  });

  test("no daemon starts in a home while another process moves it (lock kept, nothing answering)", async () => {
    const home = tempDir("preston-home");
    const paths = homePaths(home);
    const mover = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
    });
    onCleanup(() => void mover.kill());
    writeFileSync(paths.lock, String(mover.pid));
    // Long past the start-up grace: only the move's state says the lock is held.
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(paths.lock, past, past);
    writeMoveRequest(paths, {
      state: "moving",
      to: join(home, "..", "x"),
      requestedAt: past.toISOString(),
      pid: mover.pid as number,
    });
    mkdirSync(paths.tmp, { recursive: true });
    markMoveAlive(paths);
    const fake = fakeAdapterFactory({});
    const err = await startDaemon({
      home,
      adapters: { fake: fake.factory },
      initialConfig: TEST_CONFIG,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlreadyRunningError);
  });

  test("a move left `moving` by a process that is gone does not keep Preston from starting, and is tried again", async () => {
    const home = tempDir("preston-home");
    const paths = homePaths(home);
    // Another live program has the pid in the lock by now, and the request names no live mover.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
    });
    onCleanup(() => void other.kill());
    writeFileSync(paths.lock, String(other.pid));
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(paths.lock, past, past);
    const to = join(tempDir("preston-target"), "new-home");
    writeMoveRequest(paths, {
      state: "moving",
      to,
      requestedAt: past.toISOString(),
      movingAt: past.toISOString(),
    });
    const fake = fakeAdapterFactory({});
    const moves: MoveRequest[] = [];
    const recovered: MoveRequest[] = [];
    const d = await startDaemon({
      home,
      adapters: { fake: fake.factory },
      initialConfig: TEST_CONFIG,
      homeMove: {
        move: (request) => moves.push(request),
        recover: (request) => recovered.push(request),
        settleMs: 0,
      },
    });
    onCleanup(() => d.close());
    const client = await IpcClient.connect(d.paths.endpoint, d.paths.ipcToken);
    onCleanup(() => client.close());
    // It answers first; the move comes after.
    expect(await client.request<{ ok: boolean }>("health")).toMatchObject({ ok: true });
    expect(moves).toEqual([]);
    const waiting = await client.request<{ move: MoveRequest; moving: boolean }>("home.status");
    expect(waiting.move).toMatchObject({ state: "waiting", attempts: 1 });
    expect(waiting.moving).toBe(false);
    await waitFor(() => moves.length === 1, {
      what: "the move to be tried again",
      timeoutMs: 10_000,
    });
    expect(recovered).toHaveLength(1);
    expect(moves[0]).toMatchObject({ state: "moving", to, attempts: 2, pid: process.pid });
  });
});

/** Runs the built `preston daemon` as its own process. */
function spawnBuiltDaemon(home: string, scenario: string, settleMs: number): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", inject("cliPath"), "daemon"],
    {
      env: {
        ...process.env,
        PRESTON_HOME: home,
        [FAKE_AGENT_ENV]: scenario,
        [MOVE_SETTLE_ENV]: String(settleMs),
      },
      stdio: "ignore",
    },
  );
  onCleanup(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  return child;
}

async function health(home: string): Promise<{ pid: number; home: string } | undefined> {
  const paths = homePaths(home);
  if (!existsSync(paths.ipcToken)) return undefined;
  try {
    const client = await IpcClient.connect(paths.endpoint, paths.ipcToken);
    try {
      return await client.request<{ pid: number; home: string }>("health");
    } finally {
      client.close();
    }
  } catch {
    return undefined;
  }
}

async function shutdown(home: string): Promise<void> {
  const paths = homePaths(home);
  try {
    const client = await IpcClient.connect(paths.endpoint, paths.ipcToken);
    await client.request("shutdown").catch(() => {});
    client.close();
  } catch {
    // Not running.
  }
  await until(async () => !(await health(home)), "the daemon to stop");
}

/** Polls an asynchronous check (the harness's waitFor takes a synchronous one). */
async function until(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 20_000,
  everyMs = 250,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

describe("a newly started daemon with a cut-off home move queued", () => {
  test("the daemon answers startup health checks first, then moves, and answers again at the same address", {
    timeout: 120_000,
  }, async () => {
    const home = tempDir("preston-home");
    const paths = homePaths(home);
    const scenario = join(tempDir("scenario"), "scenario.mjs");
    writeFileSync(scenario, "export default {};\n");
    const target = tempDir("preston-target");
    const to = join(target, "new-home");
    const backup = join(target, "backup");

    // Create an initial home and simulate a prior move that was cut off while `moving`,
    // with its backup folder created empty.
    const before = spawnBuiltDaemon(home, scenario, 0);
    await until(async () => (await health(home)) !== undefined, "the first daemon");
    await shutdown(home);
    await waitFor(() => before.exitCode !== null, { what: "the first daemon to exit" });
    mkdirSync(backup);
    mkdirSync(join(home, "scratch", "work"), { recursive: true });
    for (let i = 0; i < 300; i++) {
      writeFileSync(join(home, "scratch", "work", `f${i}.bin`), Buffer.alloc(4096, i % 251));
    }
    writeMoveRequest(paths, {
      state: "moving",
      to,
      backup,
      requestedAt: "2026-11-23T06:53:48.000Z",
      movingAt: "2026-11-23T07:13:52.388Z",
    });

    // Start the daemon with a settling window (a minute in production; shortened here so the
    // test can verify it keeps answering before the move starts).
    const settleMs = 10_000;
    const started = Date.now();
    const daemon = spawnBuiltDaemon(home, scenario, settleMs);
    let answered: { pid: number; home: string } | undefined;
    await until(
      async () => {
        answered = await health(home);
        return answered !== undefined;
      },
      "the new daemon to answer startup health checks",
      20_000,
      500,
    );
    onCleanup(() => shutdown(to));
    onCleanup(() => shutdown(home));
    // The daemon answers in the old home first.
    expect(answered).toMatchObject({ pid: daemon.pid, home });
    // It keeps answering through the settle window, with the cut-off move waiting again.
    await waitFor(() => readMoveRequest(paths)?.attempts === 1, {
      what: "the cut-off move to be picked up",
    });
    expect(readMoveRequest(paths)).toMatchObject({ state: "waiting", attempts: 1 });
    await new Promise((r) => setTimeout(r, 500));
    expect(await health(home)).toMatchObject({ pid: daemon.pid });

    // Then the move runs by itself, once, and Preston is back in the new home.
    await waitFor(() => ["done", "failed"].includes(readMoveRequest(paths)?.state ?? ""), {
      what: "the move to end",
      timeoutMs: 60_000,
    });
    expect(readMoveRequest(paths)?.error).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(settleMs);
    const done = readMoveRequest(paths);
    expect(done).toMatchObject({ state: "done", attempts: 2, to, backup });
    expect(done?.report?.backedUp?.files).toBeGreaterThan(300);
    expect(existsSync(join(to, "scratch", "work", "f299.bin"))).toBe(true);
    expect(existsSync(join(backup, "scratch", "work", "f299.bin"))).toBe(true);
    expect(existsSync(join(to, INCOMPLETE_FILE))).toBe(false);
    expect(existsSync(join(backup, INCOMPLETE_FILE))).toBe(false);
    // A client that still holds the old home's path reaches the daemon in the new home.
    const now = await health(home);
    expect(now?.home).toBe(to);
    expect(now?.pid).not.toBe(daemon.pid);
    expect(readMoveRequest(homePaths(to))?.state).toBe("done");
    // The old home is intact and was only copied.
    expect(existsSync(paths.db)).toBe(true);
    expect(existsSync(join(home, "scratch", "work", "f0.bin"))).toBe(true);
  });
});
