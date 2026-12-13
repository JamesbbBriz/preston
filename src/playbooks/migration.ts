/**
 * Schema for versioned Markdown Playbooks. Appended to the numbered migrations in
 * `src/store/migrations.ts`; never edit it once released.
 */
export const PLAYBOOKS_MIGRATION = `
  CREATE TABLE playbook_versions (
    slug TEXT NOT NULL,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_path TEXT,
    keywords TEXT NOT NULL,
    content TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (slug, version)
  );
`;
