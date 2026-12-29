-- Team Drift Alerts setup: Stripe billing link, private management token,
-- and processed Stripe event ids. Adds columns and one table only.
-- Apply locally:  npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings.

-- Stripe Checkout Session id from the post-payment redirect. Used once to
-- claim the setup page. The management token is stored only as a SHA-256 hash.
ALTER TABLE alert_teams ADD COLUMN stripe_checkout_session_id TEXT;
ALTER TABLE alert_teams ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE alert_teams ADD COLUMN manage_token_hash TEXT;
ALTER TABLE alert_teams ADD COLUMN claimed_at TEXT;
-- When the subscription stopped being paid. Data is deleted 30 days later.
ALTER TABLE alert_teams ADD COLUMN canceled_at TEXT;
-- Stripe "created" time of the newest subscription event applied, so an older
-- event delivered late cannot undo a newer state.
ALTER TABLE alert_teams ADD COLUMN stripe_event_created INTEGER;

CREATE UNIQUE INDEX alert_teams_checkout_session ON alert_teams(stripe_checkout_session_id);
CREATE UNIQUE INDEX alert_teams_manage_token ON alert_teams(manage_token_hash);
CREATE INDEX alert_teams_canceled ON alert_teams(canceled_at);

-- Processed Stripe event ids, for idempotency. Ids only, no payloads.
CREATE TABLE alert_stripe_events (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
