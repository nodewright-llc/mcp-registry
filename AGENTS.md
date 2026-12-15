# AGENTS.md

Rules for any agent working in this repo.

## Deploys
- Deploy only through the Cloudflare API, with the same bindings as the config:
  - hosted MCP Worker: `wrangler.toml` at the repo root;
  - status Worker: `status/wrangler.toml` (its `STATUS_DB` D1 binding and its crons).
- Never deploy, roll back or delete with the Wrangler CLI. A test fails if any file says to.
- Record the new version id and the rollback (previous) version id.

## Merge and deploy rules
- Every change goes through a PR.
- One Gemini review pass at the PR's full 40-character head SHA.
- No merge or deploy until Ryan types an OK naming that SHA.
- After merging, add a merge proof row in the Notion Team Log.

## Search data stays private
- Search query text, user agents and IPs never go into commits, tests, fixtures, PRs, issues or logs.
- Use made-up example words in tests.

## Verify
- `npm test` (no install needed).
