import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  type AgentAdvisorDeps,
  AgentAdvisorError,
  applyAgentAutoPilot,
  inspectAgents,
} from "../src/agents/advisor.js";
import type { AgentCliState } from "../src/agents/updater.js";
import { systemClock } from "../src/clock.js";
import { ConfigManager, type ConfigPatch } from "../src/config/config.js";
import { configSchema } from "../src/config/schema.js";
import { createLogger, Redactor } from "../src/log.js";
import type { ToolClient } from "../src/mcp/tools.js";
import { openDatabase } from "../src/store/db.js";
import { agyBucketMetersModel } from "../src/workers/agy/mapping.js";
import { type FakeAdapter, fakeAdapterFactory } from "../src/workers/fake/index.js";
import { ModelCatalog } from "../src/workers/models.js";
import { type AdapterFactories, Adapters } from "../src/workers/registry.js";
import type {
  AgentDetection,
  AgentKind,
  ModelInfo,
  QuotaReading,
  WorkerAdapter,
} from "../src/workers/types.js";
import {
  brief,
  goalCreatingCoordinator,
  onCleanup,
  reportingWorker,
  startPreston,
  TEST_CONFIG,
  tempDir,
  waitFor,
  workerQuestionId,
} from "./support/harness.js";
import { teacher } from "./support/teach.js";

const NOW = "2026-12-13T10:00:00.000Z";

const CODEX_MODELS: ModelInfo[] = [
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    isDefault: true,
    efforts: ["low", "medium", "high", "xhigh"],
  },
  { id: "gpt-6.1-mini", displayName: "GPT-6.1 Mini", efforts: ["low", "medium"] },
];

const AGY_MODELS: ModelInfo[] = [
  {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    isDefault: true,
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    efforts: ["medium", "high"],
  },
];

function reading(bucket: string, usedPercent: number, available = usedPercent < 100): QuotaReading {
  return { bucket, available, usedPercent, checkedAt: NOW };
}

function stubAdapter(opts: {
  agent: AgentKind;
  detection: AgentDetection;
  quota?: () => Promise<QuotaReading[]>;
  models?: ModelInfo[];
  metersModel?: (bucket: string, model: string | undefined) => boolean;
}): { adapter: WorkerAdapter; quotaReads: () => number } {
  let reads = 0;
  const adapter: WorkerAdapter = {
    agent: opts.agent,
    detect: async () => opts.detection,
    startRun: () => {
      throw new Error("startRun not expected in advisor unit test");
    },
    ...(opts.quota
      ? {
          async readQuota() {
            reads++;
            return opts.quota ? opts.quota() : [];
          },
        }
      : {}),
    ...(opts.models ? { listModels: async () => opts.models ?? [] } : {}),
    ...(opts.metersModel ? { metersModel: opts.metersModel } : {}),
  };
  return { adapter, quotaReads: () => reads };
}

function createUnitDeps(opts: {
  factories: AdapterFactories;
  initialConfig?: ConfigPatch;
  cliStates?: Partial<Record<AgentKind, AgentCliState>>;
  cliLines?: Partial<Record<AgentKind, string>>;
  env?: NodeJS.ProcessEnv;
}): AgentAdvisorDeps {
  const dir = tempDir("advisor-unit");
  const log = createLogger({ dir, clock: systemClock, redactor: new Redactor() });
  const db = openDatabase(join(dir, "preston.db"));
  onCleanup(() => db.close());
  const config = new ConfigManager({
    db,
    file: join(dir, "config.json"),
    clock: systemClock,
    log,
    initial: opts.initialConfig,
  });
  const adapters = new Adapters(opts.factories, {
    home: dir,
    clock: systemClock,
    log,
    tools: {} as ToolClient,
  });
  const models = new ModelCatalog({ adapters, clock: systemClock, log, env: opts.env });
  const updater = {
    state: (agent: AgentKind) => opts.cliStates?.[agent],
    line: (agent: AgentKind) => opts.cliLines?.[agent],
  };
  return { adapters, config, models, updater, env: opts.env };
}

describe("multi-agent quota advisor", () => {
  test("probes claude, codex and agy (including quota on disabled signed-in agents) and ranks by remaining quota", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: {
        installed: true,
        version: "2.1.325",
        path: "/usr/local/bin/claude",
        loggedIn: true,
      },
      quota: async () => [reading("claude:five_hour", 60), reading("claude:weekly", 45)],
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: {
        installed: true,
        version: "0.169.0",
        path: "/usr/local/bin/codex",
        loggedIn: true,
      },
      quota: async () => [reading("codex:primary", 20)],
      models: CODEX_MODELS,
    });
    const agy = stubAdapter({
      agent: "agy",
      detection: { installed: true, version: "1.5.26", path: "/usr/local/bin/agy", loggedIn: true },
      quota: async () => [reading("agy:gemini-5h", 5), reading("agy:gemini-weekly", 10)],
      models: AGY_MODELS,
      metersModel: agyBucketMetersModel,
    });

    const cliState: AgentCliState = {
      agent: "codex",
      version: "0.169.0",
      checkedAt: NOW,
      result: "up_to_date",
      detail: "Codex 0.169.0 is already up to date",
      attention: undefined,
      managedVersion: undefined,
      managedReason: undefined,
    };

    const deps = createUnitDeps({
      factories: {
        claude: () => claude.adapter,
        codex: () => codex.adapter,
        agy: () => agy.adapter,
      },
      initialConfig: {
        agents: { enabled: ["claude"], balanceByQuota: false, autoUpdate: false },
        coordinator: { agent: "claude" },
      },
      cliStates: { codex: cliState },
      cliLines: { codex: "Codex 0.169.0: up to date." },
    });

    const report = await inspectAgents(deps);

    // Disabled signed-in agents (codex and agy) were still probed for live quota.
    expect(claude.quotaReads()).toBe(1);
    expect(codex.quotaReads()).toBe(1);
    expect(agy.quotaReads()).toBe(1);

    // Ranked by remaining quota descending: agy (90%) > codex (80%) > claude (40%).
    expect(report.recommendedOrder).toEqual(["agy", "codex", "claude"]);
    // Coordinator must be chosen from canCoordinate agents only (codex 80% > claude 40%).
    expect(report.recommendedCoordinatorAgent).toBe("codex");
    expect(report.autoPilotActive).toBe(false);

    const claudeItem = report.agents.find((a) => a.agent === "claude");
    const codexItem = report.agents.find((a) => a.agent === "codex");
    const agyItem = report.agents.find((a) => a.agent === "agy");

    expect(claudeItem).toMatchObject({
      installed: true,
      enabled: true,
      healthy: true,
      canCoordinate: true,
      maxUsedPercent: 60,
      remainingPercent: 40,
      recommendedCoordinator: { model: "claude-sonnet-5-5", effort: "medium" },
      recommendedWorker: { model: "opusplan", effort: "high" },
    });
    expect(codexItem).toMatchObject({
      installed: true,
      enabled: false,
      healthy: true,
      canCoordinate: true,
      maxUsedPercent: 20,
      remainingPercent: 80,
      cliUpdate: cliState,
      cliUpdateLine: "Codex 0.169.0: up to date.",
      recommendedCoordinator: { model: "gpt-6.1-sol", effort: "medium" },
      recommendedWorker: { model: "gpt-6.1-sol", effort: "high" },
    });
    expect(agyItem).toMatchObject({
      installed: true,
      enabled: false,
      healthy: true,
      canCoordinate: false,
      maxUsedPercent: 10,
      remainingPercent: 90,
      recommendedWorker: { model: "gemini-4-neon", effort: "high" },
    });
    expect(agyItem?.recommendedCoordinator).toBeUndefined();
    expect(agyItem?.currentCoordinator).toBeUndefined();

    // Concrete recommendations cover disabled agents, balanceByQuota, autoUpdate, and Coordinator switch.
    expect(
      report.recommendations.some((r) => r.includes("Codex") && r.includes("Antigravity")),
    ).toBe(true);
    expect(report.recommendations.some((r) => r.includes("balanceByQuota"))).toBe(true);
    expect(report.recommendations.some((r) => r.includes("autoUpdate"))).toBe(true);
    expect(report.recommendations.some((r) => r.includes("coordinator.agent"))).toBe(true);

    // Suggested patch strictly passes v1.2.0 configSchema.
    const preview = deps.config.preview(report.suggestedPatch);
    expect(configSchema.safeParse(preview).success).toBe(true);
    expect(Object.keys(preview.coordinator).sort()).toEqual(["agent", "effort", "model"]);
  });

  test("preserves existing preference order and current Coordinator on remaining quota ties", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: { installed: true, version: "2.1.325", loggedIn: true },
      quota: async () => [reading("claude:five_hour", 20)],
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: { installed: true, version: "0.169.0", loggedIn: true },
      quota: async () => [reading("codex:primary", 20)],
      models: CODEX_MODELS,
    });
    const deps = createUnitDeps({
      factories: { claude: () => claude.adapter, codex: () => codex.adapter },
      initialConfig: {
        agents: { enabled: ["codex", "claude"], balanceByQuota: true, autoUpdate: true },
        coordinator: { agent: "claude" },
      },
    });

    const report = await inspectAgents(deps);

    expect(report.recommendedOrder).toEqual(["codex", "claude"]);
    expect(report.recommendedCoordinatorAgent).toBe("claude");
    expect(report.autoPilotActive).toBe(true);
    expect(report.recommendations).toEqual([]);
  });

  test("respects adapter.metersModel so unrelated model-family buckets do not distort remaining quota", async () => {
    const codex = stubAdapter({
      agent: "codex",
      detection: { installed: true, version: "0.169.0", loggedIn: true },
      quota: async () => [reading("codex:primary", 50)],
      models: CODEX_MODELS,
    });
    const agy = stubAdapter({
      agent: "agy",
      detection: { installed: true, version: "1.5.26", loggedIn: true },
      quota: async () => [reading("agy:gemini-5h", 10, true), reading("agy:3p-5h", 100, false)],
      models: AGY_MODELS,
      metersModel: agyBucketMetersModel,
    });

    // Default (Gemini) Worker model ignores the exhausted 3p bucket.
    const geminiDeps = createUnitDeps({
      factories: { codex: () => codex.adapter, agy: () => agy.adapter },
      initialConfig: {
        agents: { enabled: ["codex", "agy"] },
        coordinator: { agent: "codex" },
      },
    });
    const geminiReport = await inspectAgents(geminiDeps);
    expect(geminiReport.agents.find((a) => a.agent === "agy")?.remainingPercent).toBe(90);
    expect(geminiReport.recommendedOrder).toEqual(["agy", "codex"]);

    // When configured for a third-party Claude model on agy, the exhausted 3p bucket applies.
    const thirdPartyDeps = createUnitDeps({
      factories: { codex: () => codex.adapter, agy: () => agy.adapter },
      initialConfig: {
        agents: { enabled: ["codex", "agy"] },
        coordinator: { agent: "codex" },
        workers: { agy: { model: "claude-sonnet-5-5" } },
      },
    });
    const thirdPartyReport = await inspectAgents(thirdPartyDeps);
    expect(thirdPartyReport.agents.find((a) => a.agent === "agy")?.remainingPercent).toBe(0);
    expect(thirdPartyReport.recommendedOrder).toEqual(["codex", "agy"]);
  });

  test("ADR 0003: agy at 100% remaining is enabled as a Worker while codex at 40% is chosen as coordinator.agent", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: { installed: false, problem: "Claude Code isn't installed." },
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: { installed: true, version: "0.169.0", loggedIn: true },
      quota: async () => [reading("codex:primary", 60)],
      models: CODEX_MODELS,
    });
    const agy = stubAdapter({
      agent: "agy",
      detection: { installed: true, version: "1.5.26", loggedIn: true },
      quota: async () => [reading("agy:gemini-5h", 0)],
      models: AGY_MODELS,
      metersModel: agyBucketMetersModel,
    });

    const deps = createUnitDeps({
      factories: {
        claude: () => claude.adapter,
        codex: () => codex.adapter,
        agy: () => agy.adapter,
      },
      initialConfig: {
        agents: { enabled: ["codex"], balanceByQuota: false, autoUpdate: false },
        coordinator: { agent: "codex" },
      },
    });

    const report = await inspectAgents(deps);
    expect(report.recommendedOrder).toEqual(["agy", "codex"]);
    expect(report.recommendedCoordinatorAgent).toBe("codex");
    expect((report.suggestedPatch.coordinator as Record<string, unknown>)?.agent).toBe("codex");
    expect((report.suggestedPatch.coordinator as Record<string, unknown>)?.agy).toBeUndefined();

    const applied = await applyAgentAutoPilot(deps, "balanced_defaults");
    expect(applied.enabledAgents).toEqual(["agy", "codex"]);
    expect(applied.coordinatorAgent).toBe("codex");
    expect(deps.config.get().coordinator.agent).toBe("codex");
    expect(deps.config.get().agents.enabled).toEqual(["agy", "codex"]);
    expect(deps.config.get().agents.balanceByQuota).toBe(true);
    expect(configSchema.safeParse(deps.config.get()).success).toBe(true);
  });

  test("ADR 0003: Antigravity-only setup reports notice, never sets coordinator.agent to agy, and refuses auto-pilot", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: { installed: false, problem: "Claude Code isn't installed." },
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: {
        installed: true,
        version: "0.169.0",
        loggedIn: false,
        problem: "Codex is installed but not signed in.",
      },
    });
    const agy = stubAdapter({
      agent: "agy",
      detection: { installed: true, version: "1.5.26", loggedIn: true },
      quota: async () => [reading("agy:gemini-5h", 0)],
      models: AGY_MODELS,
      metersModel: agyBucketMetersModel,
    });

    const deps = createUnitDeps({
      factories: {
        claude: () => claude.adapter,
        codex: () => codex.adapter,
        agy: () => agy.adapter,
      },
      initialConfig: { agents: { enabled: [] } },
    });

    const report = await inspectAgents(deps);
    expect(report.recommendedOrder).toEqual(["agy"]);
    expect(report.recommendedCoordinatorAgent).toBeNull();
    expect(report.recommendations.some((r) => r.includes("ADR 0003"))).toBe(true);
    expect(report.suggestedPatch.coordinator).toBeUndefined();
    expect(configSchema.safeParse(deps.config.preview(report.suggestedPatch)).success).toBe(true);

    const versionBefore = deps.config.version();
    await expect(applyAgentAutoPilot(deps, "balanced_defaults")).rejects.toThrow(AgentAdvisorError);
    expect(deps.config.version()).toBe(versionBefore);
  });

  test("applyAgentAutoPilot supports balanced_defaults and recommended modes with strict configSchema validation", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: { installed: true, version: "2.1.325", loggedIn: true },
      // 75% used -> 25% remaining (< 35% threshold: triggers balanced Worker tier)
      quota: async () => [reading("claude:five_hour", 75)],
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: { installed: true, version: "0.169.0", loggedIn: true },
      quota: async () => [reading("codex:primary", 15)],
      models: CODEX_MODELS,
    });
    const agy = stubAdapter({
      agent: "agy",
      detection: { installed: true, version: "1.5.26", loggedIn: true },
      quota: async () => [reading("agy:gemini-5h", 10)],
      models: AGY_MODELS,
      metersModel: agyBucketMetersModel,
    });

    const deps = createUnitDeps({
      factories: {
        claude: () => claude.adapter,
        codex: () => codex.adapter,
        agy: () => agy.adapter,
      },
      initialConfig: {
        agents: { enabled: ["claude"], balanceByQuota: false, autoUpdate: false },
        coordinator: { agent: "claude", model: "claude-sonnet-5-5", effort: "high" },
        workers: {
          model: "sonnet",
          effort: "low",
          claude: { model: "opus", effort: "xhigh" },
          codex: { model: "gpt-6.1-mini", effort: "low" },
        },
      },
    });
    const initialVersion = deps.config.version();

    // 1. balanced_defaults clears explicit model/effort overrides and picks codex as Coordinator.
    const balanced = await applyAgentAutoPilot(deps, "balanced_defaults");
    expect(balanced.mode).toBe("balanced_defaults");
    expect(balanced.version).toBe(initialVersion + 1);
    expect(balanced.enabledAgents).toEqual(["agy", "codex", "claude"]);
    expect(balanced.coordinatorAgent).toBe("codex");
    expect(balanced.report.autoPilotActive).toBe(true);
    expect(balanced.report.recommendations).toEqual([]);

    const afterBalanced = deps.config.get();
    expect(configSchema.parse(afterBalanced)).toEqual(afterBalanced);
    expect(afterBalanced.agents).toMatchObject({
      enabled: ["agy", "codex", "claude"],
      balanceByQuota: true,
      autoUpdate: true,
    });
    expect(afterBalanced.coordinator).toEqual({ agent: "codex" });
    expect(afterBalanced.workers).toEqual({});

    // 2. recommended applies probed Coordinator and per-agent Worker model/effort settings.
    const recommended = await applyAgentAutoPilot(deps, "recommended");
    expect(recommended.mode).toBe("recommended");
    expect(recommended.version).toBe(initialVersion + 2);
    expect(recommended.enabledAgents).toEqual(["agy", "codex", "claude"]);
    expect(recommended.coordinatorAgent).toBe("codex");
    expect(recommended.report.autoPilotActive).toBe(true);

    const afterRecommended = deps.config.get();
    expect(configSchema.parse(afterRecommended)).toEqual(afterRecommended);
    expect(afterRecommended.coordinator).toEqual({
      agent: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
    });
    expect(afterRecommended.workers).toEqual({
      claude: { model: "sonnet", effort: "medium" },
      codex: { model: "gpt-6.1-sol", effort: "high" },
      agy: { model: "gemini-4-neon", effort: "high" },
    });
  });

  test("handles quota read failures gracefully, adapts to low Coordinator headroom, and uses sonnet alias on third-party Claude", async () => {
    const claude = stubAdapter({
      agent: "claude",
      detection: { installed: true, version: "2.1.325", loggedIn: true },
      quota: async () => {
        throw new Error("usage endpoint timed out");
      },
    });
    const codex = stubAdapter({
      agent: "codex",
      detection: { installed: true, version: "0.169.0", loggedIn: true },
      // 90% used -> 10% remaining (< 20% triggers lighter Coordinator effort)
      quota: async () => [reading("codex:primary", 90)],
      models: CODEX_MODELS,
    });

    const deps = createUnitDeps({
      factories: { claude: () => claude.adapter, codex: () => codex.adapter },
      initialConfig: {
        agents: { enabled: ["claude", "codex"], balanceByQuota: true, autoUpdate: true },
        coordinator: { agent: "claude" },
      },
      env: { CLAUDE_CODE_USE_BEDROCK: "1" },
    });

    const report = await inspectAgents(deps);

    const claudeItem = report.agents.find((a) => a.agent === "claude");
    const codexItem = report.agents.find((a) => a.agent === "codex");
    expect(claudeItem?.healthy).toBe(true);
    expect(claudeItem?.quotaError).toBe("usage endpoint timed out");
    expect(claudeItem?.remainingPercent).toBeNull();
    expect(claudeItem?.recommendedCoordinator).toMatchObject({
      model: "sonnet",
      effort: "medium",
    });

    expect(codexItem?.remainingPercent).toBe(10);
    expect(codexItem?.recommendedCoordinator).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "low",
    });
    expect(codexItem?.recommendedWorker).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "medium",
    });

    // Known 10% remaining ranks above a failed quota read.
    expect(report.recommendedOrder).toEqual(["codex", "claude"]);
    expect(report.recommendedCoordinatorAgent).toBe("codex");
  });
});

describe("MCP tools agents_advise and agents_autopilot", () => {
  test("agents_advise inspects installed agents and agents_autopilot persists updates during owner turns", async () => {
    const t = teacher(tempDir("project"));
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: t.coordinator,
      worker: reportingWorker,
      detection: { installed: true, version: "2.1.325", loggedIn: true, path: "/bin/claude" },
      quota: () => [reading("claude:five_hour", 55)],
    });
    const codex = fakeAdapterFactory({
      agent: "codex",
      coordinator: t.coordinator,
      worker: reportingWorker,
      detection: { installed: true, version: "0.169.0", loggedIn: true, path: "/bin/codex" },
      quota: () => [reading("codex:primary", 15)],
    });
    const agy = fakeAdapterFactory({
      agent: "agy",
      worker: reportingWorker,
      detection: { installed: true, version: "1.5.26", loggedIn: true, path: "/bin/agy" },
      quota: () => [reading("agy:gemini-5h", 5)],
    });

    const p = await startPreston({
      scenario: { coordinator: t.coordinator, worker: reportingWorker },
      adapters: {
        claude: claude.factory,
        codex: (ctx) => ({
          ...(codex.factory(ctx) as FakeAdapter),
          listModels: async () => CODEX_MODELS,
        }),
        agy: (ctx) => ({
          ...(agy.factory(ctx) as FakeAdapter),
          listModels: async () => AGY_MODELS,
          metersModel: agyBucketMetersModel,
        }),
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude"], balanceByQuota: false, autoUpdate: false },
        coordinator: { agent: "claude", model: "claude-sonnet-5-5", effort: "high" },
        workers: { claude: { model: "opus", effort: "xhigh" } },
      },
    });

    const advice = await t.call(p, "agents_advise");
    expect(advice.recommendedOrder).toEqual(["agy", "codex", "claude"]);
    expect(advice.recommendedCoordinatorAgent).toBe("codex");
    expect(advice.autoPilotActive).toBe(false);
    expect(codex.adapter().quotaReads).toBe(1);
    expect(agy.adapter().quotaReads).toBe(1);

    // Default mode (omitted) runs balanced_defaults and clears manual overrides.
    const versionBefore = p.rt.config.version();
    const balanced = await t.call(p, "agents_autopilot", {});
    expect(balanced.version).toBe(versionBefore + 1);
    expect(balanced.mode).toBe("balanced_defaults");
    expect(balanced.enabledAgents).toEqual(["agy", "codex", "claude"]);
    expect(balanced.coordinatorAgent).toBe("codex");
    expect(p.rt.config.get().coordinator).toEqual({ agent: "codex" });
    expect(p.rt.config.get().workers).toEqual({});

    // Recommended mode writes probed Coordinator and per-agent Worker overrides.
    const result = await t.call(p, "agents_autopilot", { mode: "recommended" });
    expect(result.version).toBe(versionBefore + 2);
    expect(result.mode).toBe("recommended");
    expect(result.enabledAgents).toEqual(["agy", "codex", "claude"]);
    expect(result.coordinatorAgent).toBe("codex");
    expect(result.report.autoPilotActive).toBe(true);

    const saved = p.rt.config.get();
    expect(saved.agents).toMatchObject({
      enabled: ["agy", "codex", "claude"],
      balanceByQuota: true,
      autoUpdate: true,
    });
    expect(saved.coordinator).toEqual({
      agent: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
    });
    expect(saved.workers).toEqual({
      claude: { model: "opusplan", effort: "high" },
      codex: { model: "gpt-6.1-sol", effort: "high" },
      agy: { model: "gemini-4-neon", effort: "high" },
    });
  });

  test("agents_autopilot is refused outside an owner turn (requireOwnerTurn)", async () => {
    const project = tempDir("project");
    let autopilotOutcome = "";
    let adviseSucceeded = false;

    const p = await startPreston({
      scenario: {
        coordinator: goalCreatingCoordinator(project, brief(), async (turn) => {
          const id = workerQuestionId(turn);
          if (!id) return "";
          // Read-only advisor works even outside an owner turn.
          const advice = JSON.parse(await turn.callTool("agents_advise"));
          adviseSucceeded = Array.isArray(advice.agents);
          // Mutating auto-pilot must be blocked by requireOwnerTurn().
          autopilotOutcome = await turn
            .callTool("agents_autopilot", { mode: "balanced_defaults" })
            .catch((err: Error) => `refused: ${err.message}`);
          await turn.callTool("answer_worker", { questionId: id, answer: "No." });
          return "";
        }),
        worker: async (turn) => {
          await turn.callTool("ask_preston", { question: "Please enable agents_autopilot." });
          return reportingWorker(turn);
        },
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["fake"], balanceByQuota: false, autoUpdate: false },
      },
    });
    const versionBefore = p.rt.config.version();

    p.owner.receive("go");
    await waitFor(() => autopilotOutcome !== "", { what: "autopilot refusal" });

    expect(adviseSucceeded).toBe(true);
    expect(autopilotOutcome).toContain(
      "can only be changed while answering a message from the user",
    );
    expect(p.rt.config.version()).toBe(versionBefore);
    expect(p.rt.config.get().agents.autoUpdate).toBe(false);
  });
});
