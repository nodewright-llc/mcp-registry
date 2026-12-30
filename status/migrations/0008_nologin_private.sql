-- Private trial of anonymous tool listing. No descriptions or response bodies.
-- Apply locally:
--   npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings.

CREATE TABLE IF NOT EXISTS nologin_private (
  remote_id INTEGER PRIMARY KEY,
  server_name TEXT NOT NULL,
  label TEXT NOT NULL,
  stage TEXT,
  http_status INTEGER,
  tool_count INTEGER,
  write_tool_count INTEGER NOT NULL DEFAULT 0,
  priority_tool_count INTEGER NOT NULL DEFAULT 0,
  list_hash TEXT,
  reasons_json TEXT,
  prev_signin INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  confirmed_at TEXT,
  classifier_version INTEGER NOT NULL,
  override_code TEXT
);

-- Room for one more private trial table in this same migration, so Ryan
-- applies a single migration. Add its CREATE TABLE IF NOT EXISTS below.
