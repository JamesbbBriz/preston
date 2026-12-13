import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

export class PlaybookError extends Error {}

export const MAX_SLUG_LENGTH = 64;
export const MAX_TITLE_LENGTH = 120;
export const MAX_CONTENT_LENGTH = 20_000;
export const MAX_KEYWORDS = 20;

/**
 * Where a playbook applies. `global` is everywhere; `project` is one folder and everything
 * inside it.
 */
export const playbookScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("global") }),
  z.strictObject({ kind: z.literal("project"), path: z.string().min(1) }),
]);
export type PlaybookScope = z.infer<typeof playbookScopeSchema>;

export const playbookInputSchema = z.strictObject({
  slug: z.string().min(1),
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
  content: z.string().trim().min(1).max(MAX_CONTENT_LENGTH),
  scope: playbookScopeSchema.default({ kind: "global" }),
  keywords: z.array(z.string().trim().min(1).max(60)).max(MAX_KEYWORDS).default([]),
  enabled: z.boolean().default(true),
});
export type PlaybookInput = z.input<typeof playbookInputSchema>;

export interface Playbook {
  slug: string;
  version: number;
  title: string;
  scope: PlaybookScope;
  keywords: string[];
  content: string;
  enabled: boolean;
  reason: string;
  /** When this version was recorded. */
  updatedAt: string;
  /** Path to the synced Markdown file on disk (`<home>/playbooks/<slug>.md`). */
  filePath: string;
}

export interface PlaybookVersion {
  slug: string;
  version: number;
  title: string;
  scope: PlaybookScope;
  keywords: string[];
  content: string;
  enabled: boolean;
  reason: string;
  createdAt: string;
}

/** Where playbooks are being gathered for a Goal's Worker. */
export interface PlaybookContext {
  projectPath?: string | undefined;
  /** The Goal's objective and scope, matched case-insensitively against keywords. */
  text?: string | undefined;
}

/** Normalises a slug into `[a-z0-9-]`, up to 64 characters. Returns undefined when empty. */
export function tryNormalizeSlug(raw: string): string | undefined {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return slug || undefined;
}

/** Normalises a slug into `[a-z0-9-]`, up to 64 characters, throwing when no usable characters remain. */
export function normalizeSlug(raw: string): string {
  const slug = tryNormalizeSlug(raw);
  if (!slug) {
    throw new PlaybookError("Playbook slug must contain at least one letter or digit.");
  }
  return slug;
}

/** `global` or `project:<absolute path>`, as the Coordinator writes scopes. */
export function parsePlaybookScope(text: string): PlaybookScope {
  const value = text.trim();
  if (value === "" || value === "global") return { kind: "global" };
  if (value.startsWith("project:")) {
    const path = value.slice("project:".length).trim();
    if (!isAbsolute(path)) {
      throw new PlaybookError("A project scope needs an absolute folder path.");
    }
    return { kind: "project", path: resolve(path) };
  }
  throw new PlaybookError('Scope must be "global" or "project:<absolute folder>".');
}

export function formatPlaybookScope(scope: PlaybookScope): string {
  return scope.kind === "global" ? "global" : `project:${scope.path}`;
}

const YAML_RESERVED =
  /^(?:true|false|null|yes|no|on|off|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[+-]?\.inf|\.nan)$/i;

function yamlScalar(value: string): string {
  const plain =
    /^[A-Za-z0-9][A-Za-z0-9 _./-]*[A-Za-z0-9]$/.test(value) || /^[A-Za-z0-9]$/.test(value);
  if (plain && !YAML_RESERVED.test(value)) return value;
  return JSON.stringify(value);
}

/** Formats a playbook as readable Markdown with YAML frontmatter for `<home>/playbooks/<slug>.md`. */
export function formatPlaybookMarkdown(playbook: Omit<Playbook, "filePath">): string {
  const keywords = playbook.keywords.map(yamlScalar).join(", ");
  const frontmatter = [
    "---",
    `slug: ${playbook.slug}`,
    `title: ${yamlScalar(playbook.title)}`,
    `scope: ${yamlScalar(formatPlaybookScope(playbook.scope))}`,
    `keywords: [${keywords}]`,
    `version: ${playbook.version}`,
    `enabled: ${playbook.enabled}`,
    `updatedAt: ${yamlScalar(playbook.updatedAt)}`,
    "---",
  ].join("\n");
  return `${frontmatter}\n\n${playbook.content.trimEnd()}\n`;
}
