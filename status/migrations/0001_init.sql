-- Live MCP Server Status & Directory: initial D1 schema.
-- Apply locally:  npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--                 npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings (2026-12-12T03:17:00.000Z), so they sort as text.

-- Servers we track: a curated subset of the registry (status/tracked.json).
CREATE TABLE servers (
  name TEXT PRIMARY KEY,                 -- registry name, e.g. com.stripe/mcp
  slug TEXT NOT NULL UNIQUE,             -- io.github.owner/repo -> io-github-owner--repo
  title TEXT,
  description TEXT,                      -- capped at 500 chars, untrusted, HTML-escaped on render
  publisher TEXT,
  official INTEGER NOT NULL DEFAULT 0,
  vendor_keys TEXT NOT NULL DEFAULT '',  -- ",stripe," style list of OFFICIAL_NAMESPACES keys
  version TEXT,
  repository_url TEXT,
  registry_updated_at TEXT,
  tier INTEGER NOT NULL CHECK (tier IN (1, 2, 3)), -- 1 = every 30 min, 2 = every 2 h, 3 = every 12 h
  indexable INTEGER NOT NULL DEFAULT 0,  -- passes the SEO quality bar (recomputed daily)
  opted_out INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL,
  removed_at TEXT,
  meta_updated_at TEXT                   -- last metadata change, feeds sitemap lastmod
);

-- Old slugs keep working with a 301 after a rename.
CREATE TABLE slug_aliases (
  old_slug TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

-- One row per remote URL of a tracked server, plus its rolling check state.
CREATE TABLE remotes (
  id INTEGER PRIMARY KEY,
  server_name TEXT NOT NULL REFERENCES servers(name),
  url TEXT NOT NULL,
  transport TEXT NOT NULL,               -- streamable-http | sse
  host TEXT NOT NULL,                    -- lowercased hostname, for the per-host cap and opt-outs
  state TEXT NOT NULL DEFAULT 'unknown', -- up | degraded | down | unknown | blocked
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_successes INTEGER NOT NULL DEFAULT 0,
  consecutive_unexpected INTEGER NOT NULL DEFAULT 0, -- non-auth 4xx (404/405/...) or redirect
  first_failure_at TEXT,                 -- start of the current failure streak
  first_checked_at TEXT,                 -- for the >= 24 h history SEO gate
  last_checked_at TEXT,
  last_ok_at TEXT,
  last_state_change_at TEXT,
  last_http_status INTEGER,
  last_latency_ms INTEGER,
  last_auth_hint TEXT,
  recent_latencies TEXT NOT NULL DEFAULT '[]', -- JSON array, last 6 latencies of answered checks
  next_check_at TEXT NOT NULL,           -- scheduler key
  backoff_until TEXT,                    -- set on 429 / Retry-After
  UNIQUE (server_name, url)
);
CREATE INDEX remotes_due ON remotes(next_check_at);
CREATE INDEX remotes_server ON remotes(server_name);

-- Raw check log, pruned to 8 days (enough for 7-day uptime). 429s are not logged.
CREATE TABLE checks (
  remote_id INTEGER NOT NULL,
  checked_at TEXT NOT NULL,
  auth_hint TEXT NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER,
  ok INTEGER NOT NULL,                   -- 1 = answered (incl. auth challenge, 404/405), 0 = failure
  PRIMARY KEY (remote_id, checked_at)
);

-- Daily rollups kept for 90 days.
CREATE TABLE daily (
  remote_id INTEGER NOT NULL,
  day TEXT NOT NULL,                     -- YYYY-MM-DD
  checks INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  p50_latency_ms INTEGER,
  PRIMARY KEY (remote_id, day)
);

-- Hosts that asked not to be probed (exact host or any subdomain of it).
CREATE TABLE optouts (
  host TEXT PRIMARY KEY,
  added_at TEXT NOT NULL,
  note TEXT
);

-- One row per scheduled probe run, pruned to 8 days. breaker = 1 when the run
-- was treated as our own network problem and failures were not recorded.
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  selected INTEGER NOT NULL,
  probed INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  rate_limited INTEGER NOT NULL,
  breaker INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE INDEX runs_started ON runs(started_at);

-- Small key/value store (registry sync cursor and timestamps).
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
