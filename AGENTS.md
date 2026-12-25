# AGENTS.md

Rules for any agent working in this repo.

Product, design, and security principles: `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md`.
Local verify steps: `.claude/skills/verify/SKILL.md`.

## Deploys
- Production deploys of the two Workers run from GitHub Actions (`.github/workflows/deploy-workers.yml`) on push to `main`, and from a manual `workflow_dispatch` on `main`. The workflow uses Wrangler with the same bindings as the config:
  - hosted MCP Worker: `wrangler.toml` at the repo root (`workers_dev = true`);
  - status Worker: `status/wrangler.toml` (its `STATUS_DB` D1 binding, its crons and routes, and `workers_dev = false`).
- GitHub Actions authenticates with the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Do not deploy from pull requests or forks.
- Agents never deploy, publish, roll back, delete or set secrets with the Wrangler CLI from a laptop or agent shell. A test fails if any file other than the deploy workflow says to.
- Commands marked "Ryan-only, changes the live database" are never run by agents. A test fails if a live D1 command (d1 create, or any d1 command with `--remote`) appears without that warning on its line or in the 6 lines before it.
- Record the new version id and the rollback (previous) version id. The deploy workflow prints both in the Actions log.
- One-step rollback: run the Deploy Workers workflow on `main` with task `rollback` and the Worker name. Details: `DEPLOY.md`.

## Merge and deploy rules
- Every change goes through a PR.
- One independent second-model review pass at the PR's full 40-character head SHA.
- Merges and Worker deploys may happen without a per-PR yes when every gate passes at the exact head SHA: CI green, Reviewer PASS plus an independent second check PASS, preview or test run works, one-step rollback known, no secrets in the diff, no billing or data-deletion change.
- npm releases still wait for Ryan's approval in the `npm-publish` environment. Official MCP Registry publishing on `v*` tags stays as it is.
- Spending money always needs Ryan's yes.
- After merging, add a merge proof row in the Notion Team Log.

## Search data stays private
- Search query text, user agents and IPs never go into commits, tests, fixtures, PRs, issues or logs.
- Use made-up example words in tests.

## Verify
- `npm test` (no install needed).
