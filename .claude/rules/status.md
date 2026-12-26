---
paths:
  - "status/**"
  - "scripts/seed-tracked.mjs"
---

# Status Worker

- The checker may call `tools/list`. It never calls `tools/call`.
- Status D1 tests need Node 22.13+ (`node:sqlite`). On older Node they skip and the rest of `npm test` still runs.
- Do not run live D1 commands. Commands marked "Ryan-only, changes the live database" are never run by agents.
- Keep `invocation_logs = false` in `status/wrangler.toml`.
- Do not put `FEED_SIGNING_PRIVATE_KEY` or any other secret in the repo, in logs, or in a PR.
