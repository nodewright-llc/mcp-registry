-- Permanent daily failure counters, p95 latency, and state transitions.
-- Apply locally:
--   npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings. Existing tables and columns stay.

ALTER TABLE daily ADD COLUMN auth_fail INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily ADD COLUMN timeout INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily ADD COLUMN http_5xx INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily ADD COLUMN other_fail INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily ADD COLUMN p95_latency_ms INTEGER;

-- Day discovery and day scans for R2 archival.
CREATE INDEX IF NOT EXISTS idx_checks_checked_at ON checks(checked_at, remote_id);

-- One row when a remote's observed state changes. from_state is the previous
-- remotes.state ('unknown' on the first observed change).
CREATE TABLE state_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  remote_id INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  failure_reason TEXT,
  http_status INTEGER
);
CREATE UNIQUE INDEX idx_state_transitions_remote_time ON state_transitions(remote_id, changed_at);
CREATE INDEX idx_state_transitions_time ON state_transitions(changed_at);
