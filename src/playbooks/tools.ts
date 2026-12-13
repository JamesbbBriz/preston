import { z } from "zod";
import { ToolError, type ToolRegistry } from "../mcp/tools.js";
import {
  formatPlaybookScope,
  MAX_CONTENT_LENGTH,
  MAX_KEYWORDS,
  MAX_TITLE_LENGTH,
  PlaybookError,
  parsePlaybookScope,
} from "./model.js";
import type { Playbook, Playbooks } from "./service.js";

export interface PlaybookToolDeps {
  playbooks: Playbooks;
  /** Throws unless the Coordinator is answering the user. */
  requireOwnerTurn(): void;
}

const slug = z
  .string()
  .min(1)
  .max(120)
  .describe("Short identifier for the playbook, e.g. 'release-checklist'");
const reason = z.string().trim().min(1).max(200).default("changed in chat");

/** The Coordinator's tools for versioned Markdown playbooks. */
export function registerPlaybookTools(registry: ToolRegistry, deps: PlaybookToolDeps): void {
  const { playbooks } = deps;
  const roles = ["coordinator"] as const;
  const guarded = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PlaybookError) throw new ToolError(err.message);
      throw err;
    }
  };

  registry.add({
    name: "playbook_list",
    description:
      "List saved playbooks (reusable Markdown procedures and checklists). Pass includeDisabled true to also see disabled ones.",
    roles,
    input: z.strictObject({ includeDisabled: z.boolean().default(false) }),
    handler: ({ includeDisabled }) => ({
      playbooks: playbooks.list({ includeDisabled }).map(summarise),
    }),
  });

  registry.add({
    name: "playbook_get",
    description: "Read the full Markdown content and metadata of one playbook.",
    roles,
    input: z.strictObject({ slug }),
    handler: ({ slug: id }) => guarded(() => detail(playbooks.get(id))),
  });

  registry.add({
    name: "playbook_save",
    description:
      "Create or update a versioned Markdown playbook: a reusable multi-step procedure or checklist added to a Worker's guidance when its scope and keywords match. Updating an existing slug records a new version and syncs its Markdown file on disk. Never save passwords, keys or tokens.",
    roles,
    input: z.strictObject({
      slug,
      title: z
        .string()
        .trim()
        .min(1)
        .max(MAX_TITLE_LENGTH)
        .describe("Short name, e.g. 'Release checklist'"),
      content: z
        .string()
        .trim()
        .min(1)
        .max(MAX_CONTENT_LENGTH)
        .describe("Markdown steps or checklist for Workers to follow"),
      scope: z.string().default("global").describe('"global" or "project:<absolute folder>"'),
      keywords: z
        .array(z.string().trim().min(1).max(60))
        .max(MAX_KEYWORDS)
        .default([])
        .describe(
          "Only apply to Goals whose objective or scope mentions at least one of these words (case-insensitive)",
        ),
      enabled: z.boolean().default(true).describe("Whether this playbook is active"),
      reason: z.string().trim().min(1).max(200).default("saved in chat"),
    }),
    handler: (args) => {
      deps.requireOwnerTurn();
      return guarded(() => {
        const saved = playbooks.save(
          {
            slug: args.slug,
            title: args.title,
            content: args.content,
            scope: parsePlaybookScope(args.scope),
            keywords: args.keywords,
            enabled: args.enabled,
          },
          args.reason,
        );
        return detail(saved);
      });
    },
  });

  registry.add({
    name: "playbook_disable",
    description:
      "Turn a playbook off without deleting its history or Markdown file. It can be restored with playbook_rollback or playbook_save.",
    roles,
    input: z.strictObject({ slug, reason }),
    handler: ({ slug: id, reason: why }) => {
      deps.requireOwnerTurn();
      return guarded(() => summarise(playbooks.disable(id, why)));
    },
  });

  registry.add({
    name: "playbook_history",
    description: "Every recorded version of one playbook, newest first.",
    roles,
    input: z.strictObject({ slug }),
    handler: ({ slug: id }) =>
      guarded(() => {
        const current = playbooks.get(id);
        return {
          slug: current.slug,
          versions: playbooks.versions(current.slug).map((v) => ({
            version: v.version,
            enabled: v.enabled,
            title: v.title,
            scope: formatPlaybookScope(v.scope),
            keywords: v.keywords,
            reason: v.reason,
            at: v.createdAt,
          })),
        };
      }),
  });

  registry.add({
    name: "playbook_rollback",
    description:
      "Restore an earlier version of a playbook (recorded as a new version and synced to its Markdown file).",
    roles,
    input: z.strictObject({ slug, version: z.number().int().min(1) }),
    handler: ({ slug: id, version }) => {
      deps.requireOwnerTurn();
      return guarded(() => detail(playbooks.rollback(id, version)));
    },
  });
}

function summarise(playbook: Playbook) {
  return {
    slug: playbook.slug,
    version: playbook.version,
    enabled: playbook.enabled,
    title: playbook.title,
    scope: formatPlaybookScope(playbook.scope),
    keywords: playbook.keywords,
    reason: playbook.reason,
    updatedAt: playbook.updatedAt,
    filePath: playbook.filePath,
  };
}

function detail(playbook: Playbook) {
  return {
    ...summarise(playbook),
    content: playbook.content,
  };
}
