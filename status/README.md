# Live MCP Server Status & Directory (status Worker)

A second Cloudflare Worker, `nodewright-mcp-status`, that serves
`https://mcp.nodewright.com/status*`, `/sitemap.xml`, `/sitemap-status.xml` and
`/robots.txt`. It checks a curated set of remote MCP servers from the official
MCP Registry every few minutes and publishes honest, crawlable status pages
with one-click installs for `https://mcp.nodewright.com/mcp`.

It is **separate from the `/mcp` Worker** (`remote/worker.mjs`, root
`wrangler.toml`). That Worker and the npm package are unchanged. A bug or CPU
spike here can't take `/mcp` down, and each Worker deploys and rolls back on
its own. Design: the spec this implements (§ numbers below), plus
[docs/status.md](../docs/status.md) for methodology.

**Status: live** at https://mcp.nodewright.com/status. "Deploy" below lists
the setup steps, for a redeploy or your own copy.

## What's here

| Path | What |
| --- | --- |
| `worker.mjs` | Worker entry: `fetch` (pages) and `scheduled` (crons) |
| `src/cron.mjs` | Cron dispatch: `0-6,8-16,18-21,23-36,38-51,53-59 * * * *` probes, `7,22,37,52 * * * *` discovery slices, `17 3 * * *` daily job |
| `src/scheduler.mjs` | Due query, ≤80 checks/run, ≤2 per host, 12-way fan-out, opt-outs, circuit breaker, tool-list hashes, one batched D1 write |
| `src/oauth.mjs` | OAuth discovery metadata check after 401/403 (at most 2 GETs) |
| `src/trust-signals.mjs` | Passive in-memory trust-signal rules. Shadow mode writes D1 only |
| `src/failure.mjs` | Plain failure reasons and 7 d / 30 d uptime percentages |
| `src/state.mjs` | Honest-status state machine (3 strikes over ≥15 min, 404/405 never down, 429 backoff) |
| `src/daily.mjs` | Daily rollup (SQL window functions), pruning (including 3 snapshots per remote), indexable recompute, registry metadata sync; discovery slices |
| `src/archive.mjs` | Gzipped NDJSON archive of completed UTC `checks` days to R2 `mcp-status-archive` |
| `src/classify.mjs` | Shared `tierFor` rules and registry status (`deleted` / `deprecated`) |
| `src/map-categories.mjs` | Deterministic ecosystem categories from registry name, title and description |
| `src/map-data.mjs`, `src/map-page.mjs` | Compact map payload and the `/status/map` honeycomb HTML |
| `src/routes.mjs` | HTTP routes, canonical 301s, JSON API, sitemap, robots, badge, `caches.default` |
| `src/pages.mjs`, `src/html.mjs` | Plain string templates; every value escaped; JSON-LD |
| `src/install.mjs` | `installLinks(name, url)` for Cursor, VS Code, Claude Desktop (`mcp-remote`), Claude Code |
| `src/db.mjs` | Read queries for pages, and the SEO `isIndexable` rule |
| `migrations/0001_init.sql` | D1 schema: `servers`, `remotes`, `checks`, `daily`, `runs`, `optouts`, `meta`, `slug_aliases` |
| `migrations/0002_tool_changes.sql` | Tool-list hashes, change events, correction log |
| `migrations/0003_permanent_telemetry.sql` | Daily failure counters, p95 latency, permanent `state_transitions` |
| `migrations/0004_trust_signals.sql` | Shadow `security_events` plus `remotes.security_flags_json` / `security_checked_at` |
| `tracked.json` | The curated list of tracked servers (reviewed in PRs) |
| `testing/fake-d1.mjs` | Test-only D1 look-alike over `node:sqlite` |
| `../scripts/seed-tracked.mjs` | Builds `tracked.json` from the registry (read-only) and `seed.sql` from it |

Reused, not copied: `lib/health.mjs` `probeRemotes()` (probe + SSRF guard) and
`lib/core.mjs` (official-vendor allowlist, registry client, 500-char cap).

## Routes

| URL | Content | Cache |
| --- | --- | --- |
| `/status` | Overview: counts, needs-attention, official vendors, recently changed | 300 s |
| `/status/map` | Live ecosystem map: category honeycomb clusters and live status rings | 300 s |
| `/status/<slug>` | One server: state, failure reason, latency, per-remote uptime 24 h / 7 d / 30 d, p50, auth, registry data, install + connect | 300 s |
| `/status/vendor/<key>` | One allowlisted vendor's servers | 600 s |
| `/status/about` | Methodology, what the tool watch stores, User-Agent, opt-out, signing | 300 s |
| `/status/corrections` | Public correction log | 300 s |
| `/status/feeds/changes.json`, `/status/feeds/changes.atom`, `/status/feeds/changes.rss` | Tool-change feeds (hashes and names only), Ed25519 signature headers. JSON is paged with `next` | 60 s |
| `/status/feeds/servers/<slug>.json` | One server's tool-list history | 60 s |
| `/privacy`, `/terms`, `/support` | Hosted-endpoint privacy, terms and support. Served by the `/mcp` Worker, linked from every status page | 1 h |
| `/status/api/summary.json`, `/status/api/<slug>.json` | JSON, CORS `*`, untrusted-data notice. `summary.json` is paged (`?page=`, `?pageSize=` or `?limit=`, default 500, max 1,000) and includes `total`, `page`, `pageSize`, `nextPage` | 300 s |
| `/status/api/map.json` | Compact map payload for every visible server (not paged): category, state, official, 7-day uptime, latency. No security-signal fields | 300 s |
| `/status/badge/<slug>.svg` | Status badge | 300 s |
| `/sitemap.xml` → `/sitemap-status.xml` | Indexable pages only, `lastmod` = last meaningful change | 1 h |
| `/robots.txt` | Allows `/status`, disallows `/status/api/` and `/mcp`, crawl-delay for non-Google bots | 1 day |

Slug: `io.github.owner/repo` → `io-github-owner--repo` (collisions get `-2`).
Uppercase or trailing-slash URLs 301 to the canonical form. Old slugs in
`slug_aliases` 301 to the new one.

## Budget (Workers Paid)

The account is on Workers Paid: 10,000 subrequests per invocation and no daily
request cap. The batch of 100 checks uses that limit.

| Limit | Value | This Worker |
| --- | --- | --- |
| External subrequests / invocation (Paid) | 10,000 | ≤ 100 checks per probe run. A tool-list read is a few HTTP calls (discover, maybe initialize, at most two `tools/list` pages). A 401/403 adds at most two OAuth GETs. A run stays at or under 800 fetches |
| D1 queries / invocation | 10,000 | Probe run: 2 selects + one batch. Writes use `json_each(?)`, one bound parameter each |
| D1 bound parameters / query | 100 | One JSON parameter per write |
| D1 rows written / month | 50,000,000 | One status update per checked remote. Tool snapshots and changes are a second batch |
| D1 rows read / month | 25,000,000,000 | Pages cached; feeds cached 60 s |
| D1 storage | 5 GB | Daily prune keeps 30 days of checks and 8 days of runs, keeps `daily` rollups, tool-list change events and `state_transitions` permanently, and keeps the newest 3 tool snapshots per remote. Completed UTC check days are archived to R2 `mcp-status-archive` |

At launch, `tracked.json` has the 59 Tier 1 servers. The larger batch and the
every-minute probe cron are what let the directory cover the reachable public
remote set (caps at 40,000 remotes) without a new paid service. Per host, still
at most 2 remotes per run, on the tier interval (10 min / 60 min / 24 h), with
12 probes in parallel. Caps are 150 tier 1 remotes and 1,500 tier 2 remotes so
40,000 tracked remotes stay under 5,500 checks/hour.

## Test locally (no Cloudflare account needed)

From the repo root:

```sh
npm test                                   # whole suite, incl. test/status-*.test.mjs
node --test test/status-*.test.mjs         # status Worker tests only
```

The D1-backed tests need Node 22.13+ (`node:sqlite`); on older Node they are
skipped and the pure-logic tests still run.

Optional, a local Worker with a local D1 (Miniflare, nothing remote). From `status/`:

```sh
node ../scripts/seed-tracked.mjs sql                                   # writes status/seed.sql
npx wrangler d1 migrations apply nodewright-mcp-status --local
npx wrangler d1 execute nodewright-mcp-status --local --file=seed.sql
npx wrangler dev --test-scheduled
# another terminal:
curl "http://localhost:8787/__scheduled?cron=0-6,8-16,18-21,23-36,38-51,53-59+*+*+*+*"  # one probe run (real probes!)
curl "http://localhost:8787/__scheduled?cron=7,22,37,52+*+*+*+*"      # one discovery slice
curl "http://localhost:8787/__scheduled?cron=17+3+*+*+*"               # the daily job
open http://localhost:8787/status
```

`/__scheduled` sends real checks to the tracked servers, exactly as production
would (2026-07-28 first, then the 2025-06-18 initialize fallback, then
`tools/list` when the server answers without a sign-in). Run it a few times only.

## Updating the tracked list

```sh
node scripts/seed-tracked.mjs crawl --tier1-only     # official namespaces only (~65 registry requests)
node scripts/seed-tracked.mjs crawl --max-pages 20   # also Tier 2 candidates (more requests)
# review status/tracked.json by hand: remove placeholders, demote or promote tiers ("tier": 1|2|3)
node scripts/seed-tracked.mjs sql                    # writes status/seed.sql (git-ignored)
```

Then apply `seed.sql` (locally as above, or remotely as in "Deploy" below,
which is Ryan-only because it changes the live database). Re-applying is safe:
metadata and tier are updated, slugs and check history are kept. The daily
cron also refreshes metadata of tracked servers from the registry
(`updated_since`, ≤ 5 pages a day) and adds newly listed remote URLs of tracked
servers. Discovery runs every 15 minutes (`7,22,37,52`): it skips `deleted`,
`deprecated`, package-only, test/template names, and anything `tierFor`
rejects; it inserts tier 1, tier 2, and tier 3 servers up to 40,000 tracked remotes, at
most 3,000 new servers per UTC day (`discover_day`, `discover_day_count`).
Recent updates walk at most 3 pages per slice (`discover_recent_since`,
`discover_recent_cursor`); a backfill walk covers at most 12 pages
(`discover_backfill_cursor`) and restarts when the list ends. Newly discovered
remotes get `next_check_at` spread uniformly across the next 24 hours.
`discover_last_run` is saved on a successful discovery run. Each slice uses
at most 66 registry fetches, including up to 45 for page walks and 21 for
7 direct lookups. The daily job
prunes `tool_snapshots` to the newest 3 rows per remote.

Both jobs also retire an endpoint when its server's latest registry entry no
longer lists the URL. A retired row keeps its history and has `next_check_at`
set to `9999-12-31T23:59:59.999Z`, so it is not checked, shown, alerted on or
counted as tracked. It goes back in the queue if the URL is listed again.

Discovery stops at 40,000 tracked remotes. It pauses at 20,000 and 30,000 for a
usage check, writing a structured log and an Analytics Engine data point to the
existing `STATUS_METRICS` dataset while paused. After each usage check, resume
by setting `DISCOVERY_ACK_LEVEL` in `status/src/config.mjs` (default `0`) to
`20000`, then `30000`. Existing servers continue to be checked while paused.

## Deploy

Run these from the `status/` folder. They touch your Cloudflare account.
Agents never run the commands marked "Ryan-only, changes the live database"
(see `AGENTS.md`).

1. **Create the D1 database** (free tier). Ryan-only, changes the live database:
   ```sh
   npx wrangler d1 create nodewright-mcp-status
   ```
   Copy the printed `database_id` into `status/wrangler.toml`. The live
   `nodewright-mcp-status` id is already in that file.
2. **Apply the schema**. Ryan-only, changes the live database:
   ```sh
   npx wrangler d1 migrations apply nodewright-mcp-status --remote
   ```
3. **Load the tracked servers**. Ryan-only, changes the live database:
   ```sh
   node ../scripts/seed-tracked.mjs sql
   npx wrangler d1 execute nodewright-mcp-status --remote --file=seed.sql
   npx wrangler d1 execute nodewright-mcp-status --remote --command "SELECT COUNT(*) FROM servers; SELECT COUNT(*) FROM remotes;"
   ```
4. **(Optional) Canaries**: put up to 3 known-good public MCP URLs in
   `STATUS_CANARY_URLS` in `wrangler.toml` (comma-separated). Leave it empty
   to rely on the 30% breaker only.
5. **Deploy** (creates the Worker, its two crons, and its routes): on this
   repo, merge to `main` and let `.github/workflows/deploy-workers.yml` deploy
   with the settings in `status/wrangler.toml`. For a new account, upload
   `worker.mjs` and the modules it imports as an ES module Worker through the
   Cloudflare API (Workers script upload), with the same settings as
   `status/wrangler.toml`:
   - name `nodewright-mcp-status`, compatibility date and `nodejs_compat` flag;
   - `STATUS_DB` D1 binding, `STATUS_METRICS` Analytics Engine binding and the
     `STATUS_CANARY_URLS` var;
   - secret `FEED_SIGNING_PRIVATE_KEY`: a PKCS#8 PEM Ed25519 private key,
     set through the Cloudflare API, never committed. Feeds are unsigned
     until it is set. The public key is derived and shown on
     `/status/about` and `/status/feeds/public-key.txt`. See
     [docs/feed-signing.md](../docs/feed-signing.md);
   - `workers_dev = false`: leave the `workers.dev` route off, so the Worker
     serves only on the routes below.

   Then set the same three cron triggers and the routes below. Record the new
   version id and the previous version id (for rollback).
   The routes are `mcp.nodewright.com/status*`, `/sitemap.xml`,
   `/sitemap-status.xml` and `/robots.txt` in zone `nodewright.com`. Cloudflare
   gives Worker routes precedence over a Custom Domain on the same hostname, so
   these paths go to this Worker while `/mcp` (and everything else) keeps going
   to `nodewright-mcp-registry`. If the zone name differs, edit `zone_name`.
6. **Verify**:
   ```sh
   curl -sI https://mcp.nodewright.com/status/about     # 200, from the status Worker
   curl -s https://mcp.nodewright.com/robots.txt
   curl -s -X POST https://mcp.nodewright.com/mcp -H 'content-type: application/json' \
     -H 'accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 200   # /mcp unchanged
   npx wrangler tail nodewright-mcp-status               # watch a cron run (skips :07, :17, :22, :37, :52)
   ```
   `/status` shows "Unknown" until the first runs finish; with 69 remotes,
   all are checked within ~15 minutes.
7. **Usage**: Workers Paid has no daily request cap. Apply
   `0002_tool_changes.sql`, `0003_permanent_telemetry.sql`, and
   `0004_trust_signals.sql` with the other migrations before relying on stored
   tool changes, permanent telemetry, or shadow trust signals.
   Ryan-only, changes the live database:
   ```sh
   npx wrangler d1 migrations apply nodewright-mcp-status --remote
   ```
   Order: [DEPLOY.md](../DEPLOY.md).
8. **Search Console**: after 1-2 weeks of history (pages only become
   indexable after 24 h, and uptime % gets meaningful after ~7 days), submit
   `https://mcp.nodewright.com/sitemap.xml` in Google Search Console and Bing
   Webmaster Tools.
9. **robots.txt**: if the zone uses Cloudflare's managed robots.txt (content
   signals), check that `https://mcp.nodewright.com/robots.txt` still shows
   that block after deploy.

### Opt-outs

When someone opens a `status-optout` issue (template in
`.github/ISSUE_TEMPLATE/`), within 48 hours. Ryan-only, changes the live database:

```sh
npx wrangler d1 execute nodewright-mcp-status --remote --command \
  "INSERT INTO optouts (host, added_at, note) VALUES ('mcp.example.com', datetime('now'), 'issue #123')"
```

The host and all its subdomains are never probed again, and their pages say
the owner asked not to be monitored (noindex). To opt out one server instead
of a host: `UPDATE servers SET opted_out = 1 WHERE name = 'com.example/mcp'`.

### Roll back

1) Disable deploy-workers.yml. 2) Cancel or wait for every queued or running
Deploy Workers run (`gh run list --workflow deploy-workers.yml`, then `gh run cancel <id>`). 3) Run
rollback-workers.yml on `main` with worker `status`. 4) Check again that no
deploy run started. See [DEPLOY.md](../DEPLOY.md). You can also restore the
previous version id through the Cloudflare API, or from the Worker's
Deployments page in the Cloudflare dashboard. To take the status pages down completely, delete the
`nodewright-mcp-status` Worker in the dashboard or through the API; that
removes its routes and crons, and `/mcp` is unaffected. The D1 database stays
until it is deleted separately in the dashboard or through the API.
