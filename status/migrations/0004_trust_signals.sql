-- Passive trust-signal shadow store. Rule ids and severities only.
-- Descriptions, error bodies, and matched secret substrings are never stored.
-- Apply locally:
--   npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings. Existing tables and columns stay.

ALTER TABLE remotes ADD COLUMN security_flags_json TEXT;
ALTER TABLE remotes ADD COLUMN security_checked_at TEXT;

CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  remote_id INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  list_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_events_server_seen ON security_events(server_name, seen_at);
CREATE INDEX IF NOT EXISTS idx_security_events_seen ON security_events(seen_at);
