# AGENTS.md

Rules for any agent working in this repo.

Product, design, and security principles: `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md`.
Local verify steps: `.claude/skills/verify/SKILL.md`.

## Deploys
- Deploy only through the Cloudflare API, with the same bindings as the config:
  - hosted MCP Worker: `wrangler.toml` at the repo root (`workers_dev = true`);
  - status Worker: `status/wrangler.toml` (its `STATUS_DB` D1 binding, its crons and routes, and `workers_dev = false`).
- Never deploy, publish, roll back, delete or set secrets with the Wrangler CLI. A test fails if any file says to.
- Commands marked "Ryan-only, changes the live database" are never run by agents. A test fails if a live D1 command (d1 create, or any d1 command with `--remote`) appears without that warning on its line or in the 6 lines before it.
- Record the new version id and the rollback (previous) version id.

## Merge and deploy rules
- Every change goes through a PR.
- One independent second-model review pass at the PR's full 40-character head SHA.
- No merge or deploy until Ryan types an OK naming that SHA.
- After merging, add a merge proof row in the Notion Team Log.

## Search data stays private
- Search query text, user agents and IPs never go into commits, tests, fixtures, PRs, issues or logs.
- Use made-up example words in tests.

## Verify
- `npm test` (no install needed).
