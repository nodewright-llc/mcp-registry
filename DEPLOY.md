# Deploy order

Production deploys of the two Workers run from GitHub Actions when code lands on `main`. The workflow (`.github/workflows/deploy-workers.yml`) checks that the run is this repo on the current tip of `main`, runs `npm test`, then deploys both Workers with Wrangler. It uses the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and the bindings in the two `wrangler.toml` files. It does not run on pull requests or forks. Record the new version id and the previous version id for each Worker from the Actions log.

A manual deploy is the same workflow: Actions → Deploy Workers → Run workflow, on `main`. A re-run of an old workflow run fails unless that run's commit is still the current tip of `main`.

If a deploy job skips because deploy is disabled or a rollback is queued or running, that Worker is not shipped. The run can still show green. The Actions log and step summary say `SKIPPED, not deployed` for that Worker. After deploy is re-enabled, the next push to `main` or a manual deploy ships it.

npm publish and official MCP Registry publishing on `v*` tags stay in `publish.yml` and still wait for Ryan as reviewer on the `npm-publish` environment.

The status Worker still checks servers if migration 0002 is missing: it skips the tool-change writes and the feeds come back empty. If migration 0003 is missing, daily rollups stay on the old columns and state transitions are skipped. If migration 0004 is missing, trust-signal writes are skipped and public status output stays the same. Apply the migrations first so those writes are stored. The deploy workflow does not apply D1 migrations.

## How merge leads to deploy

```
PR opened
  -> CI tests (Node 18 / 20 / 24)
  -> gates at the exact head SHA
  -> merge to main
  -> Deploy Workers workflow
       -> guard: this repo, refs/heads/main, current tip of main
       -> npm test
       -> deploy MCP Worker
       -> deploy status Worker
       -> health-check whichever Worker deployed (retry, then fail the job)
```

Pull requests run a **Worker preview** job: a dry-run of both Worker uploads, then each Worker locally, hitting `/health` and `/status/about`.

## First-time setup (already done for mcp.nodewright.com)

Do these in this order when standing up a new account.

### 0. Confirm Workers Paid

Confirm the Cloudflare account is on Workers Paid before deploying the status Worker. A run checks up to 100 remotes, which needs the Paid subrequest limit.

### 1. database id, then migrations 0002 and 0003

`status/wrangler.toml` already has the live `nodewright-mcp-status` D1 `database_id`. Do not create a second database.

Then apply `status/migrations/0002_tool_changes.sql`, `status/migrations/0003_permanent_telemetry.sql`, and `status/migrations/0004_trust_signals.sql`.

Ryan-only, changes the live database (agents never run it):

```sh
npx wrangler d1 migrations apply nodewright-mcp-status --remote
```

Run that from the `status/` folder.

### 2. Signing secret

On the status Worker `nodewright-mcp-status`, set the secret `FEED_SIGNING_PRIVATE_KEY` through the Cloudflare API. The value is a PKCS#8 PEM Ed25519 private key. Generate it locally and do not commit it:

```sh
openssl genpkey -algorithm ED25519 -out feed-private.pem
```

After the secret is set, delete `feed-private.pem` or put it in a vault. Do not leave it on disk. The Worker derives the public key. It is shown on `/status/about` and `/status/feeds/public-key.txt`. Copy the SHA-256 fingerprint of that raw key into the README section "Feed signing fingerprint". Until the secret is set, feeds are served with the signature header `unsigned`. Wrangler deploys do not delete existing Worker secrets.

Ed25519 signing uses `node:crypto` under `nodejs_compat`. Confirm a deployed feed is actually signed (the header is not `unsigned`) before publishing the fingerprint. If the Workers runtime rejects the key, feeds stay unsigned and the status checks still run.

### 3. Status Worker

The status Worker uses the bindings in `status/wrangler.toml` (`STATUS_DB`, `ARCHIVE_BUCKET` for R2 `mcp-status-archive`, `STATUS_METRICS`, `STATUS_CANARY_URLS`, crons, and the `mcp.nodewright.com` routes). `workers_dev` stays off.

### 4. `/mcp` Worker

The hosted MCP Worker uses the bindings in the root `wrangler.toml`. It serves `/mcp` and the pages `/privacy`, `/terms` and `/support`.

## Rollback

Each Worker rolls back on its own. Rolling the status Worker back to the previous version is safe without undoing migration 0002. The new tables and columns can stay.

1. Disable deploy-workers.yml.
2. Cancel or wait for every queued or running Deploy Workers run (`gh run list --workflow deploy-workers.yml`, then `gh run cancel <id>`).
3. Run rollback-workers.yml.
4. Check again that no deploy run started.

```sh
gh workflow disable deploy-workers.yml
gh run list --workflow deploy-workers.yml
gh run cancel <id>
```

Then open Actions → Rollback Workers → Run workflow on `main`. Set worker to `mcp` (`nodewright-mcp-registry`), `status` (`nodewright-mcp-status`), or `both`. The worker input is required. Leave `version_id` empty to restore the previous version, or paste a version id from the deploy log. A version id can be used with `mcp` or `status` only, not with `both`. After a partial `both` rollback, retry only the failed Worker.

```
bad version live
  -> gh workflow disable deploy-workers.yml
  -> cancel or wait for every Deploy Workers run
  -> Run Rollback Workers on main
  -> Wrangler restores the previous version
  -> health check
  -> check again that no deploy run started
```

Deploy and rollback share one concurrency group with `queue: max`, so a push cannot cancel or replace a waiting rollback, and the two cannot overlap.

After the fix is on `main`, re-enable the workflow, then let the next push or a manual deploy ship it:

```sh
gh workflow enable deploy-workers.yml
```

The rollback job does not disable the workflow itself. That would need `actions: write`, and this workflow stays at `contents: read`.

The same restore can be done through the Cloudflare API by creating a deployment that sends all traffic to the previous version id:

```sh
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/nodewright-mcp-status/deployments" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"strategy":"percentage","versions":[{"percentage":100,"version_id":"PREVIOUS_VERSION_ID"}]}'
```

Use the same call with `nodewright-mcp-registry` to roll back the `/mcp` Worker.
