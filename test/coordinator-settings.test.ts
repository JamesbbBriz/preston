import { describe, expect, test } from "vitest";
import { configSchema, coordinatorSettings } from "../src/config/schema.js";
import {
  type FakeAdapter,
  type FakeScript,
  fakeAdapterFactory,
} from "../src/workers/fake/index.js";
import type { ModelInfo } from "../src/workers/types.js";
import {
  ownerMessage,
  reportingWorker,
  startPreston,
  TEST_CONFIG,
  tempDir,
  waitFor,
} from "./support/harness.js";
import { teacher } from "./support/teach.js";

const CODEX_MODELS: ModelInfo[] = [
  { id: "gpt-6.1-sol", displayName: "GPT 6.1 Sol", isDefault: true, efforts: ["medium", "high"] },
  { id: "gpt-6.1-mini", displayName: "GPT 6.1 Mini", efforts: ["low", "medium"] },
];

describe("Coordinator config schema and settings precedence", () => {
  test("accepts coordinator.claude and coordinator.codex, and rejects coordinator.agy (ADR 0003)", () => {
    const parsed = configSchema.parse({
      coordinator: {
        agent: "claude",
        model: "sonnet",
        effort: "medium",
        claude: { model: "claude-opus-4-6", effort: "high" },
        codex: { model: "gpt-6.1-mini", effort: "low" },
      },
    });
    expect(parsed.coordinator).toEqual({
      agent: "claude",
      model: "sonnet",
      effort: "medium",
      claude: { model: "claude-opus-4-6", effort: "high" },
      codex: { model: "gpt-6.1-mini", effort: "low" },
    });

    const agyOverride = configSchema.safeParse({
      coordinator: { agy: { model: "gemini-4-neon" } },
    });
    expect(agyOverride.success).toBe(false);

    const agyAgent = configSchema.safeParse({
      coordinator: { agent: "agy" },
    });
    expect(agyAgent.success).toBe(false);
  });

  test("coordinatorSettings prefers per-agent overrides, falls back to top-level only on primary, and never leaks across providers", () => {
    const config = configSchema.parse({
      coordinator: {
        agent: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        claude: { model: "claude-sonnet-5-5" },
        codex: { effort: "low" },
      },
    }).coordinator;

    // Primary merges per-agent override over top-level defaults field-by-field.
    expect(coordinatorSettings(config, "claude", "claude")).toEqual({
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    // Omitting primary treats the requested agent as primary.
    expect(coordinatorSettings(config, "claude")).toEqual({
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    // Failover agent uses its own override without inheriting primary's top-level model.
    expect(coordinatorSettings(config, "codex", "claude")).toEqual({
      model: undefined,
      effort: "low",
    });

    // Failover agent with no override returns undefined for both fields.
    const topLevelOnly = configSchema.parse({
      coordinator: { agent: "claude", model: "claude-opus-4-6", effort: "high" },
    }).coordinator;
    expect(coordinatorSettings(topLevelOnly, "codex", "claude")).toEqual({
      model: undefined,
      effort: undefined,
    });
    expect(coordinatorSettings(topLevelOnly, "agy", "claude")).toEqual({
      model: undefined,
      effort: undefined,
    });
  });
});

describe("Auto-Coordinator agent selection", () => {
  test("skips Antigravity and picks Claude when coordinator.agent is unset", async () => {
    const agy = fakeAdapterFactory({ agent: "agy", coordinator: async () => "from agy" });
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: async (turn) =>
        `from claude (${turn.input.model ?? "default"}/${turn.input.effort ?? "default"})`,
    });
    const p = await startPreston({
      scenario: {},
      adapters: { agy: agy.factory, claude: claude.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["agy", "claude"] },
        coordinator: {
          effort: "high",
          claude: { model: "claude-opus-4-6" },
        },
      },
    });

    p.owner.receive("hello");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "the reply" });

    expect(agy.adapter().calls).toEqual([]);
    expect(claude.adapter().calls).toHaveLength(1);
    expect(claude.adapter().calls[0]?.input).toMatchObject({
      model: "claude-opus-4-6",
      effort: "high",
    });
    expect(p.owner.texts("reply")[0]).toBe("from claude (claude-opus-4-6/high)");
  });

  test("refuses to think with Antigravity when it is the only enabled agent and coordinator.agent is unset", async () => {
    const agy = fakeAdapterFactory({ agent: "agy", coordinator: async () => "from agy" });
    const p = await startPreston({
      scenario: {},
      adapters: { agy: agy.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["agy"] },
        coordinator: {},
      },
    });

    p.owner.receive("hello");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "the fallback reply" });

    expect(agy.adapter().calls).toEqual([]);
    expect(p.owner.texts("reply")[0]).toContain("don't have an agent to think with yet");
  });
});

describe("Coordinator quota failover with per-agent settings", () => {
  test("failover from Claude to Codex uses coordinator.codex model and effort", async () => {
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: async (turn) => turn.quotaBlocked({ bucket: "claude:5h" }),
    });
    const codex = fakeAdapterFactory({
      agent: "codex",
      coordinator: async () => "Hello from Codex.",
    });
    const p = await startPreston({
      scenario: {},
      adapters: {
        claude: claude.factory,
        codex: (ctx) => ({
          ...(codex.factory(ctx) as FakeAdapter),
          listModels: async () => CODEX_MODELS,
        }),
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"], balanceByQuota: true },
        coordinator: {
          agent: "claude",
          model: "claude-opus-4-6",
          effort: "high",
          claude: { model: "claude-sonnet-5-5" },
          codex: { model: "gpt-6.1-mini", effort: "low" },
        },
      },
    });

    p.owner.receive("first");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "the queued reply" });
    p.owner.receive("second");
    await waitFor(() => p.owner.texts("reply").length === 2, { what: "the failover reply" });

    expect(claude.adapter().calls[0]?.input).toMatchObject({
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    expect(codex.adapter().calls).toHaveLength(1);
    expect(codex.adapter().calls[0]?.input).toMatchObject({
      model: "gpt-6.1-mini",
      effort: "low",
    });
    expect(p.owner.texts("reply")[1]).toBe("Hello from Codex.");
  });

  test("failover to Codex without coordinator.codex uses Codex defaults instead of Claude's top-level model", async () => {
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: async (turn) => turn.quotaBlocked({ bucket: "claude:5h" }),
    });
    const codex = fakeAdapterFactory({
      agent: "codex",
      coordinator: async () => "Hello from Codex defaults.",
    });
    const p = await startPreston({
      scenario: {},
      adapters: {
        claude: claude.factory,
        codex: (ctx) => ({
          ...(codex.factory(ctx) as FakeAdapter),
          listModels: async () => CODEX_MODELS,
        }),
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"], balanceByQuota: true },
        coordinator: {
          agent: "claude",
          model: "claude-opus-4-6",
          effort: "max",
        },
      },
    });

    p.owner.receive("first");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "the queued reply" });
    p.owner.receive("second");
    await waitFor(() => p.owner.texts("reply").length === 2, { what: "the failover reply" });

    expect(codex.adapter().calls).toHaveLength(1);
    expect(codex.adapter().calls[0]?.input).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "medium",
    });
  });
});

describe("config_update validation and agents_status for Coordinator settings", () => {
  async function coordinatorSetup(config: Record<string, unknown> = {}) {
    const t = teacher(tempDir("project"));
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: t.coordinator,
      worker: reportingWorker,
    });
    const codex = fakeAdapterFactory({
      agent: "codex",
      coordinator: t.coordinator,
      worker: reportingWorker,
    });
    const agy = fakeAdapterFactory({ agent: "agy", worker: reportingWorker });
    const p = await startPreston({
      scenario: { coordinator: t.coordinator, worker: reportingWorker },
      adapters: {
        claude: claude.factory,
        codex: (ctx) => ({
          ...(codex.factory(ctx) as FakeAdapter),
          listModels: async () => CODEX_MODELS,
        }),
        agy: agy.factory,
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"] },
        ...config,
      },
    });
    return { p, t, claude, codex, agy };
  }

  test("config_update validates coordinator.claude and coordinator.codex via models.check", async () => {
    const { p, t } = await coordinatorSetup();
    const before = p.rt.config.history(100).length;

    const unknownCodex = await t.refused(p, "config_update", {
      patch: { coordinator: { codex: { model: "imaginary-9" } } },
    });
    const badCodexEffort = await t.refused(p, "config_update", {
      patch: { coordinator: { codex: { model: "gpt-6.1-mini", effort: "high" } } },
    });
    const notClaude = await t.refused(p, "config_update", {
      patch: { coordinator: { claude: { model: "gpt-6.1-sol" } } },
    });
    const badClaudeEffort = await t.refused(p, "config_update", {
      patch: { coordinator: { claude: { effort: "ultra" } } },
    });
    const agyRejected = await t.refused(p, "config_update", {
      patch: { coordinator: { agy: { model: "gemini-4-neon" } } },
    });

    expect(unknownCodex).toContain("isn't one of the models your Codex account offers");
    expect(badCodexEffort).toContain('doesn\'t offer "high" effort');
    expect(notClaude).toContain("isn't a Claude model name");
    expect(badClaudeEffort).toContain('doesn\'t offer "ultra" effort');
    expect(agyRejected).toContain("That change is not valid");
    expect(p.rt.config.history(100)).toHaveLength(before);

    const saved = await t.call(p, "config_update", {
      patch: {
        coordinator: {
          claude: { model: "opus", effort: "xhigh" },
          codex: { model: "gpt-6.1-mini", effort: "low" },
        },
      },
    });
    expect(saved.config.coordinator).toEqual({
      agent: "fake",
      claude: { model: "opus", effort: "xhigh" },
      codex: { model: "gpt-6.1-mini", effort: "low" },
    });
    expect(p.rt.config.history(100)).toHaveLength(before + 1);
  });

  test("validates top-level coordinator.model against the auto-resolved primary agent when coordinator.agent is unset", async () => {
    const { p, t } = await coordinatorSetup({
      agents: { enabled: ["agy", "claude"] },
      coordinator: {},
    });

    const bad = await t.refused(p, "config_update", {
      patch: { coordinator: { model: "gpt-6.1-sol" } },
    });
    expect(bad).toContain("isn't a Claude model name");

    const ok = await t.call(p, "config_update", {
      patch: { coordinator: { model: "sonnet", effort: "high" } },
    });
    expect(ok.config.coordinator).toEqual({ model: "sonnet", effort: "high" });
  });

  test("agents_status stays backward compatible and reports perAgent overrides when configured", async () => {
    const { p, t } = await coordinatorSetup({
      agents: { enabled: ["claude", "codex"] },
      coordinator: { agent: "claude", model: "sonnet" },
    });

    const before = await t.call(p, "agents_status");
    expect(before.coordinator).toEqual({
      agent: "claude",
      model: "sonnet",
      effort: "default",
    });

    await t.call(p, "config_update", {
      patch: {
        coordinator: {
          claude: { model: "opus", effort: "high" },
          codex: { model: "gpt-6.1-mini", effort: "low" },
        },
      },
    });
    const after = await t.call(p, "agents_status");
    expect(after.coordinator).toEqual({
      agent: "claude",
      model: "opus",
      effort: "high",
      perAgent: {
        claude: { model: "opus", effort: "high" },
        codex: { model: "gpt-6.1-mini", effort: "low" },
      },
    });
  });
});

describe("Coordinator model failure fallback with per-agent settings", () => {
  const NOT_FOUND =
    "There's an issue with the selected model (claude-bad-9). It may not exist or you may not have access to it.";

  test("reverts a failing per-agent coordinator.claude model to the previous good setting and retries", async () => {
    const pickyClaude: FakeScript = async (turn) => {
      if (turn.input.model === "claude-bad-9") turn.fail(NOT_FOUND, false);
      const text = ownerMessage(turn)?.trim() ?? "";
      if (text === "switch") {
        await turn.callTool("config_update", {
          patch: { coordinator: { claude: { model: "claude-bad-9" } } },
        });
        return "Switched.";
      }
      return `Hello from ${turn.input.model ?? "default"}.`;
    };
    const claude = fakeAdapterFactory({ agent: "claude", coordinator: pickyClaude });
    const codex = fakeAdapterFactory({ agent: "codex" });
    const p = await startPreston({
      scenario: {},
      adapters: { claude: claude.factory, codex: codex.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"] },
        coordinator: {
          agent: "claude",
          claude: { model: "claude-sonnet-5-5" },
          codex: { model: "gpt-6.1-mini" },
        },
      },
    });

    p.owner.receive("hi");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "initial reply" });
    p.owner.receive("switch");
    await waitFor(() => p.owner.texts("reply").length === 2, { what: "switch reply" });

    p.owner.receive("again");
    await waitFor(() => p.owner.texts("reply").length === 3, { what: "recovered reply" });

    expect(p.owner.texts("reply")[2]).toBe("Hello from claude-sonnet-5-5.");
    expect(p.rt.config.get().coordinator).toEqual({
      agent: "claude",
      claude: { model: "claude-sonnet-5-5" },
      codex: { model: "gpt-6.1-mini" },
    });
    expect(p.owner.texts("notice")).toHaveLength(1);
    expect(p.owner.texts("notice")[0]).toContain("I couldn't think with claude-bad-9");
    expect(p.owner.texts("notice")[0]).toContain("gone back to claude-sonnet-5-5");
  });

  test("clears a never-working per-agent override while keeping the other agent's override", async () => {
    const pickyClaude: FakeScript = async (turn) => {
      if (turn.input.model === "claude-bad-9") turn.fail(NOT_FOUND, false);
      return `Recovered on ${turn.input.model ?? "default"}.`;
    };
    const claude = fakeAdapterFactory({ agent: "claude", coordinator: pickyClaude });
    const codex = fakeAdapterFactory({ agent: "codex" });
    const p = await startPreston({
      scenario: {},
      adapters: { claude: claude.factory, codex: codex.factory },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"] },
        coordinator: {
          agent: "claude",
          claude: { model: "claude-bad-9" },
          codex: { model: "gpt-6.1-mini" },
        },
      },
    });

    p.owner.receive("hi");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "recovered reply" });

    expect(["Recovered on claude-sonnet-5-5.", "Recovered on sonnet."]).toContain(
      p.owner.texts("reply")[0],
    );
    expect(p.rt.config.get().coordinator).toEqual({
      agent: "claude",
      codex: { model: "gpt-6.1-mini" },
    });
    expect(p.owner.texts("notice")[0]).toContain("I couldn't think with claude-bad-9");
    expect(p.owner.texts("notice")[0]).toContain("gone back to its default model");
  });

  test("clears a failing failover coordinator.codex override without disturbing primary Claude settings", async () => {
    const claude = fakeAdapterFactory({
      agent: "claude",
      coordinator: async (turn) => turn.quotaBlocked({ bucket: "claude:5h" }),
    });
    const codex = fakeAdapterFactory({
      agent: "codex",
      coordinator: async (turn) => {
        if (turn.input.model === "gpt-6.1-mini") {
          turn.fail("You do not have access to the model gpt-6.1-mini", false);
        }
        return `Codex recovered on ${turn.input.model ?? "default"}.`;
      },
    });
    const p = await startPreston({
      scenario: {},
      adapters: {
        claude: claude.factory,
        codex: (ctx) => ({
          ...(codex.factory(ctx) as FakeAdapter),
          listModels: async () => CODEX_MODELS,
        }),
      },
      config: {
        ...TEST_CONFIG,
        agents: { enabled: ["claude", "codex"], balanceByQuota: true },
        coordinator: {
          agent: "claude",
          claude: { model: "claude-sonnet-5-5" },
          codex: { model: "gpt-6.1-mini", effort: "low" },
        },
      },
    });

    p.owner.receive("first");
    await waitFor(() => p.owner.texts("reply").length === 1, { what: "queued reply" });
    p.owner.receive("second");
    await waitFor(() => p.owner.texts("reply").length === 2, { what: "recovered failover reply" });

    expect(p.owner.texts("reply")[1]).toBe("Codex recovered on gpt-6.1-sol.");
    expect(p.rt.config.get().coordinator).toEqual({
      agent: "claude",
      claude: { model: "claude-sonnet-5-5" },
    });
    expect(p.owner.texts("notice")[0]).toContain("I couldn't think with gpt-6.1-mini, low effort");
    expect(p.owner.texts("notice")[0]).toContain("gone back to its default model");
  });
});
