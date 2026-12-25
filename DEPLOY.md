# Deploy order

Production deploys of the two Workers run from GitHub Actions when code lands on `main`. The workflow (`.github/workflows/deploy-workers.yml`) runs `npm test`, then deploys a Worker with Wrangler when that Worker's bundled files changed since its last successful deploy. Diffing against the last deploy, not only the latest push, keeps a replaced pending run from skipping a Worker. It uses the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and the bindings in the two `wrangler.toml` files. It does not run on pull requests or forks. Record the new version id and the previous version id for each Worker from the Actions log.

A manual deploy is the same workflow: Actions → Deploy Workers → Run workflow, on `main`, task `deploy`. A re-run of an old workflow run fails unless that run's commit is still the current tip of `main`.

After a rollback, that Worker is tagged `rollback-hold`. Push deploys skip a held Worker so `main` cannot overwrite the rollback. A manual deploy of that Worker clears the hold.

npm publish and official MCP Registry publishing on `v*` tags stay in `publish.yml` and still wait for Ryan as reviewer on the `npm-publish` environment.

The status Worker still checks servers if migration 0002 is missing: it skips the tool-change writes and the feeds come back empty. Apply the migration first so those writes are stored. The deploy workflow does not apply D1 migrations.

## How merge leads to deploy

```
PR opened
  -> CI tests (Node 18 / 20 / 24)
  -> gates at the exact head SHA
  -> merge to main
  -> Deploy Workers workflow
       -> npm test
       -> deploy MCP Worker if its bundled files changed since its last deploy
       -> deploy status Worker if its bundled files changed since its last deploy
       -> health checks (retry, then fail the job)
```

MCP Worker files: `wrangler.toml`, `remote/`, `lib/`, `skills/`, `package.json`.
Status Worker files: `status/`, `lib/`, `skills/`, `package.json`, `remote/community-install.mjs`.

## First-time setup (already done for mcp.nodewright.com)

Do these in this order when standing up a new account.

### 0. Confirm Workers Paid

Confirm the Cloudflare account is on Workers Paid before deploying the status Worker. A run checks up to 80 remotes, which needs the Paid subrequest limit.

### 1. database id, then migration 0002

`status/wrangler.toml` already has the live `nodewright-mcp-status` D1 `database_id`. Do not create a second database.

Then apply `status/migrations/0002_tool_changes.sql`.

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

The status Worker uses the bindings in `status/wrangler.toml` (`STATUS_DB`, `STATUS_METRICS`, `STATUS_CANARY_URLS`, crons, and the `mcp.nodewright.com` routes). `workers_dev` stays off.

### 4. `/mcp` Worker

The hosted MCP Worker uses the bindings in the root `wrangler.toml`. It serves `/mcp` and the pages `/privacy`, `/terms` and `/support`.

## Rollback

Each Worker rolls back on its own. Rolling the status Worker back to the previous version is safe without undoing migration 0002. The new tables and columns can stay.

One step for either Worker:

1. Open Actions → Deploy Workers → Run workflow.
2. Use branch `main`.
3. Set task to `rollback`.
4. Set worker to `mcp` (`nodewright-mcp-registry`) or `status` (`nodewright-mcp-status`). Use `both` only when both should go back.
5. Leave `version_id` empty to restore the previous version, or paste a version id from the deploy log. A version id can be used with `mcp` or `status` only, not with `both`.

```
bad version live
  -> Run Deploy Workers (rollback, main)
  -> Wrangler restores the previous version
  -> tag the Worker rollback-hold
  -> health check
```

Push deploys skip a Worker while `rollback-hold` is set. Run a manual deploy of that Worker to clear the hold.

The same restore can be done through the Cloudflare API by creating a deployment that sends all traffic to the previous version id:

```sh
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/nodewright-mcp-status/deployments" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"strategy":"percentage","versions":[{"percentage":100,"version_id":"PREVIOUS_VERSION_ID"}]}'
```

Use the same call with `nodewright-mcp-registry` to roll back the `/mcp` Worker.
