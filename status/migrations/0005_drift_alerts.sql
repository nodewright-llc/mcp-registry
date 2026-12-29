-- Team Drift Alerts: who gets alerts, which servers they watch, and the
-- outbox of messages to send. Adds tables only; existing tables stay as they are.
-- Apply locally:  npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings.
--
-- Nothing here is read by public pages, feeds, or the JSON API.

-- One row per subscribing team. stripe_subscription_id links a payer to the
-- team later (Stripe handling is a later change). status is the entitlement:
-- only 'active' teams get alerts.
CREATE TABLE alert_teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stripe_subscription_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive', 'canceled')),
  -- One destination per team: the channel column is single-valued.
  channel TEXT CHECK (channel IS NULL OR channel IN ('slack', 'email')),
  -- AES-GCM ciphertext of the destination (a Slack incoming webhook URL or an
  -- email address), written by encryptDestination(). Never stored in plain text.
  destination_enc TEXT,
  destination_verified_at TEXT,
  -- SHA-256 hex of the unsubscribe token. The token itself is not stored.
  unsubscribe_token_hash TEXT,
  unsubscribed_at TEXT,
  is_staging INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK ((channel IS NULL) = (destination_enc IS NULL))
);

-- Servers a team watches. At most 10 per team (trigger below).
CREATE TABLE alert_watches (
  team_id INTEGER NOT NULL REFERENCES alert_teams(id) ON DELETE CASCADE,
  server_name TEXT NOT NULL REFERENCES servers(name),
  added_at TEXT NOT NULL,
  PRIMARY KEY (team_id, server_name)
);

CREATE TRIGGER alert_watches_max_10
BEFORE INSERT ON alert_watches
WHEN (SELECT COUNT(*) FROM alert_watches WHERE team_id = NEW.team_id) >= 10
BEGIN
  SELECT RAISE(ABORT, 'alert_watches: a team can watch at most 10 servers');
END;

-- Moving a watch to another team must respect the same cap.
CREATE TRIGGER alert_watches_max_10_update
BEFORE UPDATE OF team_id ON alert_watches
WHEN NEW.team_id <> OLD.team_id
  AND (SELECT COUNT(*) FROM alert_watches WHERE team_id = NEW.team_id) >= 10
BEGIN
  SELECT RAISE(ABORT, 'alert_watches: a team can watch at most 10 servers');
END;

CREATE INDEX alert_watches_server ON alert_watches(server_name, team_id);

-- Outbox, dedupe record, and sent log in one table. One row per team and
-- event. event_key is built from the event content, not only its row id,
-- because tool_changes ids can be reused after an opt-out purge.
-- status: pending (waiting for a batch), sending (claimed by a run), sent,
-- or dropped (team no longer eligible, server no longer watched, or older
-- than 48 hours).
CREATE TABLE alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES alert_teams(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  server_name TEXT NOT NULL,
  remote_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('tool_added', 'tool_removed', 'tool_changed', 'down', 'recovered')),
  event_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'dropped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  -- Lease: a run claims pending rows (status 'sending') before it delivers
  -- them. A claim older than the lease time is released back to pending.
  claimed_at TEXT,
  claim_id TEXT,
  queued_at TEXT NOT NULL,
  sent_at TEXT,
  batch_id TEXT,
  last_error TEXT,
  UNIQUE (team_id, event_key)
);
CREATE INDEX alert_outbox_pending ON alert_outbox(status, team_id);
CREATE INDEX alert_outbox_sent ON alert_outbox(team_id, sent_at);
