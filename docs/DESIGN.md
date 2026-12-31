# Design and architecture principles

This document describes how the pieces in this repository fit together, and the tradeoffs those pieces already make. It is not a spec for unbuilt features.

## Pieces

| Piece | Where | Role |
| --- | --- | --- |
| Shared core | `lib/core.mjs`, `lib/health.mjs`, `lib/skills.mjs` | Tools, registry client, official-vendor allowlist, health probes, read-only Skills extension |
| Stdio server | `server.mjs`, npm package `nodewright-mcp-registry` | Same tools on the local machine. Collects nothing. |
| Hosted MCP Worker | `remote/worker.mjs`, root `wrangler.toml` | Streamable HTTP at `/mcp` on `mcp.nodewright.com`. Also `/`, `/health`, `/privacy`, `/terms`, `/support`. |
| Local HTTP runner | `remote/node.mjs` | Same handler as the Worker, for local testing. No rate limit, no cache, no analytics. |
| Status Worker | `status/`, `status/wrangler.toml` | Separate Worker for `/status*`, sitemaps, and `robots.txt`. D1 plus two crons. |

The npm package ships the stdio server, `lib/`, `skills/mcp-registry/SKILL.md`, and `llms-install.md`. It does not ship `remote/` or `status/`.

## MCP server and registry

`lib/core.mjs` is transport-free. Stdio and Streamable HTTP both call `handleRequest`. Registry reads go only to `https://registry.modelcontextprotocol.io`. Absolute URLs, protocol-relative URLs, and redirects that leave that origin are refused. Registry response bodies are capped at 1 MiB. Each registry fetch times out at 20 seconds, with limited retries.

Search is a name substring of 3 to 100 characters. Spellings with spaces, hyphens, and underscores are normalized. Official results are those whose namespace equals an allowlisted vendor namespace exactly. Look-alike namespaces are not official. Repository URLs are not used for that flag, because the registry does not verify them.

`search_servers` and `get_server` also read the public status summary (`/status/api/summary.json`, paged) and attach live `health` plus hostname/timestamp `trust` signals. That fetch uses a short timeout and a ~90 second in-memory cache. If status is slow, errors, or returns bad JSON, the registry result still returns with `health: null`. The hosted Worker reads the summary through the free `STATUS_WORKER` Service Binding, because a same-zone public fetch of `mcp.nodewright.com` does not reach the status Worker. CLI, stdio, and tests without that binding still use global `fetch`.

`check_server_health` looks up one exact server name, then probes only that entry's `remotes`. The caller cannot pass a URL. Each remote gets one unauthenticated request. The response body is not read. Redirects are not followed. At most 5 remotes are checked, 3 at a time, with a 4 second timeout and a 5 minute in-memory cache.

The hosted Worker is stateless: one JSON-RPC message per `POST /mcp`, no sessions. CORS allows any origin because the endpoint has no credentials or cookies. `GET /health` is static and does not call the registry.

The Worker caches successful registry responses and finished `search_servers` results for 5 minutes, in isolate memory and in `caches.default` on the custom domain. Results can be up to 5 minutes old.

## Status feed and data pipeline

The status Worker is a second process on the same hostname. A bug or CPU spike there cannot take `/mcp` down. Each Worker deploys and rolls back on its own.

Tracked servers live in `status/tracked.json` and D1. The probe cron runs every minute except 7, 17, 22, 37 and 52: at most 100 checks per run, 12 at a time, at most 2 remotes per host. Cadence is 10 minutes, 60 minutes, or 24 hours by tier. The daily cron at `17 3 * * *` rolls up history, prunes old rows, recomputes which pages are indexable, and refreshes registry metadata for servers already tracked. It does not add new servers by itself.

For streamable HTTP, the checker tries MCP `2026-07-28` (`server/discover`, then `tools/list`), then falls back to `initialize` with `2025-06-18`. It stores SHA-256 hashes of tool fields, not description text. Public feeds at `/status/feeds/changes.json`, `.atom`, and `.rss` carry hashes, tool names, change type, changed field names, and timestamps. Feeds also include newly required input names and changes to safety labels. Those labels are the server's own claims. Feeds are signed with Ed25519 when the Worker secret `FEED_SIGNING_PRIVATE_KEY` is set. Without that secret, the signature header is `unsigned`.

Status pages are plain HTML strings. Every registry value is escaped. JSON-LD escapes `<`. Pages are cached. There are no cookies. Cloudflare Web Analytics (cookieless) counts page visits on the public status pages and /claude. It does not run on /smithery.

## Key tradeoffs

- **Zero runtime dependencies.** The package and both Workers use Node 18+ and web-standard APIs (`nodejs_compat` on Workers). There is no install step and no separate build. The cost is hand-written HTTP, HTML, and SQL.
- **Two Workers, one hostname.** Isolation and independent rollback beat a single deploy unit. The cost is two configs and a path split: `/mcp` stays on the first Worker.
- **Read-only aggregator.** Neutrality and a small attack surface beat becoming a publisher or a scanner. The cost is that this project cannot fix bad upstream metadata.
- **Exact namespace allowlist.** Fewer false "official" labels beat guessing from similar names. The cost is that a vendor missing from the list gets no official results.
- **Caller cannot supply a probe URL.** SSRF risk stays bounded to registry-listed remotes. The cost is that `check_server_health` cannot test an unpublished URL.
- **Short caches and approximate rate limits.** The free-plan Worker stays cheap and available. The cost is that search results and health answers can be a few minutes stale, and a short burst can exceed 600 requests per minute per IP per Cloudflare location.
- **Hashes, not tool descriptions, in the change feed.** A signed feed can show that a tool list changed without storing publisher prose. The cost is that a consumer cannot reconstruct the old description from the feed.
- **Status honesty over speed.** Three failures over at least 15 minutes, a confirmation re-check, and a 30% circuit breaker delay a "down" label. The cost is that a real outage is not shown as down on the first failed probe.
