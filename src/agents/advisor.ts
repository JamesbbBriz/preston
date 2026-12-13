import type { ConfigManager, ConfigPatch } from "../config/config.js";
import {
  type Config,
  type CoordinatorAgent,
  canCoordinate,
  workerSettings,
} from "../config/schema.js";
import { errorMessage } from "../log.js";
import { CLAUDE_EFFORTS, COORDINATOR_DEFAULTS, type ModelCatalog } from "../workers/models.js";
import { type Adapters, agentLabel } from "../workers/registry.js";
import type { AgentDetection, AgentKind, ModelInfo, QuotaReading } from "../workers/types.js";
import type { AgentCliState, AgentUpdater } from "./updater.js";

const QUOTA_READ_TIMEOUT_MS = 20_000;
const MODEL_LIST_TIMEOUT_MS = 20_000;
const HIGH_HEADROOM_THRESHOLD = 35;
const LOW_COORDINATOR_HEADROOM_THRESHOLD = 20;
const UNKNOWN_QUOTA_SCORE = 75;
const QUOTA_ERROR_SCORE = 1;

const THIRD_PARTY_CLAUDE = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

type WorkerSettingsAgent = "claude" | "codex" | "agy";

export class AgentAdvisorError extends Error {}

export interface AgentAdvisorDeps {
  adapters: Adapters;
  config: ConfigManager;
  models: ModelCatalog;
  updater: Pick<AgentUpdater, "state" | "line">;
  /** Environment checked for third-party Claude providers (Bedrock, Vertex, Foundry). */
  env?: NodeJS.ProcessEnv;
}

export interface RoleRecommendation {
  model?: string;
  displayName: string;
  effort?: string;
  rationale: string;
}

export interface AgentAdvisorItem {
  agent: AgentKind;
  label: string;
  installed: boolean;
  enabled: boolean;
  healthy: boolean;
  canCoordinate: boolean;
  version?: string;
  path?: string;
  signedIn: boolean | "unknown" | null;
  problem?: string;
  maxUsedPercent: number | null;
  remainingPercent: number | null;
  quota: QuotaReading[];
  quotaError?: string;
  cliUpdate?: AgentCliState;
  cliUpdateLine?: string;
  offeredModels: ModelInfo[];
  modelNote?: string;
  currentCoordinator?: {
    active: boolean;
    model?: string;
    effort?: string;
    isDefault: boolean;
  };
  currentWorker: {
    model?: string;
    effort?: string;
    isDefault: boolean;
  };
  recommendedCoordinator?: RoleRecommendation;
  recommendedWorker: RoleRecommendation;
}

export interface AgentAdvisorReport {
  autoPilotActive: boolean;
  summary: string;
  healthyAgents: AgentKind[];
  recommendedOrder: AgentKind[];
  recommendedCoordinatorAgent: CoordinatorAgent | null;
  recommendations: string[];
  agents: AgentAdvisorItem[];
  suggestedPatch: ConfigPatch;
  current: {
    enabledAgents: AgentKind[];
    coordinatorAgent: CoordinatorAgent | null;
    coordinatorModel?: string;
    coordinatorEffort?: string;
    balanceByQuota: boolean;
    autoUpdate: boolean;
  };
}

export type AutoPilotMode = "balanced_defaults" | "recommended";

export interface AutoPilotResult {
  version: number;
  mode: AutoPilotMode;
  enabledAgents: AgentKind[];
  coordinatorAgent: CoordinatorAgent | null;
  summary: string;
  report: AgentAdvisorReport;
  warnings?: string[];
}

interface AgentProbe {
  agent: AgentKind;
  label: string;
  detection: AgentDetection;
  healthy: boolean;
  quota: QuotaReading[];
  quotaError?: string;
  metersModel?: (bucket: string, model: string | undefined) => boolean;
  offeredModels: ModelInfo[];
  cliUpdate?: AgentCliState;
  cliUpdateLine?: string;
  modelNote?: string;
}

/**
 * Zero-token live probe across installed coding agent CLIs: detects versions, executable paths,
 * sign-in status, live remaining quota (including disabled agents), offered models, and CLI update
 * status, then produces quota-ranked recommendations and a strictly valid v1.2.0 config patch.
 */
export async function inspectAgents(deps: AgentAdvisorDeps): Promise<AgentAdvisorReport> {
  const probes = await probeAgents(deps);
  return buildAdvisorReport(probes, deps.config.get(), deps.env);
}

/**
 * Applies a one-shot multi-agent configuration:
 * - `"balanced_defaults"`: enables all healthy signed-in coding agents ordered by remaining quota,
 *   turns on quota balancing when two or more are ready, enables idle CLI auto-updates, picks the
 *   highest-headroom Coordinator-capable agent (never Antigravity per ADR 0003), and clears
 *   explicit Coordinator/Worker model and effort overrides so each CLI uses its own defaults.
 * - `"recommended"`: same agent enabling, quota balancing, auto-updates, and Coordinator selection,
 *   plus the advisor's probed Coordinator and per-agent Worker model/effort recommendations.
 */
export async function applyAgentAutoPilot(
  deps: AgentAdvisorDeps,
  mode: AutoPilotMode = "balanced_defaults",
): Promise<AutoPilotResult> {
  const probes = await probeAgents(deps);
  const before = buildAdvisorReport(probes, deps.config.get(), deps.env);

  if (before.healthyAgents.length === 0) {
    throw new AgentAdvisorError(
      "No installed and signed-in coding agents are ready to enable. Install and sign in to Claude Code or Codex first.",
    );
  }
  if (!before.recommendedCoordinatorAgent) {
    throw new AgentAdvisorError(
      "Antigravity can only run Workers (ADR 0003); install and sign in to Claude Code or Codex for Preston's Coordinator.",
    );
  }

  const patch: ConfigPatch =
    mode === "recommended"
      ? before.suggestedPatch
      : {
          agents: {
            enabled: before.recommendedOrder,
            balanceByQuota: before.recommendedOrder.length >= 2,
            autoUpdate: true,
          },
          coordinator: {
            agent: before.recommendedCoordinatorAgent,
            model: null,
            effort: null,
          },
          workers: {
            model: null,
            effort: null,
            claude: null,
            codex: null,
            agy: null,
          },
        };

  const next = deps.config.preview(patch);
  const warnings = await validateModelSettings(deps.models, next);
  const reason =
    mode === "balanced_defaults"
      ? "Enable multi-agent auto-pilot (balanced defaults)"
      : "Apply multi-agent advisor model and quota recommendations";
  const updated = deps.config.update(patch, reason);
  const report = buildAdvisorReport(probes, updated.config, deps.env);
  const enabledAgents = updated.config.agents.enabled;
  const coordinatorAgent = updated.config.coordinator.agent ?? null;
  const labels = enabledAgents.map(agentLabel).join(", ");
  const coordLabel = coordinatorAgent ? agentLabel(coordinatorAgent) : "none";

  return {
    version: updated.version,
    mode,
    enabledAgents,
    coordinatorAgent,
    summary:
      mode === "balanced_defaults"
        ? `Applied balanced defaults auto-pilot across ${labels} (Coordinator: ${coordLabel}; quota balancing ${updated.config.agents.balanceByQuota ? "on" : "off"}; CLI auto-updates on).`
        : `Applied recommended model and quota settings across ${labels} (Coordinator: ${coordLabel}; quota balancing ${updated.config.agents.balanceByQuota ? "on" : "off"}; CLI auto-updates on).`,
    report,
    ...(warnings.length ? { warnings } : {}),
  };
}

// ---- Probing --------------------------------------------------------------------------------

async function probeAgents(deps: AgentAdvisorDeps): Promise<AgentProbe[]> {
  const cfg = deps.config.get();
  const detected = await deps.adapters.detectAll();
  const candidates = detected.filter(
    ({ agent }) => agent !== "fake" || cfg.agents.enabled.includes("fake"),
  );

  return Promise.all(
    candidates.map(async ({ agent, label, detection }): Promise<AgentProbe> => {
      const adapter = deps.adapters.get(agent);
      const healthy = detection.installed && detection.loggedIn !== false && !detection.problem;

      const [quotaResult, offered] = await Promise.all([
        healthy && adapter?.readQuota
          ? withTimeout(adapter.readQuota(), QUOTA_READ_TIMEOUT_MS).then(
              (readings): { readings: QuotaReading[]; error?: string } => ({ readings }),
              (err: unknown): { readings: QuotaReading[]; error?: string } => ({
                readings: [],
                error: errorMessage(err),
              }),
            )
          : Promise.resolve<{ readings: QuotaReading[]; error?: string }>({ readings: [] }),
        healthy
          ? withTimeout(deps.models.offered(agent), MODEL_LIST_TIMEOUT_MS).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);

      const cliUpdate = deps.updater.state(agent);
      const cliUpdateLine = deps.updater.line(agent);
      const modelNote = deps.models.note(agent);

      return {
        agent,
        label,
        detection,
        healthy,
        quota: quotaResult.readings,
        ...(quotaResult.error ? { quotaError: quotaResult.error } : {}),
        ...(adapter?.metersModel ? { metersModel: adapter.metersModel } : {}),
        offeredModels: offered ?? [],
        ...(cliUpdate ? { cliUpdate } : {}),
        ...(cliUpdateLine ? { cliUpdateLine } : {}),
        ...(modelNote ? { modelNote } : {}),
      };
    }),
  );
}

// ---- Report synthesis -----------------------------------------------------------------------

function buildAdvisorReport(
  probes: readonly AgentProbe[],
  cfg: Config,
  env?: NodeJS.ProcessEnv,
): AgentAdvisorReport {
  const items = probes.map((probe): AgentAdvisorItem => {
    const enabled = cfg.agents.enabled.includes(probe.agent);
    const coordCapable = canCoordinate(probe.agent);
    const curWork = workerSettings(cfg.workers, probe.agent);
    const usage = computeQuotaUsage(probe.quota, probe.metersModel, curWork.model);
    const coordActive = cfg.coordinator.agent === probe.agent;

    return {
      agent: probe.agent,
      label: probe.label,
      installed: probe.detection.installed,
      enabled,
      healthy: probe.healthy,
      canCoordinate: coordCapable,
      ...(probe.detection.version ? { version: probe.detection.version } : {}),
      ...(probe.detection.path ? { path: probe.detection.path } : {}),
      signedIn: probe.detection.loggedIn ?? null,
      ...(probe.detection.problem ? { problem: probe.detection.problem } : {}),
      maxUsedPercent: usage.maxUsedPercent,
      remainingPercent: usage.remainingPercent,
      quota: probe.quota,
      ...(probe.quotaError ? { quotaError: probe.quotaError } : {}),
      ...(probe.cliUpdate ? { cliUpdate: probe.cliUpdate } : {}),
      ...(probe.cliUpdateLine ? { cliUpdateLine: probe.cliUpdateLine } : {}),
      offeredModels: probe.offeredModels,
      ...(probe.modelNote ? { modelNote: probe.modelNote } : {}),
      ...(coordCapable
        ? {
            currentCoordinator: {
              active: coordActive,
              ...(coordActive && cfg.coordinator.model ? { model: cfg.coordinator.model } : {}),
              ...(coordActive && cfg.coordinator.effort ? { effort: cfg.coordinator.effort } : {}),
              isDefault: !coordActive || (!cfg.coordinator.model && !cfg.coordinator.effort),
            },
            recommendedCoordinator: pickRecommendedCoordinator(
              probe.agent,
              probe.offeredModels,
              usage.remainingPercent,
              env,
            ),
          }
        : {}),
      currentWorker: {
        ...(curWork.model ? { model: curWork.model } : {}),
        ...(curWork.effort ? { effort: curWork.effort } : {}),
        isDefault: !curWork.model && !curWork.effort,
      },
      recommendedWorker: pickRecommendedWorker(
        probe.agent,
        probe.offeredModels,
        probe.quota,
        probe.metersModel,
        usage.remainingPercent,
      ),
    };
  });

  const orderedHealthy = items
    .filter((item) => item.healthy)
    .sort((a, b) => {
      const scoreDiff = quotaScore(b) - quotaScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      return (
        preferenceIndex(a.agent, cfg.agents.enabled) - preferenceIndex(b.agent, cfg.agents.enabled)
      );
    });

  const recommendedOrder = orderedHealthy.map((item) => item.agent);
  const recommendedCoordinatorAgent = pickCoordinatorAgent(orderedHealthy, cfg);

  const recommendations = buildRecommendations(
    items,
    orderedHealthy,
    recommendedCoordinatorAgent,
    cfg,
  );
  const suggestedPatch = buildSuggestedPatch(orderedHealthy, recommendedCoordinatorAgent, cfg);

  const allHealthyEnabled =
    orderedHealthy.length > 0 && orderedHealthy.every((item) => item.enabled);
  const autoPilotActive =
    allHealthyEnabled &&
    (orderedHealthy.length < 2 || cfg.agents.balanceByQuota) &&
    cfg.agents.autoUpdate &&
    recommendedCoordinatorAgent !== null &&
    cfg.coordinator.agent === recommendedCoordinatorAgent;

  const summary = buildSummary(orderedHealthy, autoPilotActive, recommendations);

  return {
    autoPilotActive,
    summary,
    healthyAgents: recommendedOrder,
    recommendedOrder,
    recommendedCoordinatorAgent,
    recommendations,
    agents: items,
    suggestedPatch,
    current: {
      enabledAgents: cfg.agents.enabled,
      coordinatorAgent: cfg.coordinator.agent ?? null,
      ...(cfg.coordinator.model ? { coordinatorModel: cfg.coordinator.model } : {}),
      ...(cfg.coordinator.effort ? { coordinatorEffort: cfg.coordinator.effort } : {}),
      balanceByQuota: cfg.agents.balanceByQuota,
      autoUpdate: cfg.agents.autoUpdate,
    },
  };
}

function buildRecommendations(
  items: readonly AgentAdvisorItem[],
  orderedHealthy: readonly AgentAdvisorItem[],
  recommendedCoordinatorAgent: CoordinatorAgent | null,
  cfg: Config,
): string[] {
  const recommendations: string[] = [];

  if (orderedHealthy.length === 0) {
    recommendations.push(
      "No installed and signed-in coding agents were detected. Install and sign in to Claude Code or Codex (and optionally Antigravity for Workers).",
    );
    return recommendations;
  }

  const idleHealthy = orderedHealthy.filter((item) => !item.enabled);
  if (idleHealthy.length > 0) {
    const details = idleHealthy
      .map((item) =>
        item.remainingPercent !== null
          ? `${item.label} (${item.remainingPercent}% remaining)`
          : `${item.label}${item.version ? ` ${item.version}` : ""}`,
      )
      .join(", ");
    recommendations.push(
      `Ready coding agents currently disabled: ${details} — enable them so Preston can balance work and failover across agents.`,
    );
  }

  if (orderedHealthy.length >= 2 && !cfg.agents.balanceByQuota) {
    recommendations.push(
      "Quota-balanced scheduling (agents.balanceByQuota) is off — enable it to spread Runs across your coding agents by remaining headroom.",
    );
  }

  if (!cfg.agents.autoUpdate) {
    recommendations.push(
      "Automatic idle CLI updates (agents.autoUpdate) are off — enable them so Preston keeps your agent CLIs up to date between Runs.",
    );
  }

  if (!recommendedCoordinatorAgent) {
    recommendations.push(
      "Antigravity is ready for Worker Runs, but cannot run the Coordinator (ADR 0003: Antigravity allow rules can run tools outside Preston's control). Install and sign in to Claude Code or Codex for Preston's Coordinator.",
    );
  } else if (cfg.coordinator.agent !== recommendedCoordinatorAgent) {
    const recItem = orderedHealthy.find((item) => item.agent === recommendedCoordinatorAgent);
    const recHeadroom =
      recItem?.remainingPercent !== null && recItem?.remainingPercent !== undefined
        ? ` (${recItem.remainingPercent}% remaining)`
        : "";
    if (!cfg.coordinator.agent) {
      recommendations.push(
        `No Coordinator agent is configured — set coordinator.agent to ${agentLabel(recommendedCoordinatorAgent)}${recHeadroom}.`,
      );
    } else {
      const currentItem = items.find((item) => item.agent === cfg.coordinator.agent);
      if (!currentItem?.healthy) {
        recommendations.push(
          `Current Coordinator agent (${agentLabel(cfg.coordinator.agent)}) is unavailable — switch coordinator.agent to ${agentLabel(recommendedCoordinatorAgent)}${recHeadroom}.`,
        );
      } else {
        const curHeadroom =
          currentItem.remainingPercent !== null
            ? ` (${currentItem.remainingPercent}% remaining)`
            : "";
        recommendations.push(
          `${currentItem.label} currently runs the Coordinator${curHeadroom}, while ${agentLabel(recommendedCoordinatorAgent)} has more headroom${recHeadroom} — consider switching coordinator.agent to ${agentLabel(recommendedCoordinatorAgent)}.`,
        );
      }
    }
  }

  for (const item of orderedHealthy) {
    if (item.cliUpdate?.attention) {
      recommendations.push(`${item.label} CLI update needs attention: ${item.cliUpdate.attention}`);
    }
  }

  return recommendations;
}

function buildSuggestedPatch(
  orderedHealthy: readonly AgentAdvisorItem[],
  recommendedCoordinatorAgent: CoordinatorAgent | null,
  cfg: Config,
): ConfigPatch {
  if (orderedHealthy.length === 0) {
    return {
      agents: {
        balanceByQuota: cfg.agents.balanceByQuota,
        autoUpdate: true,
      },
    };
  }

  const patch: ConfigPatch = {
    agents: {
      enabled: orderedHealthy.map((item) => item.agent),
      balanceByQuota: orderedHealthy.length >= 2,
      autoUpdate: true,
    },
  };

  if (recommendedCoordinatorAgent) {
    const coordItem = orderedHealthy.find((item) => item.agent === recommendedCoordinatorAgent);
    patch.coordinator = {
      agent: recommendedCoordinatorAgent,
      model: coordItem?.recommendedCoordinator?.model ?? null,
      effort: coordItem?.recommendedCoordinator?.effort ?? null,
    };
  }

  const workersPatch: Record<string, unknown> = {
    model: null,
    effort: null,
    claude: null,
    codex: null,
    agy: null,
  };
  for (const item of orderedHealthy) {
    if (isWorkerSettingsAgent(item.agent)) {
      const rec = item.recommendedWorker;
      if (rec.model || rec.effort) {
        workersPatch[item.agent] = {
          model: rec.model ?? null,
          effort: rec.effort ?? null,
        };
      }
    }
  }
  // When only the test `fake` adapter is healthy, general worker settings are the valid schema slot.
  const onlyHealthy = orderedHealthy.length === 1 ? orderedHealthy[0] : undefined;
  if (onlyHealthy?.agent === "fake") {
    const rec = onlyHealthy.recommendedWorker;
    if (rec.model || rec.effort) {
      workersPatch.model = rec.model ?? null;
      workersPatch.effort = rec.effort ?? null;
    }
  }
  patch.workers = workersPatch;

  return patch;
}

function buildSummary(
  orderedHealthy: readonly AgentAdvisorItem[],
  autoPilotActive: boolean,
  recommendations: readonly string[],
): string {
  if (orderedHealthy.length === 0) {
    return "No signed-in coding agents detected yet.";
  }
  const overview = orderedHealthy
    .map((item) =>
      item.remainingPercent !== null
        ? `${item.label} (${item.remainingPercent}% remaining)`
        : item.label,
    )
    .join(", ");
  if (autoPilotActive && recommendations.length === 0) {
    return `Multi-agent setup is optimal across ${overview}.`;
  }
  return `Detected ${orderedHealthy.length} ready coding ${orderedHealthy.length === 1 ? "agent" : "agents"} (${overview}) with ${recommendations.length} ${recommendations.length === 1 ? "recommendation" : "recommendations"}.`;
}

// ---- Quota & ranking helpers ----------------------------------------------------------------

function computeQuotaUsage(
  readings: readonly QuotaReading[],
  metersModel: ((bucket: string, model: string | undefined) => boolean) | undefined,
  model: string | undefined,
): { maxUsedPercent: number | null; remainingPercent: number | null } {
  const relevant = metersModel ? readings.filter((r) => metersModel(r.bucket, model)) : readings;
  const pool = relevant.length > 0 ? relevant : readings;
  const usedValues: number[] = [];
  for (const reading of pool) {
    if (typeof reading.usedPercent === "number" && Number.isFinite(reading.usedPercent)) {
      usedValues.push(Math.min(100, Math.max(0, reading.usedPercent)));
    } else if (reading.available === false) {
      usedValues.push(100);
    }
  }
  if (usedValues.length === 0) {
    return { maxUsedPercent: null, remainingPercent: null };
  }
  const maxUsedPercent = Math.round(Math.max(...usedValues));
  return { maxUsedPercent, remainingPercent: Math.max(0, 100 - maxUsedPercent) };
}

function quotaScore(item: Pick<AgentAdvisorItem, "remainingPercent" | "quotaError">): number {
  if (item.remainingPercent !== null) return item.remainingPercent;
  return item.quotaError ? QUOTA_ERROR_SCORE : UNKNOWN_QUOTA_SCORE;
}

function preferenceIndex(agent: AgentKind, enabled: readonly AgentKind[]): number {
  const index = enabled.indexOf(agent);
  return index >= 0 ? index : Number.MAX_SAFE_INTEGER;
}

function pickCoordinatorAgent(
  orderedHealthy: readonly AgentAdvisorItem[],
  cfg: Config,
): CoordinatorAgent | null {
  const eligible = orderedHealthy.filter((item) => item.canCoordinate);
  if (eligible.length === 0) return null;
  const best = [...eligible].sort((a, b) => {
    const scoreDiff = quotaScore(b) - quotaScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    const aCurrent = a.agent === cfg.coordinator.agent ? 0 : 1;
    const bCurrent = b.agent === cfg.coordinator.agent ? 0 : 1;
    if (aCurrent !== bCurrent) return aCurrent - bCurrent;
    return (
      preferenceIndex(a.agent, cfg.agents.enabled) - preferenceIndex(b.agent, cfg.agents.enabled)
    );
  })[0];
  return best && canCoordinate(best.agent) ? best.agent : null;
}

// ---- Model recommendations ------------------------------------------------------------------

function pickRecommendedCoordinator(
  agent: AgentKind,
  offered: readonly ModelInfo[],
  remainingPercent: number | null,
  env?: NodeJS.ProcessEnv,
): RoleRecommendation {
  const lowHeadroom =
    remainingPercent !== null && remainingPercent < LOW_COORDINATOR_HEADROOM_THRESHOLD;
  const preferredEfforts = lowHeadroom ? ["low", "medium", "high"] : ["medium", "low", "high"];
  const rationale = lowHeadroom
    ? "Low remaining quota — uses lighter reasoning effort for Coordinator turns to preserve headroom."
    : "Balanced latency and quota efficiency for Coordinator planning, grilling, and tool orchestration.";

  if (agent === "claude") {
    if (offered.length > 0) {
      const preferredId = COORDINATOR_DEFAULTS.claude?.model;
      const chosen =
        offered.find((m) => m.id === preferredId) ??
        offered.find((m) => m.id === "sonnet") ??
        offered.find((m) => m.isDefault) ??
        offered[0];
      if (chosen) {
        const effort = pickEffort(chosen.efforts ?? CLAUDE_EFFORTS, preferredEfforts);
        return {
          model: chosen.id,
          displayName: chosen.displayName ?? chosen.id,
          ...(effort ? { effort } : {}),
          rationale,
        };
      }
    }
    const model = isThirdPartyClaude(env)
      ? "sonnet"
      : (COORDINATOR_DEFAULTS.claude?.model ?? "claude-sonnet-5-5");
    const effort = pickEffort(CLAUDE_EFFORTS, preferredEfforts);
    return {
      model,
      displayName: model === "sonnet" ? "Sonnet (sonnet)" : "Claude Sonnet 5.5",
      ...(effort ? { effort } : {}),
      rationale,
    };
  }

  if (offered.length > 0) {
    const preferredId = COORDINATOR_DEFAULTS[agent]?.model;
    const chosen =
      (preferredId ? offered.find((m) => m.id === preferredId) : undefined) ??
      offered.find((m) => m.isDefault) ??
      offered[0];
    if (chosen) {
      const effort = chosen.efforts?.length
        ? pickEffort(chosen.efforts, preferredEfforts)
        : undefined;
      return {
        model: chosen.id,
        displayName: chosen.displayName ?? chosen.id,
        ...(effort ? { effort } : {}),
        rationale,
      };
    }
  }

  return {
    displayName: "CLI default",
    rationale: "Uses the CLI's default model and effort for Coordinator turns.",
  };
}

function pickRecommendedWorker(
  agent: AgentKind,
  offered: readonly ModelInfo[],
  readings: readonly QuotaReading[],
  metersModel: ((bucket: string, model: string | undefined) => boolean) | undefined,
  fallbackRemaining: number | null,
): RoleRecommendation {
  const headroomFor = (modelId: string | undefined): number | null =>
    computeQuotaUsage(readings, metersModel, modelId).remainingPercent ?? fallbackRemaining;

  const describeRationale = (highHeadroom: boolean): string =>
    highHeadroom
      ? "Healthy quota headroom — uses higher reasoning effort for thorough implementation and self-testing."
      : "Tighter quota remaining — uses a balanced tier to conserve headroom across longer Runs.";

  if (agent === "claude") {
    const remaining = headroomFor(undefined);
    const highHeadroom = remaining === null || remaining >= HIGH_HEADROOM_THRESHOLD;
    const preferredEfforts = highHeadroom ? ["high", "medium", "low"] : ["medium", "low", "high"];
    if (offered.length > 0) {
      const chosen = highHeadroom
        ? (offered.find((m) => m.id === "opusplan") ??
          offered.find((m) => m.isDefault) ??
          offered[0])
        : (offered.find((m) => m.id === "sonnet" || m.id === "claude-sonnet-5-5") ??
          offered.find((m) => m.isDefault) ??
          offered[0]);
      if (chosen) {
        const effort = pickEffort(chosen.efforts ?? CLAUDE_EFFORTS, preferredEfforts);
        return {
          model: chosen.id,
          displayName: chosen.displayName ?? chosen.id,
          ...(effort ? { effort } : {}),
          rationale: describeRationale(highHeadroom),
        };
      }
    }
    return {
      model: highHeadroom ? "opusplan" : "sonnet",
      displayName: highHeadroom ? "Opus Plan (opusplan)" : "Sonnet (sonnet)",
      effort: highHeadroom ? "high" : "medium",
      rationale: describeRationale(highHeadroom),
    };
  }

  if (offered.length > 0) {
    const chosen = offered.find((m) => m.isDefault) ?? offered[0];
    if (chosen) {
      const remaining = headroomFor(chosen.id);
      const highHeadroom = remaining === null || remaining >= HIGH_HEADROOM_THRESHOLD;
      const preferredEfforts = highHeadroom ? ["high", "medium", "low"] : ["medium", "low", "high"];
      const effort = chosen.efforts?.length
        ? pickEffort(chosen.efforts, preferredEfforts)
        : undefined;
      return {
        model: chosen.id,
        displayName: chosen.displayName ?? chosen.id,
        ...(effort ? { effort } : {}),
        rationale: describeRationale(highHeadroom),
      };
    }
  }

  return {
    displayName: "CLI default",
    rationale: "Uses the CLI's default model and effort for Worker Runs.",
  };
}

function pickEffort(
  available: readonly string[],
  preferred: readonly string[],
): string | undefined {
  for (const effort of preferred) {
    if (available.includes(effort)) return effort;
  }
  return available[0];
}

// ---- Validation & utilities -----------------------------------------------------------------

async function validateModelSettings(models: ModelCatalog, next: Config): Promise<string[]> {
  const warnings: string[] = [];
  const problems: string[] = [];

  if (next.coordinator.agent && (next.coordinator.model || next.coordinator.effort)) {
    const check = await models.check(
      next.coordinator.agent,
      next.coordinator.model,
      next.coordinator.effort,
    );
    if (!check.ok) problems.push(check.reason);
    else if (check.warning) warnings.push(check.warning);
  }

  for (const agent of next.agents.enabled) {
    const { model, effort } = workerSettings(next.workers, agent);
    if (!model && !effort) continue;
    const check = await models.check(agent, model, effort);
    if (!check.ok) problems.push(check.reason);
    else if (check.warning) warnings.push(check.warning);
  }

  if (problems.length > 0) {
    throw new AgentAdvisorError(`Couldn't apply agent settings: ${problems.join(" ")}`);
  }
  return warnings;
}

function isWorkerSettingsAgent(agent: AgentKind): agent is WorkerSettingsAgent {
  return agent === "claude" || agent === "codex" || agent === "agy";
}

function isThirdPartyClaude(env: NodeJS.ProcessEnv = process.env): boolean {
  return THIRD_PARTY_CLAUDE.some((name) => {
    const value = env[name]?.trim().toLowerCase();
    return Boolean(value) && value !== "0" && value !== "false";
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
