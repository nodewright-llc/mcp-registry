-- Tool-change watch: hashes of tool lists, per-tool hashes, and change events.
-- Descriptions are not stored. Apply locally:
--   npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings.

ALTER TABLE remotes ADD COLUMN spec_version TEXT;
ALTER TABLE remotes ADD COLUMN tool_count INTEGER;
ALTER TABLE remotes ADD COLUMN list_hash TEXT;
ALTER TABLE remotes ADD COLUMN tools_json TEXT;
ALTER TABLE remotes ADD COLUMN tools_checked_at TEXT;

ALTER TABLE checks ADD COLUMN spec_version TEXT;
ALTER TABLE checks ADD COLUMN tool_count INTEGER;
ALTER TABLE checks ADD COLUMN list_hash TEXT;

-- One row when a remote's list hash changes (the first list is the baseline).
CREATE TABLE tool_snapshots (
  id INTEGER PRIMARY KEY,
  remote_id INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  spec_version TEXT NOT NULL,
  tool_count INTEGER NOT NULL,
  list_hash TEXT NOT NULL,
  tools_json TEXT NOT NULL
);
CREATE INDEX tool_snapshots_server ON tool_snapshots(server_name, checked_at);

-- Added, removed and changed tools. tool_name is the name only; no description.
CREATE TABLE tool_changes (
  id INTEGER PRIMARY KEY,
  remote_id INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  spec_version TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('added', 'removed', 'changed')),
  tool_name TEXT NOT NULL,
  tool_hash TEXT,
  previous_hash TEXT,
  list_hash TEXT NOT NULL,
  previous_list_hash TEXT,
  tool_count INTEGER,
  fields_json TEXT
);
CREATE INDEX tool_changes_seen ON tool_changes(seen_at);
CREATE INDEX tool_changes_server ON tool_changes(server_name, seen_at);

-- Public correction log. Rows are appended; published rows are not edited.
CREATE TABLE corrections (
  id INTEGER PRIMARY KEY,
  published_at TEXT NOT NULL,
  summary TEXT NOT NULL
);
