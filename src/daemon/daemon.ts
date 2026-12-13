import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { TerminalChannel } from "../channels/terminal.js";
import type { Channel } from "../channels/types.js";
import { agentKindSchema } from "../config/schema.js";
import {
  applyHomeProcessEnv,
  ensureHome,
  type HomePaths,
  homePaths,
  ipcEndpoint,
  resolveHome,
} from "../home.js";
import { MoveError, readHomeInfo, undoMove } from "../homemove/move.js";
import { type MoveRequest, moveInProgress } from "../homemove/mover.js";
import { moveHomeNow, systemMoveDeps } from "../homemove/process.js";
import { homeStatus } from "../homemove/status.js";
import { languageSchema } from "../i18n/index.js";
import { IpcClient } from "../ipc/client.js";
import { RPC_ERRORS, RpcCallError } from "../ipc/protocol.js";
import { type IpcMethod, type IpcServer, startIpcServer } from "../ipc/server.js";
import { errorMessage } from "../log.js";
import { createHostNotifier } from "../notify/index.js";
import { createRuntime, type Runtime, type RuntimeOptions } from "../runtime.js";
import { newSecret } from "../util/ids.js";
import { PRESTON_VERSION } from "../version.js";
import { type FakeScenario, fakeAdapterFactory } from "../workers/fake/index.js";
import { type AdapterFactories, BUILTIN_ADAPTERS } from "../workers/registry.js";
import { spawnDaemon } from "./ensure.js";
import { AlreadyRunningError, acquireLock, processAlive } from "./lock.js";

/** IPC additions a client may check for in `health`. */
export const DAEMON_FEATURES = ["home.move"] as const;

/** Test-only: a module whose default export is a FakeScenario. Never documented for users. */
export const FAKE_AGENT_ENV = "PRESTON_TEST_FAKE_AGENT";

/**
 * Test-only, and only with the fake agent: how long the daemon runs before a queued home move
 * starts (`MOVE_SETTLE_MS`), in milliseconds.
 */
export const MOVE_SETTLE_ENV = "PRESTON_TEST_MOVE_SETTLE_MS";

export interface DaemonOptions extends Omit<RuntimeOptions, "channels"> {
  /** Fixed Channels to register next to the terminal. Chat Channels are built from config. */
  channels?: Channel[];
  /** Called when a client asks the daemon to shut down. Defaults to closing it. */
  onShutdownRequest?: () => void;
}

export interface Daemon {
  readonly runtime: Runtime;
  readonly paths: HomePaths;
  /** Stops the daemon; with keepLock, its single-instance lock stays held (see releaseLock). */
  close(options?: { keepLock?: boolean }): Promise<void>;
  releaseLock(): void;
}

/** Starts the daemon in this process: single-instance lock, runtime, and IPC endpoint. */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const paths = homePaths(resolve(options.home));
  ensureHome(paths);
  // A live owner that does not answer yet may still be starting (for example when the login
  // service and `preston` start the daemon at the same moment), so a fresh lock is respected.
  const lock = await acquireLock(
    paths.lock,
    // A process moving this home (`home.move`) keeps the lock without answering while it copies.
    async (pid) =>
      processAlive(pid) &&
      (lockIsFresh(paths.lock) || moveInProgress(paths) || (await answers(paths))),
  );
  const terminal = new TerminalChannel();
  let runtime: Runtime | undefined;
  let server: IpcServer | undefined;
  const aliases: IpcServer[] = [];
  try {
    const token = ensureIpcToken(paths.ipcToken);
    runtime = await createRuntime({
      ...options,
      home: paths.root,
      channels: [terminal, ...(options.channels ?? [])],
    });
    const rt = runtime;
    const stopBusyUpdates = rt.onCoordinatorBusy((busy) => terminal.setBusy(busy));
    let closing: Promise<void> | undefined;
    const close = (closeOptions: { keepLock?: boolean } = {}) => {
      closing ??= (async () => {
        stopBusyUpdates();
        await Promise.all(aliases.map((alias) => alias.close()));
        await server?.close();
        await rt.stop();
        if (!closeOptions.keepLock) lock.release();
      })();
      return closing;
    };
    server = await startIpcServer({
      endpoint: paths.endpoint,
      token,
      log: rt.log.child("ipc"),
      methods: daemonMethods(rt, terminal, options.onShutdownRequest ?? (() => void close())),
    });
    // A home moved here still answers at the address of the folder it came from, so a client
    // started before the move (and still holding the old path) keeps working.
    for (const old of readHomeInfo(paths.root)?.movedFrom ?? []) {
      const endpoint = ipcEndpoint(old);
      if (endpoint === paths.endpoint) continue;
      try {
        aliases.push(
          await startIpcServer({
            endpoint,
            token,
            log: rt.log.child("ipc"),
            methods: daemonMethods(rt, terminal, options.onShutdownRequest ?? (() => void close())),
          }),
        );
      } catch (err) {
        rt.log.warn("could not answer at the old home's address", { home: old, error: err });
      }
    }
    await rt.start();
    return { runtime: rt, paths, close, releaseLock: () => lock.release() };
  } catch (err) {
    await Promise.all(aliases.map((alias) => alias.close().catch(() => {})));
    await server?.close();
    await runtime?.stop().catch(() => {});
    lock.release();
    throw err;
  }
}

/** `preston daemon`: runs until signalled. */
export async function runDaemonProcess(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let adapters: AdapterFactories = BUILTIN_ADAPTERS;
  const scenarioPath = env[FAKE_AGENT_ENV];
  if (scenarioPath) {
    const mod = (await import(pathToFileURL(resolve(scenarioPath)).href)) as {
      default?: FakeScenario;
    };
    // Test runs use only the fake agent, so they never depend on the agents of the machine.
    adapters = { fake: fakeAdapterFactory(mod.default ?? (mod as FakeScenario)).factory };
  }
  let daemon: Daemon;
  const exit = () => {
    void daemon.close().finally(() => process.exit(0));
  };
  const paths = homePaths(resolveHome(env));
  // Temporary files and tool caches of everything this daemon starts go under its home.
  applyHomeProcessEnv(paths, env);
  // The home it really uses (after a move, not the old path it may have been started with).
  env.PRESTON_HOME = paths.root;
  // After an update the files on disk are new: stop cleanly, then start a fresh daemon from them.
  const restart = () => {
    void daemon.close().finally(() => {
      try {
        spawnDaemon(paths, realpathSync(process.argv[1] ?? ""));
      } catch (err) {
        process.stderr.write(`Could not restart after updating: ${errorMessage(err)}\n`);
      }
      process.exit(0);
    });
  };
  // Moving the home (`home.move`, at a quiet moment): stop, move, start the daemon there.
  const moveHome = (request: MoveRequest) => {
    void moveHomeNow({
      paths,
      request,
      cliPath: realpathSync(process.argv[1] ?? ""),
      close: () => daemon.close({ keepLock: true }),
      releaseLock: () => daemon.releaseLock(),
      log: (message, data) => daemon.runtime.log.info(message, data),
    })
      .catch((err) => {
        process.stderr.write(`Could not move Preston's home: ${errorMessage(err)}\n`);
      })
      .finally(() => process.exit(0));
  };
  const recoverMove = (request: MoveRequest) => {
    undoMove(
      { from: paths.root, to: resolve(request.to) },
      systemMoveDeps(paths.root, () => {}, { execTimeoutMs: 15_000 }),
      { pointed: false },
    );
  };
  try {
    daemon = await startDaemon({
      home: paths.root,
      adapters,
      onShutdownRequest: exit,
      notifyHost: createHostNotifier(),
      homeMove: {
        move: moveHome,
        recover: recoverMove,
        ...(scenarioPath && Number.isFinite(Number(env[MOVE_SETTLE_ENV] ?? "x"))
          ? { settleMs: Number(env[MOVE_SETTLE_ENV]) }
          : {}),
      },
      // Not in tests, which run a fake agent and must never touch npm.
      ...(scenarioPath ? {} : { selfUpdate: { restart } }),
    });
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      process.stderr.write(`${err.message}\n`);
      return;
    }
    throw err;
  }
  process.on("SIGINT", exit);
  process.on("SIGTERM", exit);
  process.on("uncaughtException", (err) => {
    daemon.runtime.log.error("uncaught exception", { error: err });
    process.exit(1);
  });
  process.on("unhandledRejection", (err) =>
    daemon.runtime.log.error("unhandled rejection", { error: err }),
  );
}

function daemonMethods(
  runtime: Runtime,
  terminal: TerminalChannel,
  shutdown: () => void,
): Record<string, IpcMethod> {
  const parse = <S extends z.ZodType>(schema: S, params: unknown): z.infer<S> => {
    const result = schema.safeParse(params ?? {});
    if (!result.success)
      throw new RpcCallError(RPC_ERRORS.invalidParams, z.prettifyError(result.error));
    return result.data;
  };
  const tokenCall = z.object({ token: z.string().min(1) });
  return {
    health: () => ({
      ok: true,
      pid: process.pid,
      version: PRESTON_VERSION,
      home: runtime.paths.root,
      features: DAEMON_FEATURES,
    }),
    shutdown: () => {
      setImmediate(shutdown);
      return { ok: true };
    },
    "terminal.attach": (_params, connection) => {
      const detach = terminal.attach({
        send: (message) => connection.notify("terminal.message", message),
        busy: (busy) => connection.notify("terminal.activity", { busy }),
      });
      if (runtime.coordinatorBusy()) connection.notify("terminal.activity", { busy: true });
      connection.onClose(detach);
      return { ok: true };
    },
    "terminal.send": (params) => {
      const { text } = parse(z.object({ text: z.string().min(1).max(20_000) }), params);
      terminal.receive(text);
      return { ok: true };
    },
    "setup.state": () => runtime.setup.state(),
    "setup.chooseAgents": async (params) => {
      const choice = parse(
        z.object({
          agents: z.array(agentKindSchema).min(1),
          balanceByQuota: z.boolean().default(false),
          coordinator: agentKindSchema.optional(),
          language: languageSchema.optional(),
        }),
        params,
      );
      try {
        await runtime.setup.chooseAgents(choice);
      } catch (err) {
        throw new RpcCallError(RPC_ERRORS.failed, errorMessage(err));
      }
      return { ok: true };
    },
    "setup.continue": (params) => {
      const { justChoseAgents } = parse(
        z.object({ justChoseAgents: z.boolean().default(false) }),
        params,
      );
      return { handedToCoordinator: runtime.setup.continue({ justChoseAgents }) };
    },
    // Moving Preston's home to another folder (feature `home.move`): at a quiet moment the
    // daemon stops, copies and checks everything, and starts again there.
    "home.move": (params) => {
      const { to, backup } = parse(
        z.object({
          to: z.string().min(1).max(1000),
          backup: z.string().min(1).max(1000).optional(),
        }),
        params,
      );
      try {
        return { move: runtime.mover.request(to, backup) };
      } catch (err) {
        if (err instanceof MoveError) throw new RpcCallError(RPC_ERRORS.invalidParams, err.message);
        throw err;
      }
    },
    "home.status": () => homeStatus(runtime.paths),
    "mcp.describe": (params) => {
      const { token } = parse(tokenCall, params);
      return guard(() => runtime.tools.describe(token));
    },
    "mcp.call": (params) => {
      const {
        token,
        name,
        arguments: args,
      } = parse(
        tokenCall.extend({ name: z.string().min(1), arguments: z.unknown().optional() }),
        params,
      );
      return guard(() => runtime.tools.call(token, name, args));
    },
  };
}

async function guard<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new RpcCallError(RPC_ERRORS.unauthorized, errorMessage(err));
  }
}

function ensureIpcToken(path: string): string {
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) {
      chmodSync(path, 0o600);
      return existing;
    }
  }
  const token = newSecret();
  writeFileSync(path, token, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}

/** How long a daemon may take from taking the lock to answering on its endpoint. */
const STARTUP_GRACE_MS = 20_000;

function lockIsFresh(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs < STARTUP_GRACE_MS;
  } catch {
    return false;
  }
}

/** Whether a daemon already answers on this home's endpoint. */
export async function answers(paths: HomePaths): Promise<boolean> {
  if (!existsSync(paths.ipcToken)) return false;
  try {
    const client = await IpcClient.connect(paths.endpoint, paths.ipcToken);
    await client.request("health");
    client.close();
    return true;
  } catch {
    return false;
  }
}
