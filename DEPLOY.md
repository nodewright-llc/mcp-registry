# Deploy order

Do these in this order. Deploys go through the Cloudflare API only, with the same bindings as the config files. Record the new version id and the previous version id for each Worker.

The status Worker still checks servers if migration 0002 is missing: it skips the tool-change writes and the feeds come back empty. Apply the migration first so those writes are stored.

## 1. Migration 0002

Apply `status/migrations/0002_tool_changes.sql` to the status D1 database `nodewright-mcp-status`.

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

The Worker derives the public key. It is shown on `/status/about` and `/status/feeds/public-key.txt`. Until the secret is set, feeds are served with the signature header `unsigned`.

## 3. Status Worker

Upload the status Worker through the Cloudflare API with the bindings in `status/wrangler.toml` (`STATUS_DB`, `STATUS_METRICS`, `STATUS_CANARY_URLS`, crons, and the `mcp.nodewright.com` routes). `workers_dev` stays off.

## 4. `/mcp` Worker

Upload the hosted MCP Worker through the Cloudflare API with the bindings in the root `wrangler.toml`. It serves `/mcp` and the pages `/privacy`, `/terms` and `/support`.
