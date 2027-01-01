# AGENTS.md

Rules for any agent working in this repo.

Product, design, and security principles: `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md`.
Local verify steps: `.claude/skills/verify/SKILL.md`.
Folder-specific rules: `.claude/rules/` (load when matching files are opened).

## Deploys
- Production deploys of the two Workers run from GitHub Actions (`.github/workflows/deploy-workers.yml`) on push to `main`, and from a manual `workflow_dispatch` on `main`. Every deploy ships both Workers. The workflow uses Wrangler with the same bindings as the config:
  - hosted MCP Worker: `wrangler.toml` at the repo root (`workers_dev = true`);
  - status Worker: `status/wrangler.toml` (its `STATUS_DB` D1 binding, its crons and routes, and `workers_dev = false`).
- GitHub Actions authenticates with the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Do not deploy from pull requests or forks.
- Agents never deploy, publish, roll back, delete or set secrets with the Wrangler CLI from a laptop or agent shell. A test fails if any file other than the named deploy steps in `deploy-workers.yml` and the named rollback steps in `rollback-workers.yml` says to.
- Commands marked "Ryan-only, changes the live database" are never run by agents. A test fails if a live D1 command (d1 create, or any d1 command with `--remote`) appears without that warning on its line or in the 6 lines before it.
- Record the new version id and the rollback (previous) version id. The deploy workflow prints both in the Actions log.
- Rollback: 1) Disable deploy-workers.yml. 2) Cancel or wait for every queued or running Deploy Workers run (`gh run list --workflow deploy-workers.yml`, then `gh run cancel <id>`). 3) Run rollback-workers.yml on `main` with a required worker (`mcp`, `status`, or `both`). 4) Check again that no deploy run started. After the fix is on `main`, re-enable deploy with `gh workflow enable deploy-workers.yml`. Details: `DEPLOY.md`.

## Merge and deploy rules
- Every change goes through a PR.
- One independent second-model review pass at the PR's full 40-character head SHA.
- Merges and Worker deploys may happen without a per-PR yes when every gate passes at the exact head SHA: CI green, Reviewer PASS plus an independent second check PASS, the preview works, a known one-step rollback, no secrets in the diff, and no billing, auth-secret or data-deletion change.
- If any gate fails or is missing, do not merge or deploy, and fix it or ask Ryan.
- After merge: if live fails, roll back in one step and log it; add a Team Log merge-proof row; send a plain-English change note to Ryan.
- npm releases still wait for Ryan in npm-publish, and spending money needs Ryan's yes. Billing, auth-secret and data-deletion changes need Ryan's own OK on the exact head SHA. Official MCP Registry publishing on `v*` tags stays as it is.
- The standing approval doesn't override existing protected-file or new-package rules.
- An "OK'd by Ryan" line in the PR description no longer counts for protected files. A row in the Notion Approvals database is required, with Type Merge, Status Approved, the full 40-character head SHA in Exact item ID, and this repo and PR number in Item (for example "Merge owner/name #12: ..."). Never add that row without Ryan's own words.

## Search data stays private
- Search query text, user agents and IPs never go into commits, tests, fixtures, PRs, issues or logs.
- Use made-up example words in tests.

## Verify
- `npm test` (no install needed).
