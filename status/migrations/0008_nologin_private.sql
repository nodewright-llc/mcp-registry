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

-- Known security problems trial: private table.
-- Intended to be appended to status/migrations/0008_nologin_private.sql on PR #158,
-- so only one migration is applied. Do not create a separate migration file.
-- Stores one row per reported issue. The full entry (packages, affected versions,
-- repositories, sources, status, exclusions) is kept as JSON in entry_json.
-- Every row starts unreviewed and private. Nothing here is served publicly.
-- The code that reads this table must no-op safely if the table does not exist.
-- No data is inserted by this migration.

CREATE TABLE IF NOT EXISTS known_issues_private (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review_status = 'unreviewed'),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility = 'private'),
  checked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
