import { z } from "zod";
import type { ConfigManager } from "../config/config.js";
import { ToolError, type ToolRegistry } from "../mcp/tools.js";
import type { WebhookServer } from "./server.js";
import { WebhookError, type WebhookService } from "./service.js";

export interface WebhookToolDeps {
  service: WebhookService;
  server: Pick<WebhookServer, "baseUrl">;
  config: Pick<ConfigManager, "get">;
  /** Throws unless the Coordinator is answering the user. */
  requireOwnerTurn(): void;
}

const webhookId = z.string().min(1).describe("Webhook ID, e.g. wh-3f9a1c0b2d");

const actionModeSchema = z
  .enum(["goal", "notify"])
  .describe(
    '"goal" starts a new Goal in projectPath with the sanitized payload isolated as untrusted data; "notify" broadcasts a concise notice to Channels',
  );

/** The Coordinator's tools for managing authenticated inbound webhooks. */
export function registerWebhookTools(registry: ToolRegistry, deps: WebhookToolDeps): void {
  const { service, server, config } = deps;
  const roles = ["coordinator"] as const;
  const guarded = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof WebhookError) throw new ToolError(err.message);
      throw err;
    }
  };

  registry.add({
    name: "webhook_list",
    description:
      "List every configured inbound webhook (secrets are never returned) and whether the local webhook HTTP listener is currently enabled.",
    roles,
    input: z.strictObject({}),
    handler: () => ({
      listener: {
        enabled: config.get().webhooks.enabled,
        baseUrl: server.baseUrl(),
      },
      webhooks: service.listPublic(),
    }),
  });

  registry.add({
    name: "webhook_create",
    description:
      "Create an authenticated inbound webhook that starts a Goal or notifies Channels when an external system sends HTTP POST to its URL. Supports ?key=<secret> or X-Preston-Signature: sha256=<hmac>. The secret is returned only once here and is registered with redaction so it never leaks to logs or outgoing messages. Inbound payloads are always isolated as untrusted data.",
    roles,
    input: z.strictObject({
      name: z.string().min(1).max(80).describe("Short plain name, e.g. 'CI failure alert'"),
      actionMode: actionModeSchema.default("goal"),
      projectPath: z
        .string()
        .optional()
        .describe("Absolute path of the Project folder (required when actionMode is 'goal')"),
      promptTemplate: z
        .string()
        .max(4_000)
        .default("")
        .describe(
          "Owner instructions for the Goal (required when actionMode is 'goal') or short label for 'notify'. Optional {{payload}} placeholder controls where the sanitized payload envelope sits.",
        ),
      enabled: z
        .boolean()
        .default(true)
        .describe("Whether the webhook accepts deliveries right away"),
    }),
    handler: (args) => {
      deps.requireOwnerTurn();
      return guarded(() => ({
        ...service.create({
          name: args.name,
          actionMode: args.actionMode,
          projectPath: args.projectPath,
          promptTemplate: args.promptTemplate,
          enabled: args.enabled,
        }),
        listenerEnabled: config.get().webhooks.enabled,
      }));
    },
  });

  registry.add({
    name: "webhook_update",
    description:
      "Update an inbound webhook's name, project, action mode, prompt template, or enabled state. Only pass fields that change. Never returns or rotates the secret.",
    roles,
    input: z.strictObject({
      id: webhookId,
      name: z.string().min(1).max(80).optional(),
      actionMode: actionModeSchema.optional(),
      projectPath: z.string().optional(),
      promptTemplate: z.string().max(4_000).optional(),
      enabled: z.boolean().optional(),
    }),
    handler: ({ id, ...patch }) => {
      deps.requireOwnerTurn();
      return guarded(() => service.update(id, patch));
    },
  });

  registry.add({
    name: "webhook_rotate_secret",
    description:
      "Replace an inbound webhook's secret immediately. The previous secret stops working at once and the new secret is returned only once here.",
    roles,
    input: z.strictObject({ id: webhookId }),
    handler: ({ id }) => {
      deps.requireOwnerTurn();
      return guarded(() => service.rotateSecret(id));
    },
  });

  registry.add({
    name: "webhook_delete",
    description:
      "Delete an inbound webhook and its delivery history. Goals it already started are not affected.",
    roles,
    input: z.strictObject({ id: webhookId }),
    handler: ({ id }) => {
      deps.requireOwnerTurn();
      return guarded(() => {
        service.remove(id);
        return { deleted: id };
      });
    },
  });

  registry.add({
    name: "webhook_runs",
    description:
      "Recent inbound deliveries for a webhook: sanitized payload summary, outcome, and any Goal started.",
    roles,
    input: z.strictObject({
      id: webhookId,
      limit: z.number().int().min(1).max(100).default(20),
    }),
    handler: ({ id, limit }) => guarded(() => ({ runs: service.runs(id, limit) })),
  });
}
