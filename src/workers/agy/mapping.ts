import { MCP_SERVER_NAME } from "../../mcp/names.js";
import type { ModelInfo, QuotaKind, QuotaReading } from "../types.js";
import type {
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpSessionUpdate,
  AcpToolCallPayload,
  AgyUsageEnvelope,
} from "./protocol.js";

export type TerminalFailure =
  | { type: "quota_blocked"; bucket: string; kind: QuotaKind; resetsAt?: string; detail?: string }
  | { type: "auth_error"; detail: string }
  | { type: "failed"; error: string; retryable: boolean };

export const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_SUFFIX = /\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

export function agyBucketName(bucketId?: string): string {
  const cleaned = bucketId?.trim();
  return cleaned ? `agy:${cleaned}` : "agy:primary";
}

function normaliseResetTime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  // Unused 5-hour buckets report Unix epoch zero ("1970-01-01T00:00:00Z").
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

/**
 * Parses `agy usage --json` into one `QuotaReading` per metered bucket (`agy:gemini-5h`,
 * `agy:gemini-weekly`, `agy:3p-5h`, `agy:3p-weekly`, ...). Accounts without metered buckets
 * (for example a personal Gemini API key) return an empty list.
 */
export function parseUsageReadings(stdout: string, checkedAt: string): QuotaReading[] {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("agy usage produced no output");
  const parsed = JSON.parse(trimmed) as AgyUsageEnvelope;
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(parsed.error || `agy usage failed (${parsed.status})`);
  }
  const readings: QuotaReading[] = [];
  for (const group of parsed.command?.data?.groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id?.trim();
      if (!id) continue;
      const fraction =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? Math.min(1, Math.max(0, bucket.remaining_fraction))
          : undefined;
      const usedPercent = fraction !== undefined ? Math.round((1 - fraction) * 100) : undefined;
      const resetsAt = normaliseResetTime(bucket.reset_time);
      readings.push({
        bucket: agyBucketName(id),
        available: fraction === undefined ? "unknown" : fraction > 0 && (usedPercent ?? 0) < 100,
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        checkedAt,
      });
    }
  }
  return readings;
}

/**
 * Parses `agy models` (`<slug>\t<displayName>` lines), grouping `<base>-<effort>` entries into
 * one `ModelInfo` with its supported `efforts` ordered from `low` to `max`. The first model
 * listed by the CLI is the account's default.
 */
export function parseModelsOutput(stdout: string): ModelInfo[] {
  const byId = new Map<
    string,
    { id: string; displayName?: string; efforts: Set<string>; isDefault: boolean }
  >();
  let sawDefault = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const tab = rawLine.indexOf("\t");
    if (tab <= 0) continue;
    const rawId = rawLine.slice(0, tab).trim();
    const rawName = rawLine.slice(tab + 1).trim();
    if (!rawId) continue;

    const match = EFFORT_SUFFIX.exec(rawId);
    const id = match?.[1] ? match[1] : rawId;
    const effort = match?.[2]?.toLowerCase();
    const displayName =
      effort && rawName ? rawName.replace(DISPLAY_EFFORT_SUFFIX, "").trim() || rawName : rawName;

    let entry = byId.get(id);
    if (!entry) {
      entry = {
        id,
        ...(displayName ? { displayName } : {}),
        efforts: new Set<string>(),
        isDefault: !sawDefault,
      };
      sawDefault = true;
      byId.set(id, entry);
    }
    if (effort) entry.efforts.add(effort);
  }

  return [...byId.values()].map((entry) => {
    const efforts = AGY_EFFORTS.filter((e) => entry.efforts.has(e));
    return {
      id: entry.id,
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(entry.isDefault ? { isDefault: true } : {}),
    };
  });
}

/** Splits a combined CLI slug like `gemini-4-carbon-high` when the base model is offered. */
export function splitModelAndEffort(
  model: string | undefined,
  offeredBaseIds?: ReadonlySet<string>,
): { model?: string; effort?: string } {
  if (!model) return {};
  if (offeredBaseIds?.has(model)) return { model };
  const match = EFFORT_SUFFIX.exec(model);
  if (match?.[1] && match[2] && (!offeredBaseIds || offeredBaseIds.has(match[1]))) {
    return { model: match[1], effort: match[2].toLowerCase() };
  }
  return { model };
}

export function isAuthFailureText(text: string): boolean {
  return /\b(?:authentication required|not logged in|please (?:log|sign) in|unauthenticated|login expired|invalid api key|unauthorized)\b/i.test(
    text,
  );
}

function isSpendFailureText(text: string): boolean {
  return /\b(?:spending limit|spend limit|credits? (?:depleted|exhausted|ran out)|insufficient credits|billing)\b/i.test(
    text,
  );
}

export function isUsageLimitText(text: string): boolean {
  return /\b(?:quota exceeded|out of quota|usage limit|weekly limit|5-hour limit|five[- ]hour limit|plan limit|resource_exhausted)\b/i.test(
    text,
  );
}

function isRateLimitText(text: string): boolean {
  return /\b(?:rate[_ -]?limit(?:ed)?|too many requests|429)\b/i.test(text);
}

function isNonRetryableText(text: string): boolean {
  return /\b(?:invalid|unknown|unsupported|unrecognized) (?:model|effort|reasoning effort|thought_level|thinking level)\b|\bmodel\b[^.\n]{0,80}\b(?:not recognized|not found|does not exist|not available)\b|\bcontext (?:window|length) exceeded\b/i.test(
    text,
  );
}

/**
 * Picks the quota bucket that blocks work from fresh readings: an exhausted bucket (preferring one
 * matching the active model family, then the latest reset), otherwise `agy:primary`.
 */
export function blockingAgyBucket(
  readings: readonly QuotaReading[],
  model?: string,
): { bucket: string; resetsAt?: string } {
  const isThirdParty = model ? /^(?:claude|gpt|o\d)/i.test(model) : false;
  const preferredPrefix = isThirdParty ? "agy:3p-" : "agy:gemini-";
  const exhausted = readings.filter((r) => r.available === false || (r.usedPercent ?? 0) >= 100);
  const pool = exhausted.filter((r) => r.bucket.startsWith(preferredPrefix));
  const candidates = pool.length > 0 ? pool : exhausted;
  if (candidates.length === 0) return { bucket: "agy:primary" };
  const sorted = [...candidates].sort((a, b) => (b.resetsAt ?? "").localeCompare(a.resetsAt ?? ""));
  const worst = sorted[0] as QuotaReading;
  return {
    bucket: worst.bucket,
    ...(worst.resetsAt ? { resetsAt: worst.resetsAt } : {}),
  };
}

export function classifyAgyError(
  detail: string,
  code: number | undefined,
  readings: readonly QuotaReading[],
  model?: string,
): TerminalFailure {
  const clean = detail.trim() || "Antigravity turn failed";
  if (code === -32000 || isAuthFailureText(clean)) {
    return {
      type: "auth_error",
      detail: `Antigravity is not signed in or its login expired: ${clean}`,
    };
  }
  if (isSpendFailureText(clean)) {
    const picked = blockingAgyBucket(readings, model);
    return { type: "quota_blocked", ...picked, kind: "spend_limit", detail: clean };
  }
  if (isUsageLimitText(clean)) {
    const picked = blockingAgyBucket(readings, model);
    return { type: "quota_blocked", ...picked, kind: "usage_limit", detail: clean };
  }
  const exhausted = readings.some((r) => r.available === false || (r.usedPercent ?? 0) >= 100);
  if (isRateLimitText(clean)) {
    if (exhausted) {
      const picked = blockingAgyBucket(readings, model);
      return { type: "quota_blocked", ...picked, kind: "usage_limit", detail: clean };
    }
    return { type: "quota_blocked", bucket: "agy:rate_limit", kind: "rate_limit", detail: clean };
  }
  return { type: "failed", error: clean, retryable: !isNonRetryableText(clean) };
}

/** Whether an ACP `toolCall` targets Preston's own MCP server (`call_mcp_tool` or eager `mcp_preston_*`). */
export function isPrestonToolCall(toolCall: AcpToolCallPayload | undefined): boolean {
  if (!toolCall) return false;
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  if (name.startsWith(`mcp_${MCP_SERVER_NAME}_`)) return true;
  if (name === "call_mcp_tool" || name === "list_resources" || name === "read_resource") {
    const server =
      (toolCall.args?.ServerName as string | undefined) ??
      (toolCall.rawInput?.ServerName as string | undefined);
    return server === MCP_SERVER_NAME;
  }
  return false;
}

/** Answers an ACP `session/request_permission` request according to `access` (`full` vs `tools_only`). */
export function answerPermissionRequest(
  params: AcpRequestPermissionParams | undefined,
  access: "full" | "tools_only",
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const allow = access === "full" || isPrestonToolCall(params?.toolCall);
  const options: readonly AcpPermissionOption[] = params?.options ?? [];
  const chosen = allow
    ? (options.find((o) => o.kind === "allow_once") ??
      options.find((o) => /^allow/i.test(o.kind ?? o.optionId)))
    : (options.find((o) => o.kind === "reject_once") ??
      options.find((o) => /^(?:deny|reject)/i.test(o.kind ?? o.optionId)));
  return chosen
    ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

export function describeToolUpdate(update: AcpSessionUpdate): string | undefined {
  const name = update.name ?? "";
  if (name === "call_mcp_tool") {
    const server =
      (update.args?.ServerName as string | undefined) ??
      (update.rawInput?.ServerName as string | undefined);
    const tool =
      (update.args?.ToolName as string | undefined) ??
      (update.rawInput?.ToolName as string | undefined);
    if (server && tool) return `${server}.${tool}`;
    if (tool) return tool;
  }
  if (update.title?.trim()) return update.title.trim();
  const cmd =
    (update.args?.CommandLine as string | undefined) ??
    (update.rawInput?.CommandLine as string | undefined);
  if (cmd?.trim()) return cmd.trim();
  return name || undefined;
}
