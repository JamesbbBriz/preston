/**
 * Schema for authenticated inbound webhooks and their delivery history.
 * Appended to the numbered migrations in `src/store/migrations.ts`; never edit once released.
 */
export const WEBHOOKS_MIGRATION = `
  CREATE TABLE webhooks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project_path TEXT NOT NULL,
    action_mode TEXT NOT NULL,
    prompt_template TEXT NOT NULL,
    secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    trigger_count INTEGER NOT NULL DEFAULT 0,
    last_triggered_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE webhook_runs (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    payload_summary TEXT NOT NULL,
    outcome TEXT NOT NULL,
    target_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX webhook_runs_by_webhook ON webhook_runs(webhook_id, created_at);
`;
