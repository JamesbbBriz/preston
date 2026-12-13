import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  AgentUpdater,
  type ManualUpdateItem,
  UPDATE_START_DELAY_MS,
} from "../src/agents/updater.js";
import type { Outbox } from "../src/channels/outbox.js";
import { ManualClock } from "../src/clock.js";
import { ConfigManager, type ConfigPatch } from "../src/config/config.js";
import type { Logger } from "../src/log.js";
import { Tokens, ToolRegistry } from "../src/mcp/tools.js";
import { openDatabase } from "../src/store/db.js";
import { fakeAdapterFactory } from "../src/workers/fake/index.js";
import { type AdapterFactories, Adapters } from "../src/workers/registry.js";
import type { AgentDetection, AgentKind, UpdateResult } from "../src/workers/types.js";
import {
  brief,
  goalCreatingCoordinator,
  onCleanup,
  ownerMessage,
  reportingWorker,
  startPreston,
  TEST_CONFIG,
  tempDir,
  waitFor,
  workerQuestionId,
} from "./support/harness.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function noopLogger(): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger;
}

interface FakeCliSpec {
  agent: AgentKind;
  version?: string;
  path?: string;
  installed?: boolean;
  loggedIn?: boolean | "unknown";
  problem?: string;
  updatable?: boolean;
  onUpdate?: () => UpdateResult | Promise<UpdateResult>;
}

function makeCli(spec: FakeCliSpec) {
  const state = {
    version: spec.version ?? "1.0.0",
    path: spec.path ?? `/home/user/.local/bin/${spec.agent}`,
    installed: spec.installed ?? true,
    loggedIn: (spec.loggedIn ?? true) as boolean | "unknown",
    problem: spec.problem,
    updates: 0,
    onUpdate:
      spec.onUpdate ??
      ((): UpdateResult | Promise<UpdateResult> => ({
        updated: false,
        detail: "Already up to date.",
      })),
  };

  const upgradesTo = (to: string) => () => {
    const from = state.version;
    state.version = to;
    return {
      updated: true,
      fromVersion: from,
      toVersion: to,
      detail: `Updated from ${from}.`,
    };
  };

  const detection = (): AgentDetection => ({
    installed: state.installed,
    path: state.path,
    version: state.version,
    loggedIn: state.loggedIn,
    ...(state.problem ? { problem: state.problem } : {}),
  });

  const scenario = {
    agent: spec.agent,
    detection,
    ...(spec.updatable === false
      ? {}
      : {
          update: async () => {
            state.updates += 1;
            return await state.onUpdate();
          },
        }),
  };

  return { state, upgradesTo, factory: fakeAdapterFactory(scenario).factory };
}

function createUpdaterHarness(options: {
  factories: AdapterFactories;
  config?: ConfigPatch;
  busy?: (agent: AgentKind) => boolean;
  checkInstall?: (path: string | undefined) => string | undefined;
}) {
  const home = tempDir("updater-now");
  const clock = new ManualClock();
  const log = noopLogger();
  const db = openDatabase(join(home, "preston.db"));
  onCleanup(() => db.close());
  const config = new ConfigManager({
    db,
    file: join(home, "config.json"),
    clock,
    log,
    initial: options.config ?? {
      agents: { enabled: ["claude", "codex", "agy"], autoUpdate: false },
      setup: { complete: true },
    },
  });
  const tools = new ToolRegistry(new Tokens(), log);
  const adapters = new Adapters(options.factories, { home, clock, log, tools });
  const broadcasts: { text: string; dedupeKey?: string }[] = [];
  const outbox = {
    broadcast: (item: { text: string; dedupeKey?: string }) => {
      broadcasts.push(item);
    },
  } as unknown as Outbox;
  const updater = new AgentUpdater({
    db,
    clock,
    log,
    config,
    adapters,
    outbox,
    busy: options.busy ?? (() => false),
    ...(options.checkInstall ? { checkInstall: options.checkInstall } : {}),
  });
  onCleanup(() => updater.stop());
  return { updater, clock, config, broadcasts };
}

describe("AgentUpdater.updateNow", () => {
  test("updates a single agent CLI on demand and records agent_cli and agent_cli_versions", async () => {
    const claude = makeCli({ agent: "claude", version: "1.0.0" });
    claude.state.onUpdate = claude.upgradesTo("1.1.0");
    const codex = makeCli({ agent: "codex", version: "0.119.0" });
    codex.state.onUpdate = codex.upgradesTo("0.120.0");

    // Note: updater.start() is NOT called and autoUpdate is false; manual updates still run.
    const { updater } = createUpdaterHarness({
      factories: { claude: claude.factory, codex: codex.factory },
      config: { agents: { enabled: ["claude", "codex"], autoUpdate: false } },
    });

    const results = await updater.updateNow("claude");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      agent: "claude",
      label: "Claude Code",
      outcome: "updated",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      detail: "Updated from 1.0.0.",
    });
    expect(results[0]?.line).toMatch(
      /^Claude Code 1\.1\.0: updated from 1\.0\.0 \(checked [^)]+\)/,
    );

    expect(updater.state("claude")).toMatchObject({
      agent: "claude",
      version: "1.1.0",
      result: "updated",
    });
    expect(updater.versionChanges("claude")).toEqual([
      {
        agent: "claude",
        from: "1.0.0",
        to: "1.1.0",
        how: "update",
        at: expect.any(String),
      },
    ]);
    expect(codex.state.updates).toBe(0);
    expect(updater.state("codex")).toBeUndefined();
  });

  test("updates all updatable CLIs when agent is omitted and skips fake unless enabled or targeted", async () => {
    const claude = makeCli({ agent: "claude", version: "1.0.0" });
    claude.state.onUpdate = claude.upgradesTo("1.1.0");
    const codex = makeCli({ agent: "codex", version: "0.120.0" });
    const agy = makeCli({ agent: "agy", version: "2.0.0" });
    agy.state.onUpdate = agy.upgradesTo("2.1.0");
    const fake = makeCli({ agent: "fake", version: "0.1.0" });
    fake.state.onUpdate = fake.upgradesTo("0.2.0");

    const { updater } = createUpdaterHarness({
      factories: {
        claude: claude.factory,
        codex: codex.factory,
        agy: agy.factory,
        fake: fake.factory,
      },
      config: { agents: { enabled: ["claude", "codex", "agy"], autoUpdate: true } },
    });

    const allResults = await updater.updateNow();
    expect(allResults.map((r) => ({ agent: r.agent, outcome: r.outcome }))).toEqual([
      { agent: "claude", outcome: "updated" },
      { agent: "codex", outcome: "up_to_date" },
      { agent: "agy", outcome: "updated" },
    ]);
    expect(allResults[0]).toMatchObject({ fromVersion: "1.0.0", toVersion: "1.1.0" });
    expect(allResults[1]).toMatchObject({ fromVersion: "0.120.0", toVersion: "0.120.0" });
    expect(allResults[2]).toMatchObject({ fromVersion: "2.0.0", toVersion: "2.1.0" });
    expect(fake.state.updates).toBe(0);

    // Explicitly targeting fake still works.
    const fakeResults = await updater.updateNow("fake");
    expect(fakeResults).toEqual([
      expect.objectContaining({
        agent: "fake",
        outcome: "updated",
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
      }),
    ]);
    expect(fake.state.updates).toBe(1);
  });

  test("returns unsupported when the targeted agent CLI has no update method", async () => {
    const agy = makeCli({ agent: "agy", version: "1.0.0", updatable: false });
    const { updater } = createUpdaterHarness({
      factories: { agy: agy.factory },
    });

    const results = await updater.updateNow("agy");
    expect(results).toEqual([
      {
        agent: "agy",
        label: "Antigravity",
        outcome: "unsupported",
        detail: "This agent CLI does not support in-place updates.",
      },
    ]);
  });

  test("returns busy without invoking adapter.update when busy or already updating", async () => {
    const claude = makeCli({ agent: "claude", version: "1.0.0" });
    const busyAgents = new Set<AgentKind>();

    const { updater } = createUpdaterHarness({
      factories: { claude: claude.factory },
      busy: (agent) => busyAgents.has(agent),
    });

    // Seed an initial state so fromVersion is known while busy.
    await updater.updateNow("claude");
    expect(claude.state.updates).toBe(1);

    busyAgents.add("claude");
    const busyResults = await updater.updateNow("claude");
    expect(busyResults).toHaveLength(1);
    expect(busyResults[0]).toMatchObject({
      agent: "claude",
      label: "Claude Code",
      outcome: "busy",
      fromVersion: "1.0.0",
      detail: "CLI is currently in use by an active Run or Coordinator turn; try again when idle.",
    });
    expect(claude.state.updates).toBe(1);

    // Concurrent updateNow for the same agent returns busy without a second adapter.update call.
    busyAgents.clear();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upgrade = claude.upgradesTo("1.1.0");
    claude.state.onUpdate = async () => {
      await gate;
      return upgrade();
    };

    const first = updater.updateNow("claude");
    const second = await updater.updateNow("claude");
    expect(second[0]).toMatchObject({
      agent: "claude",
      outcome: "busy",
      fromVersion: "1.0.0",
    });

    release();
    const firstResults = await first;
    expect(firstResults[0]).toMatchObject({
      agent: "claude",
      outcome: "updated",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
    });
    expect(claude.state.updates).toBe(2);
  });

  test("reports managed_externally without invoking adapter.update when checkInstall flags a package manager", async () => {
    const claude = makeCli({
      agent: "claude",
      version: "2.1.0",
      path: "/opt/homebrew/bin/claude",
    });
    claude.state.onUpdate = claude.upgradesTo("2.2.0");

    const { updater } = createUpdaterHarness({
      factories: { claude: claude.factory },
      checkInstall: (path) =>
        path?.includes("/opt/homebrew/") ? "installed with Homebrew" : undefined,
    });

    const results = await updater.updateNow("claude");
    expect(results).toEqual([
      {
        agent: "claude",
        label: "Claude Code",
        outcome: "managed_externally",
        fromVersion: "2.1.0",
        toVersion: "2.1.0",
        detail: "installed with Homebrew",
        line: "Claude Code 2.1.0: installed with Homebrew. Update it yourself.",
      },
    ]);
    expect(claude.state.updates).toBe(0);
    expect(updater.state("claude")).toMatchObject({
      version: "2.1.0",
      result: "managed_externally",
      managedVersion: "2.1.0",
      managedReason: "installed with Homebrew",
    });
  });

  test("works while background timers are active and preserves background scheduling", async () => {
    const claude = makeCli({ agent: "claude", version: "1.0.0" });
    claude.state.onUpdate = claude.upgradesTo("1.1.0");

    const { updater, clock } = createUpdaterHarness({
      factories: { claude: claude.factory },
      config: { agents: { enabled: ["claude"], autoUpdate: true }, setup: { complete: true } },
    });

    updater.start();
    // Run on-demand before the first scheduled delay elapses.
    await clock.advance(UPDATE_START_DELAY_MS / 2);
    const manual = await updater.updateNow("claude");
    expect(manual[0]).toMatchObject({
      agent: "claude",
      outcome: "updated",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
    });
    expect(claude.state.updates).toBe(1);

    // Background schedule remains alive and picks up a subsequent version after the interval.
    claude.state.onUpdate = claude.upgradesTo("1.2.0");
    await clock.advance(DAY + 4 * HOUR);
    await waitFor(() => claude.state.updates === 2, { what: "the next scheduled update" });
    expect(updater.state("claude")).toMatchObject({ version: "1.2.0", result: "updated" });
  });
});

describe("agents_update MCP tool", () => {
  test("updates an idle CLI and marks the Coordinator's own busy CLI as busy during an owner turn", async () => {
    const codex = makeCli({ agent: "codex", version: "0.119.0" });
    const upgradeCodex = codex.upgradesTo("0.120.0");
    codex.state.onUpdate = () =>
      codex.state.version === "0.119.0"
        ? upgradeCodex()
        : { updated: false, detail: "Already up to date." };

    const responses: { results: ManualUpdateItem[]; summary: string }[] = [];
    const p = await startPreston({
      scenario: {
        detection: { installed: true, path: "fake", version: "1.0.0", loggedIn: true },
        update: () => ({ updated: false, detail: "Already up to date." }),
        coordinator: async (turn) => {
          const text = ownerMessage(turn)?.trim();
          if (!text) return "";
          const args = text === "update all" ? {} : { agent: text.replace("update ", "") };
          const raw = await turn.callTool("agents_update", args);
          responses.push(JSON.parse(raw) as { results: ManualUpdateItem[]; summary: string });
          return "ok";
        },
      },
      adapters: { codex: codex.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["fake", "codex"], autoUpdate: false },
        coordinator: { agent: "fake" },
      },
    });

    // 1. Targeted idle CLI updated immediately and persisted.
    p.owner.receive("update codex");
    await waitFor(() => responses.length === 1, { what: "first agents_update tool call" });
    expect(responses[0]?.results).toEqual([
      expect.objectContaining({
        agent: "codex",
        label: "Codex",
        outcome: "updated",
        fromVersion: "0.119.0",
        toVersion: "0.120.0",
      }),
    ]);
    expect(responses[0]?.summary).toContain("Codex 0.120.0: updated from 0.119.0");
    expect(p.rt.cliState("codex")).toMatchObject({ version: "0.120.0", result: "updated" });
    expect(p.rt.cliVersionChanges("codex")).toMatchObject([
      { agent: "codex", from: "0.119.0", to: "0.120.0", how: "update" },
    ]);

    // 2. Targeted Coordinator CLI is busy serving this turn and is not interrupted.
    p.owner.receive("update fake");
    await waitFor(() => responses.length === 2, { what: "second agents_update tool call" });
    expect(responses[1]?.results).toEqual([
      expect.objectContaining({
        agent: "fake",
        label: "Fake agent",
        outcome: "busy",
      }),
    ]);
    expect(responses[1]?.summary).toContain("Fake agent: busy");
    expect(p.fake.updates).toBe(0);

    // 3. Omitting agent checks every updatable CLI: fake is busy, codex is now up to date.
    p.owner.receive("update all");
    await waitFor(() => responses.length === 3, { what: "third agents_update tool call" });
    expect(responses[2]?.results.map((r) => ({ agent: r.agent, outcome: r.outcome }))).toEqual([
      { agent: "fake", outcome: "busy" },
      { agent: "codex", outcome: "up_to_date" },
    ]);
    expect(responses[2]?.summary).toContain("Fake agent: busy");
    expect(responses[2]?.summary).toContain("Codex 0.120.0: up to date");
    expect(p.rt.cliState("codex")).toMatchObject({ version: "0.120.0", result: "up_to_date" });
  });

  test("rejects non-owner Coordinator turns via requireOwnerTurn and is not exposed to Workers", async () => {
    const codex = makeCli({ agent: "codex", version: "0.119.0" });
    codex.state.onUpdate = codex.upgradesTo("0.120.0");

    const project = tempDir("project");
    let workerError = "";
    const coordinatorErrors: string[] = [];

    const p = await startPreston({
      scenario: {
        coordinator: goalCreatingCoordinator(project, brief(), async (turn) => {
          const qid = workerQuestionId(turn);
          if (!qid) return "";
          for (const args of [{}, { agent: "codex" }]) {
            try {
              await turn.callTool("agents_update", args);
            } catch (err) {
              coordinatorErrors.push((err as Error).message);
            }
          }
          await turn.callTool("answer_worker", { questionId: qid, answer: "No." });
          return "";
        }),
        worker: async (turn) => {
          try {
            await turn.callTool("agents_update", { agent: "codex" });
          } catch (err) {
            workerError = (err as Error).message;
          }
          await turn.callTool("ask_preston", { question: "Please update codex right now." });
          return reportingWorker(turn);
        },
      },
      adapters: { codex: codex.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["fake", "codex"], autoUpdate: false },
        coordinator: { agent: "fake" },
      },
    });

    p.owner.receive("go");
    await waitFor(() => coordinatorErrors.length === 2, {
      what: "non-owner agents_update rejections",
    });

    expect(workerError).toContain("Unknown tool: agents_update");
    for (const msg of coordinatorErrors) {
      expect(msg).toContain("can only be changed while answering a message from the user");
    }
    expect(codex.state.updates).toBe(0);
  });
});
