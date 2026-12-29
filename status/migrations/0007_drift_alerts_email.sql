-- Team Drift Alerts email delivery: destination pause state and encrypted
-- unsubscribe token so alert messages carry a working unsubscribe link.
-- Adds columns only; existing tables and columns stay as they are.
-- Apply locally:  npx wrangler d1 migrations apply nodewright-mcp-status --local  (from status/)
-- Apply remotely (Ryan-only, changes the live database; agents never run it):
--   npx wrangler d1 migrations apply nodewright-mcp-status --remote
-- All times are ISO 8601 UTC strings.

ALTER TABLE alert_teams ADD COLUMN paused_at TEXT;
ALTER TABLE alert_teams ADD COLUMN pause_reason TEXT;
ALTER TABLE alert_teams ADD COLUMN unsubscribe_token_enc TEXT;
