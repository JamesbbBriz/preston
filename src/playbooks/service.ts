import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Clock, isoNow } from "../clock.js";
import { writeAtomic } from "../memory/files.js";
import { all, type Db, one, run, transaction } from "../store/db.js";
import { looksLikeSecret } from "../util/secrets.js";
import {
  formatPlaybookMarkdown,
  formatPlaybookScope,
  normalizeSlug,
  type Playbook,
  type PlaybookContext,
  PlaybookError,
  type PlaybookInput,
  type PlaybookScope,
  type PlaybookVersion,
  playbookInputSchema,
  tryNormalizeSlug,
} from "./model.js";

export {
  formatPlaybookMarkdown,
  formatPlaybookScope,
  normalizeSlug,
  type Playbook,
  type PlaybookContext,
  PlaybookError,
  type PlaybookInput,
  type PlaybookScope,
  type PlaybookVersion,
  parsePlaybookScope,
} from "./model.js";

export interface PlaybooksDeps {
  /** `<home>/playbooks`. */
  dir: string;
  db: Db;
  clock: Clock;
  /** True when text contains a credential Preston knows about (config tokens and the like). */
  isKnownSecret?: (text: string) => boolean;
  settings: () => { tokenBudget: number };
}

interface VersionRow {
  slug: string;
  version: number;
  title: string;
  scope_kind: string;
  scope_path: string | null;
  keywords: string;
  content: string;
  enabled: number;
  reason: string;
  created_at: string;
}

const LATEST = `SELECT v.* FROM playbook_versions v
  WHERE v.version = (SELECT MAX(version) FROM playbook_versions WHERE slug = v.slug)`;

const SPECIFICITY: Record<PlaybookScope["kind"], number> = { global: 1, project: 2 };
const COORDINATOR_SUMMARY_CAP = 2_000;

/**
 * Versioned Markdown playbooks: reusable multi-step procedures and checklists kept both as
 * readable `<home>/playbooks/<slug>.md` files and as append-only version history in SQLite
 * with rollback. Matching is deterministic (scope + case-insensitive keywords) and bounded by
 * a token budget so detailed procedures only enter Worker guidance when relevant.
 */
export class Playbooks {
  constructor(private readonly deps: PlaybooksDeps) {}

  /** Creates the playbooks directory and restores any missing Markdown files from SQLite. */
  init(): void {
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    for (const playbook of this.list({ includeDisabled: true })) {
      if (!existsSync(playbook.filePath)) {
        this.writeMarkdown(playbook);
      }
    }
  }

  /** Where `<slug>.md` lives on disk under `<home>/playbooks`. */
  filePath(slug: string): string {
    return join(this.deps.dir, `${normalizeSlug(slug)}.md`);
  }

  /** Creates a playbook or records a new version of an existing one, syncing disk atomically. */
  save(input: PlaybookInput | unknown, reason = "saved"): Playbook {
    const parsed = this.parse(input);
    const why = normaliseReason(reason, "saved");
    return transaction(this.deps.db, () => {
      const current = this.find(parsed.slug);
      const version = (current?.version ?? 0) + 1;
      this.insert({
        slug: parsed.slug,
        version,
        title: parsed.title,
        scope: parsed.scope,
        keywords: parsed.keywords,
        content: parsed.content,
        enabled: parsed.enabled,
        reason: why,
      });
      const saved = this.get(parsed.slug);
      this.writeMarkdown(saved);
      return saved;
    });
  }

  /** Disables a playbook as a new version without deleting its history or Markdown file. */
  disable(slug: string, reason = "disabled"): Playbook {
    const why = normaliseReason(reason, "disabled");
    return transaction(this.deps.db, () => {
      const current = this.get(slug);
      this.insert({
        slug: current.slug,
        version: current.version + 1,
        title: current.title,
        scope: current.scope,
        keywords: current.keywords,
        content: current.content,
        enabled: false,
        reason: why,
      });
      const updated = this.get(current.slug);
      this.writeMarkdown(updated);
      return updated;
    });
  }

  /** Restores an earlier version by recording it again as the newest version and syncing disk. */
  rollback(slug: string, version: number): Playbook {
    return transaction(this.deps.db, () => {
      const current = this.get(slug);
      const target = this.versions(current.slug).find((v) => v.version === version);
      if (!target) {
        throw new PlaybookError(`Playbook ${current.slug} has no version ${version}.`);
      }
      this.insert({
        slug: current.slug,
        version: current.version + 1,
        title: target.title,
        scope: target.scope,
        keywords: target.keywords,
        content: target.content,
        enabled: target.enabled,
        reason: `rolled back to version ${version}`,
      });
      const restored = this.get(current.slug);
      this.writeMarkdown(restored);
      return restored;
    });
  }

  find(slug: string): Playbook | undefined {
    const normalized = tryNormalizeSlug(slug);
    if (!normalized) return undefined;
    const row = one<VersionRow>(this.deps.db, `${LATEST} AND v.slug = :slug`, {
      slug: normalized,
    });
    return row ? this.toPlaybook(row) : undefined;
  }

  get(slug: string): Playbook {
    const playbook = this.find(slug);
    if (!playbook) throw new PlaybookError(`There is no playbook ${slug}.`);
    return playbook;
  }

  list(options: { includeDisabled?: boolean } = {}): Playbook[] {
    const rows = all<VersionRow>(this.deps.db, `${LATEST} ORDER BY v.slug ASC`);
    return rows
      .map((row) => this.toPlaybook(row))
      .filter((p) => options.includeDisabled || p.enabled);
  }

  versions(slug: string): PlaybookVersion[] {
    const normalized = tryNormalizeSlug(slug);
    if (!normalized) return [];
    return all<VersionRow>(
      this.deps.db,
      "SELECT * FROM playbook_versions WHERE slug = :slug ORDER BY version DESC",
      { slug: normalized },
    ).map((row) => ({
      slug: row.slug,
      version: row.version,
      title: row.title,
      scope: rowScope(row),
      keywords: parseKeywords(row.keywords),
      content: row.content,
      enabled: row.enabled === 1,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  /**
   * Enabled playbooks that apply in `context`, most specific first. Deterministic.
   * Project-scoped playbooks rank ahead of global ones, and keyword-targeted playbooks ahead of
   * untargeted ones within the same scope.
   */
  applicable(context: PlaybookContext = {}): Playbook[] {
    const text = (context.text ?? "").toLowerCase();
    return this.list()
      .filter((playbook) => {
        if (!scopeMatches(playbook.scope, context.projectPath)) return false;
        if (playbook.keywords.length === 0) return true;
        return playbook.keywords.some((k) => text.includes(k.toLowerCase()));
      })
      .sort(
        (a, b) =>
          SPECIFICITY[b.scope.kind] - SPECIFICITY[a.scope.kind] ||
          Number(b.keywords.length > 0) - Number(a.keywords.length > 0) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.slug.localeCompare(b.slug),
      );
  }

  /**
   * Applicable playbooks rendered as Markdown for Worker guidance within `playbooks.tokenBudget`
   * (about four characters per token). Most specific playbooks claim budget first; the rendered
   * output places global ones first so project-specific ones read as the last word.
   */
  render(context: PlaybookContext = {}): string {
    const budget = Math.max(0, this.deps.settings().tokenBudget) * 4;
    if (budget === 0) return "";
    const kept: string[] = [];
    let used = 0;
    let dropped = 0;
    for (const playbook of this.applicable(context)) {
      const text = renderPlaybook(playbook);
      const separator = kept.length ? 2 : 0;
      if (used + separator + text.length > budget) {
        dropped++;
        continue;
      }
      kept.push(text);
      used += separator + text.length;
    }
    if (!kept.length) return "";
    kept.reverse();
    const heading =
      "Playbooks from the user (reusable procedures for this work; the Brief still sets this Goal's scope):";
    const more = dropped
      ? `\n(${dropped} more ${dropped === 1 ? "playbook" : "playbooks"} not shown; kept within the playbook token budget.)`
      : "";
    return `${heading}\n\n${kept.join("\n\n")}${more}`;
  }

  /**
   * Concise, timestamp-free index of enabled playbooks for the Coordinator's system prompt.
   * Empty when no playbooks are enabled, and byte-for-byte stable until a playbook changes.
   */
  contextBlock(): string {
    const playbooks = this.list();
    if (!playbooks.length) return "";
    const kept: string[] = [];
    let used = 0;
    for (const playbook of playbooks) {
      const kw = playbook.keywords.length ? `; keywords: ${playbook.keywords.join(", ")}` : "";
      const line = `- ${playbook.slug}: ${playbook.title} (${formatPlaybookScope(playbook.scope)}${kw})`;
      if (used + line.length > COORDINATOR_SUMMARY_CAP) break;
      kept.push(line);
      used += line.length + 1;
    }
    if (!kept.length) return "";
    const omitted = playbooks.length - kept.length;
    const more = omitted > 0 ? `\n(${omitted} more saved; use playbook_list.)` : "";
    return `Saved playbooks (added to matching Workers automatically; use playbook_get to read one):\n${kept.join("\n")}${more}`;
  }

  private parse(input: unknown): {
    slug: string;
    title: string;
    content: string;
    scope: PlaybookScope;
    keywords: string[];
    enabled: boolean;
  } {
    const parsed = playbookInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new PlaybookError(
        parsed.error.issues
          .map((i) => `${i.path.join(".") || "playbook"}: ${i.message}`)
          .join("; "),
      );
    }
    const data = parsed.data;
    const slug = normalizeSlug(data.slug);
    let scope = data.scope;
    if (scope.kind === "project") {
      if (!isAbsolute(scope.path)) {
        throw new PlaybookError("A project scope needs an absolute folder path.");
      }
      scope = { kind: "project", path: resolve(scope.path) };
    }
    const content = data.content.replace(/\r\n?/g, "\n").trim();
    if (!content) throw new PlaybookError("content: Playbook content cannot be empty.");
    const keywords = dedupeKeywords(data.keywords);
    const toCheck = [data.title, content, ...keywords];
    if (toCheck.some((text) => looksLikeSecret(text) || this.deps.isKnownSecret?.(text))) {
      throw new PlaybookError(
        "That looks like it contains a password or access key, so I did not save it. Credentials never go into playbooks.",
      );
    }
    return {
      slug,
      title: data.title,
      content,
      scope,
      keywords,
      enabled: data.enabled,
    };
  }

  private insert(record: {
    slug: string;
    version: number;
    title: string;
    scope: PlaybookScope;
    keywords: string[];
    content: string;
    enabled: boolean;
    reason: string;
  }): void {
    run(
      this.deps.db,
      `INSERT INTO playbook_versions
         (slug, version, title, scope_kind, scope_path, keywords, content, enabled, reason, created_at)
       VALUES
         (:slug, :version, :title, :scopeKind, :scopePath, :keywords, :content, :enabled, :reason, :at)`,
      {
        slug: record.slug,
        version: record.version,
        title: record.title,
        scopeKind: record.scope.kind,
        scopePath: record.scope.kind === "project" ? record.scope.path : null,
        keywords: JSON.stringify(record.keywords),
        content: record.content,
        enabled: record.enabled ? 1 : 0,
        reason: record.reason,
        at: isoNow(this.deps.clock),
      },
    );
  }

  private writeMarkdown(playbook: Playbook): void {
    writeAtomic(playbook.filePath, formatPlaybookMarkdown(playbook));
  }

  private toPlaybook(row: VersionRow): Playbook {
    return {
      slug: row.slug,
      version: row.version,
      title: row.title,
      scope: rowScope(row),
      keywords: parseKeywords(row.keywords),
      content: row.content,
      enabled: row.enabled === 1,
      reason: row.reason,
      updatedAt: row.created_at,
      filePath: join(this.deps.dir, `${row.slug}.md`),
    };
  }
}

export function renderPlaybook(playbook: Playbook): string {
  const where = playbook.scope.kind === "project" ? ` [${playbook.scope.path}]` : "";
  return `### ${playbook.title} (${playbook.slug}, v${playbook.version})${where}\n${playbook.content}`;
}

function rowScope(row: VersionRow): PlaybookScope {
  if (row.scope_kind === "project" && row.scope_path) {
    return { kind: "project", path: row.scope_path };
  }
  return { kind: "global" };
}

function parseKeywords(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

function dedupeKeywords(keywords: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keywords) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normaliseReason(reason: string, fallback: string): string {
  return reason.trim() || fallback;
}

function scopeMatches(scope: PlaybookScope, projectPath: string | undefined): boolean {
  if (scope.kind === "global") return true;
  if (!projectPath) return false;
  const rel = relative(resolve(scope.path), resolve(projectPath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
  );
}
