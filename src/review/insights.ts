import type { Attempt, Goal } from "../goals/store.js";
import type { Question } from "../questions/questions.js";
import type { AgentKind } from "../workers/types.js";
import { type DigestSource, jaccard } from "./digest.js";

/**
 * Deterministic, zero-token cross-period analyzer for Daily Lookback.
 *
 * Inspects a wider history window (typically 14 days) of Goals, Runs, Verifications,
 * human-answered Questions, and handled owner messages to surface recurring multi-day
 * friction patterns that a single 24-hour digest misses.
 */

export type RecurringInsightKind =
  | "recurring_check_failure"
  | "recurring_human_question"
  | "recurring_agent_friction"
  | "recurring_owner_correction";

export interface OwnerMessage {
  text: string;
  receivedAt: string;
}

export interface InsightSource extends DigestSource {
  /** Recent handled owner messages in the wider history window, if available. */
  ownerMessages?: OwnerMessage[];
}

export interface RecurringInsight {
  kind: RecurringInsightKind;
  count: number;
  /** One-line summary of the recurring pattern (may contain untrusted Worker/command text). */
  summary: string;
  projectPath?: string;
  goalIds: string[];
  suggestionHint: string;
}

export interface RecurringInsightOptions {
  /** Minimum distinct Goals, questions or messages before reporting. Default: 2. */
  minOccurrences?: number;
  /** Maximum number of insights returned across all detectors. Default: 8. */
  maxInsights?: number;
  /** Optional start of the history window (ms since epoch, inclusive). */
  since?: number;
  /** Optional end of the history window (ms since epoch, inclusive). */
  until?: number;
}

/** An insight paired with the timestamp of its most recent contributing event, when known. */
export interface AnalyzedInsight {
  insight: RecurringInsight;
  latestAt?: number;
}

const DEFAULT_MIN_OCCURRENCES = 2;
const DEFAULT_MAX_INSIGHTS = 8;
const MIN_FRICTION_EVENTS = 3;
const QUESTION_JACCARD_MIN = 0.45;
const PREFIXED_CORRECTION_JACCARD_MIN = 0.45;
const MIXED_CORRECTION_JACCARD_MIN = 0.6;
const UNPREFIXED_DIRECTIVE_JACCARD_MIN = 0.65;
const MIN_DIRECTIVE_CHARS = 12;
const MAX_DIRECTIVE_CHARS = 320;

const STRATEGY_SWITCH_TACTICS = new Set<Attempt["tactic"]>([
  "fresh_session",
  "switch_agent",
  "retry_with_note",
  "report_blocked",
]);

const KIND_PRIORITY: Record<RecurringInsightKind, number> = {
  recurring_check_failure: 0,
  recurring_agent_friction: 1,
  recurring_human_question: 2,
  recurring_owner_correction: 3,
};

/**
 * Analyzes multi-day history and returns recurring friction insights alongside the latest
 * contributing timestamp for each pattern.
 */
export function analyzeRecurringInsights(
  source: InsightSource,
  opts: RecurringInsightOptions = {},
): AnalyzedInsight[] {
  const minOccurrences = Math.max(1, opts.minOccurrences ?? DEFAULT_MIN_OCCURRENCES);
  const maxInsights = Math.max(0, opts.maxInsights ?? DEFAULT_MAX_INSIGHTS);
  if (maxInsights === 0) return [];

  const goals = source.goals.filter((g) =>
    inWindow(g.endedAt ?? g.updatedAt, opts.since, opts.until),
  );
  const goalById = new Map(goals.map((g) => [g.id, g]));
  const questions = source.questions.filter((q) => inWindow(q.createdAt, opts.since, opts.until));
  const ownerMessages = (source.ownerMessages ?? []).filter((m) =>
    inWindow(m.receivedAt, opts.since, opts.until),
  );

  const results: AnalyzedInsight[] = [
    ...detectRecurringCheckFailures(goals, source, minOccurrences),
    ...detectRecurringHumanQuestions(questions, goalById, minOccurrences),
    ...detectRecurringAgentFriction(goals, source, minOccurrences),
    ...detectRecurringOwnerCorrections(ownerMessages, minOccurrences),
  ];

  results.sort((a, b) => {
    if (b.insight.count !== a.insight.count) return b.insight.count - a.insight.count;
    const kindDiff = KIND_PRIORITY[a.insight.kind] - KIND_PRIORITY[b.insight.kind];
    if (kindDiff !== 0) return kindDiff;
    if (a.insight.summary < b.insight.summary) return -1;
    if (a.insight.summary > b.insight.summary) return 1;
    return 0;
  });

  return results.slice(0, maxInsights);
}

/** Builds deterministic cross-period recurring friction insights for Daily Lookback. */
export function buildRecurringInsights(
  source: InsightSource,
  opts: RecurringInsightOptions = {},
): RecurringInsight[] {
  return analyzeRecurringInsights(source, opts).map((entry) => entry.insight);
}

function detectRecurringCheckFailures(
  goals: Goal[],
  source: InsightSource,
  minOccurrences: number,
): AnalyzedInsight[] {
  interface Bucket {
    projectPath: string;
    command: string;
    goalIds: Set<string>;
    failedRuns: number;
    timestamps: (string | null | undefined)[];
  }
  const buckets = new Map<string, Bucket>();

  for (const goal of goals) {
    for (const verification of source.verifications(goal.id)) {
      for (const result of verification.results) {
        if (result.passed) continue;
        const normalized = normalizeCommand(result.command);
        if (!normalized) continue;
        const key = `${goal.projectPath}\0${normalized.toLowerCase()}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = {
            projectPath: goal.projectPath,
            command: normalized,
            goalIds: new Set(),
            failedRuns: 0,
            timestamps: [],
          };
          buckets.set(key, bucket);
        }
        bucket.goalIds.add(goal.id);
        bucket.failedRuns++;
        bucket.timestamps.push(goal.endedAt ?? goal.updatedAt, verification.endedAt);
      }
    }
  }

  const insights: AnalyzedInsight[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.goalIds.size < minOccurrences) continue;
    const goalIds = [...bucket.goalIds];
    const runDetail =
      bucket.failedRuns > goalIds.length ? ` (${bucket.failedRuns} failed runs)` : "";
    const where = bucket.projectPath ? ` in ${bucket.projectPath}` : "";
    const cmd = clip(bucket.command, 80);
    insights.push({
      insight: {
        kind: "recurring_check_failure",
        count: goalIds.length,
        summary: `Check "${cmd}" failed across ${goalIds.length} goals${runDetail}${where} (${formatGoalIds(goalIds)}).`,
        ...(bucket.projectPath ? { projectPath: bucket.projectPath } : {}),
        goalIds,
        suggestionHint: `Consider adding a project standing order addressing why "${clip(bucket.command, 60)}" keeps failing, or updating the verification check.`,
      },
      latestAt: maxTimestamp(bucket.timestamps),
    });
  }
  return insights;
}

function detectRecurringHumanQuestions(
  questions: Question[],
  goalById: Map<string, Goal>,
  minOccurrences: number,
): AnalyzedInsight[] {
  const seenIds = new Set<string>();
  const answered: { question: Question; text: string; tokens: Set<string> }[] = [];
  for (const q of questions) {
    if (q.answeredBy !== "human") continue;
    if (seenIds.has(q.id)) continue;
    seenIds.add(q.id);
    const text = (q.humanText ?? q.text).replace(/\s+/g, " ").trim();
    if (!text) continue;
    answered.push({ question: q, text, tokens: tokenize(text) });
  }

  const insights: AnalyzedInsight[] = [];
  const used = new Set<number>();

  for (let i = 0; i < answered.length; i++) {
    const first = answered[i];
    if (!first || used.has(i) || first.tokens.size < 2) continue;
    const group = [first];
    const indices = [i];
    for (let j = i + 1; j < answered.length; j++) {
      const other = answered[j];
      if (!other || used.has(j) || other.tokens.size < 2) continue;
      if (
        overlapCount(first.tokens, other.tokens) >= 2 &&
        jaccard(first.tokens, other.tokens) >= QUESTION_JACCARD_MIN
      ) {
        group.push(other);
        indices.push(j);
      }
    }
    if (group.length < minOccurrences) continue;
    for (const idx of indices) used.add(idx);

    const goalIds = [
      ...new Set(group.map((entry) => entry.question.goalId).filter((id): id is string => !!id)),
    ];
    const projectPath = commonProjectPath(goalIds, goalById);
    const latest = group[group.length - 1] ?? first;
    const answerNote = latest.question.answer
      ? `; answered: "${clip(latest.question.answer, 80)}"`
      : "";
    const across = goalIds.length ? ` across ${formatGoalIds(goalIds)}` : "";
    insights.push({
      insight: {
        kind: "recurring_human_question",
        count: group.length,
        summary: `Human answered ${group.length} similar questions (e.g. "${clip(latest.text, 100)}"${answerNote})${across}.`,
        ...(projectPath ? { projectPath } : {}),
        goalIds,
        suggestionHint:
          "Consider codifying this repeated decision into a standing order or memory note so Workers do not need to escalate it again.",
      },
      latestAt: maxTimestamp(group.map((entry) => entry.question.createdAt)),
    });
  }
  return insights;
}

function detectRecurringAgentFriction(
  goals: Goal[],
  source: InsightSource,
  minOccurrences: number,
): AnalyzedInsight[] {
  interface Bucket {
    projectPath: string;
    agent: AgentKind;
    stalls: number;
    recoveries: number;
    strategySwitches: number;
    goalIds: Set<string>;
    timestamps: (string | null | undefined)[];
  }
  const buckets = new Map<string, Bucket>();
  const getBucket = (projectPath: string, agent: AgentKind): Bucket => {
    const key = `${projectPath}\0${agent}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        projectPath,
        agent,
        stalls: 0,
        recoveries: 0,
        strategySwitches: 0,
        goalIds: new Set(),
        timestamps: [],
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const goal of goals) {
    const runs = source.runs(goal.id);
    const stallResumesByRun = new Map<string, { agent: AgentKind; count: number }>();
    for (const attempt of goal.attempts) {
      if (attempt.tactic === "stall_resume" && attempt.agent) {
        const prev = stallResumesByRun.get(attempt.runId);
        stallResumesByRun.set(attempt.runId, {
          agent: attempt.agent,
          count: (prev?.count ?? 0) + 1,
        });
      }
    }

    const seenRunIds = new Set<string>();
    for (const run of runs) {
      if (!run.agent) continue;
      seenRunIds.add(run.id);
      const stallCount = Math.max(run.stalls ?? 0, stallResumesByRun.get(run.id)?.count ?? 0);
      const recoveryCount = run.recoveries ?? 0;
      if (stallCount + recoveryCount === 0) continue;
      const bucket = getBucket(goal.projectPath, run.agent);
      bucket.stalls += stallCount;
      bucket.recoveries += recoveryCount;
      bucket.goalIds.add(goal.id);
      bucket.timestamps.push(goal.endedAt ?? goal.updatedAt, run.endedAt ?? run.createdAt);
    }

    for (const [runId, resumed] of stallResumesByRun) {
      if (seenRunIds.has(runId)) continue;
      const bucket = getBucket(goal.projectPath, resumed.agent);
      bucket.stalls += resumed.count;
      bucket.goalIds.add(goal.id);
      bucket.timestamps.push(goal.endedAt ?? goal.updatedAt);
    }

    for (const attempt of goal.attempts) {
      if (!attempt.agent || !STRATEGY_SWITCH_TACTICS.has(attempt.tactic)) continue;
      const bucket = getBucket(goal.projectPath, attempt.agent);
      bucket.strategySwitches++;
      bucket.goalIds.add(goal.id);
      bucket.timestamps.push(goal.endedAt ?? goal.updatedAt, attempt.at);
    }
  }

  const minEvents = Math.max(MIN_FRICTION_EVENTS, minOccurrences);
  const insights: AnalyzedInsight[] = [];
  for (const bucket of buckets.values()) {
    const totalEvents = bucket.stalls + bucket.recoveries + bucket.strategySwitches;
    if (bucket.goalIds.size < minOccurrences || totalEvents < minEvents) continue;
    const goalIds = [...bucket.goalIds];
    const parts = [
      bucket.stalls ? `${bucket.stalls} stall${bucket.stalls === 1 ? "" : "s"}` : "",
      bucket.recoveries
        ? `${bucket.recoveries} recover${bucket.recoveries === 1 ? "y" : "ies"}`
        : "",
      bucket.strategySwitches
        ? `${bucket.strategySwitches} strategy change${bucket.strategySwitches === 1 ? "" : "s"}`
        : "",
    ].filter(Boolean);
    const where = bucket.projectPath ? ` in ${bucket.projectPath}` : "";
    insights.push({
      insight: {
        kind: "recurring_agent_friction",
        count: totalEvents,
        summary: `Agent "${bucket.agent}" had ${totalEvents} friction events (${parts.join(", ")}) across ${goalIds.length} goals${where} (${formatGoalIds(goalIds)}).`,
        ...(bucket.projectPath ? { projectPath: bucket.projectPath } : {}),
        goalIds,
        suggestionHint: `Consider adjusting the worker agent/model config or adding a project standing order for "${bucket.agent}"${where}.`,
      },
      latestAt: maxTimestamp(bucket.timestamps),
    });
  }
  return insights;
}

type DirectivePolarity = "positive" | "negative" | "neutral";

interface ParsedDirective {
  message: OwnerMessage;
  clean: string;
  hasPrefix: boolean;
  polarity: DirectivePolarity;
  bodyNorm: string;
  tokens: Set<string>;
}

const DONT_FORGET_PREFIX =
  /^(?:(?:hey|hi|preston|btw|fyi)[,:]?\s+)?(?:please\s+)?don['’]?t\s+forget\s+(?:to\s+)?/i;
const NEGATIVE_DIRECTIVE_PREFIX =
  /^(?:(?:hey|hi|preston|btw|fyi|note|reminder)[,:]?\s+)?(?:please\s+)?(?:(?:remember|make\s+sure|be\s+sure)\s+(?:not\s+to|never\s+to)|(?:remember\s+)?(?:don['’]?t|do\s+not|never|avoid|stop)(?:\s+ever)?)\s+/i;
const POSITIVE_DIRECTIVE_PREFIX =
  /^(?:(?:hey|hi|preston|btw|fyi)[,:]?\s+)?(?:(?:reminder|note):\s+|(?:please\s+)?(?:remember\s+(?:to\s+)?|always\s+|be\s+sure\s+(?:to\s+)?|make\s+sure\s+(?:to\s+|you\s+|we\s+)?|from\s+now\s+on,?\s+|next\s+time,?\s+|going\s+forward,?\s+))/i;
const POLITE_OPENER = /^(?:(?:hey|hi|preston|btw|fyi)[,:]?\s+)?(?:please\s+)?/i;
const QUESTION_START =
  /^(?:how|what|why|when|where|who|which|did|does|is|are|was|were|can\s+you\s+tell|could\s+you\s+tell)\b/i;

function parseDirective(message: OwnerMessage): ParsedDirective | undefined {
  const clean = message.text.replace(/\s+/g, " ").trim();
  if (clean.length < MIN_DIRECTIVE_CHARS || clean.length > MAX_DIRECTIVE_CHARS) return undefined;

  let hasPrefix = false;
  let polarity: DirectivePolarity = "neutral";
  let body = clean;

  if (DONT_FORGET_PREFIX.test(clean)) {
    hasPrefix = true;
    polarity = "positive";
    body = clean.replace(DONT_FORGET_PREFIX, "");
  } else if (NEGATIVE_DIRECTIVE_PREFIX.test(clean)) {
    hasPrefix = true;
    polarity = "negative";
    body = clean.replace(NEGATIVE_DIRECTIVE_PREFIX, "");
  } else if (POSITIVE_DIRECTIVE_PREFIX.test(clean)) {
    hasPrefix = true;
    polarity = "positive";
    body = clean.replace(POSITIVE_DIRECTIVE_PREFIX, "");
  } else {
    if (clean.endsWith("?") || QUESTION_START.test(clean)) return undefined;
    body = clean.replace(POLITE_OPENER, "");
  }

  const bodyNorm = body
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!bodyNorm) return undefined;

  return {
    message,
    clean,
    hasPrefix,
    polarity,
    bodyNorm,
    tokens: tokenize(body),
  };
}

function directivesMatch(a: ParsedDirective, b: ParsedDirective): boolean {
  if ((a.polarity === "negative") !== (b.polarity === "negative")) return false;
  if (a.hasPrefix && b.hasPrefix) {
    if (a.bodyNorm === b.bodyNorm) return true;
    return (
      a.tokens.size >= 2 &&
      b.tokens.size >= 2 &&
      overlapCount(a.tokens, b.tokens) >= 2 &&
      jaccard(a.tokens, b.tokens) >= PREFIXED_CORRECTION_JACCARD_MIN
    );
  }
  if (a.hasPrefix || b.hasPrefix) {
    if (a.bodyNorm === b.bodyNorm) return true;
    return (
      a.tokens.size >= 2 &&
      b.tokens.size >= 2 &&
      overlapCount(a.tokens, b.tokens) >= 2 &&
      jaccard(a.tokens, b.tokens) >= MIXED_CORRECTION_JACCARD_MIN
    );
  }
  return (
    a.tokens.size >= 3 &&
    b.tokens.size >= 3 &&
    jaccard(a.tokens, b.tokens) >= UNPREFIXED_DIRECTIVE_JACCARD_MIN
  );
}

function detectRecurringOwnerCorrections(
  ownerMessages: OwnerMessage[],
  minOccurrences: number,
): AnalyzedInsight[] {
  const candidates: ParsedDirective[] = [];
  for (const message of ownerMessages) {
    const parsed = parseDirective(message);
    if (parsed) candidates.push(parsed);
  }

  const insights: AnalyzedInsight[] = [];
  const used = new Set<number>();

  for (let i = 0; i < candidates.length; i++) {
    const first = candidates[i];
    if (!first || used.has(i)) continue;
    const group = [first];
    const indices = [i];
    for (let j = i + 1; j < candidates.length; j++) {
      const other = candidates[j];
      if (!other || used.has(j)) continue;
      if (directivesMatch(first, other)) {
        group.push(other);
        indices.push(j);
      }
    }
    if (group.length < minOccurrences) continue;
    for (const idx of indices) used.add(idx);

    const latest = group[group.length - 1] ?? first;
    insights.push({
      insight: {
        kind: "recurring_owner_correction",
        count: group.length,
        summary: `Owner repeated a similar reminder/correction ${group.length} times in chat (e.g. "${clip(latest.clean, 120)}").`,
        goalIds: [],
        suggestionHint:
          "Consider proposing a standing order so the owner does not have to repeat this instruction.",
      },
      latestAt: maxTimestamp(group.map((entry) => entry.message.receivedAt)),
    });
  }
  return insights;
}

function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatGoalIds(goalIds: string[], limit = 6): string {
  if (goalIds.length <= limit) return goalIds.join(", ");
  return `${goalIds.slice(0, limit).join(", ")} (+${goalIds.length - limit} more)`;
}

function commonProjectPath(goalIds: string[], goalById: Map<string, Goal>): string | undefined {
  if (goalIds.length === 0) return undefined;
  let shared: string | undefined;
  for (const id of goalIds) {
    const path = goalById.get(id)?.projectPath;
    if (!path) return undefined;
    if (shared === undefined) shared = path;
    else if (shared !== path) return undefined;
  }
  return shared;
}

function inWindow(iso: string | null | undefined, since?: number, until?: number): boolean {
  if (since === undefined && until === undefined) return true;
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return false;
  if (since !== undefined && ts < since) return false;
  if (until !== undefined && ts > until) return false;
  return true;
}

function maxTimestamp(timestamps: (string | null | undefined)[]): number | undefined {
  let max: number | undefined;
  for (const iso of timestamps) {
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) continue;
    if (max === undefined || ts > max) max = ts;
  }
  return max;
}

function overlapCount(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "your",
  "all",
  "any",
  "can",
  "had",
  "has",
  "have",
  "her",
  "his",
  "how",
  "its",
  "let",
  "may",
  "our",
  "out",
  "own",
  "she",
  "too",
  "use",
  "was",
  "were",
  "who",
  "why",
  "will",
  "that",
  "this",
  "these",
  "those",
  "with",
  "from",
  "into",
  "onto",
  "over",
  "just",
  "also",
  "then",
  "than",
  "them",
  "they",
  "their",
  "there",
  "here",
  "where",
  "when",
  "what",
  "which",
  "while",
  "would",
  "could",
  "should",
  "shall",
  "about",
  "please",
  "again",
  "very",
  "some",
  "more",
  "most",
  "much",
  "such",
  "been",
  "being",
  "does",
  "done",
  "doing",
  "did",
  "dont",
  "doesnt",
  "didnt",
  "cant",
  "wont",
  "isnt",
  "arent",
  "shouldnt",
  "wouldnt",
  "couldnt",
]);

function tokenize(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}])/gu, "");
  return new Set(
    (normalized.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !STOP_WORDS.has(word)),
  );
}
