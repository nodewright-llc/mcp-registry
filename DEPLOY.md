# Deploy order

Do these in this order. Deploys go through the Cloudflare API only, with the same bindings as the config files. Record the new version id and the previous version id for each Worker.

The status Worker still checks servers if migration 0002 is missing: it skips the tool-change writes and the feeds come back empty. Apply the migration first so those writes are stored.

## 0. Confirm Workers Paid

Confirm the Cloudflare account is on Workers Paid before deploying the status Worker. A run checks up to 80 remotes, which needs the Paid subrequest limit.

## 1. database id, then migration 0002

Set `database_id` in `status/wrangler.toml` to the live `nodewright-mcp-status` D1 database before migrating. Do not create a second database.

Then apply `status/migrations/0002_tool_changes.sql`.

Ryan-only, changes the live database (agents never run it):

```sh
npx wrangler d1 migrations apply nodewright-mcp-status --remote
```

Run that from the `status/` folder.

## 2. Signing secret

On the status Worker `nodewright-mcp-status`, set the secret `FEED_SIGNING_PRIVATE_KEY` through the Cloudflare API. The value is a PKCS#8 PEM Ed25519 private key. Generate it locally and do not commit it:

```sh
openssl genpkey -algorithm ED25519 -out feed-private.pem
```

After the secret is set, delete `feed-private.pem` or put it in a vault. Do not leave it on disk. The Worker derives the public key. It is shown on `/status/about` and `/status/feeds/public-key.txt`. Copy the SHA-256 fingerprint of that raw key into the README section "Feed signing fingerprint". Until the secret is set, feeds are served with the signature header `unsigned`.

Ed25519 signing uses `node:crypto` under `nodejs_compat`. Confirm a deployed feed is actually signed (the header is not `unsigned`) before publishing the fingerprint. If the Workers runtime rejects the key, feeds stay unsigned and the status checks still run.

## 3. Status Worker

Upload the status Worker through the Cloudflare API with the bindings in `status/wrangler.toml` (`STATUS_DB`, `STATUS_METRICS`, `STATUS_CANARY_URLS`, crons, and the `mcp.nodewright.com` routes). `workers_dev` stays off.

## 4. `/mcp` Worker

Upload the hosted MCP Worker through the Cloudflare API with the bindings in the root `wrangler.toml`. It serves `/mcp` and the pages `/privacy`, `/terms` and `/support`.

## Rollback

Rolling the status Worker back to the previous version is safe without undoing migration 0002. The new tables and columns can stay. Restore the previous version through the Cloudflare API by creating a deployment that sends all traffic to that version id:

```sh
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/nodewright-mcp-status/deployments" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"strategy":"percentage","versions":[{"percentage":100,"version_id":"PREVIOUS_VERSION_ID"}]}'
```

Use the same call with `nodewright-mcp-registry` to roll back the `/mcp` Worker.
