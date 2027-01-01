# MCP server status: methodology, limits, opt-out

The status pages at `https://mcp.nodewright.com/status` (code in `status/`,
setup in [status/README.md](../status/README.md)) show whether the remote
endpoints of a curated set of MCP Registry servers answer.

## What is checked

- Only the public `remotes[]` URLs that publishers list in the official MCP
  Registry, for servers in `status/tracked.json` and servers a discovery
  slice later discovers. Never arbitrary URLs. Discovery runs every 15
  minutes and skips `deleted`, `deprecated`, package-only, test/template
  names, and servers `tierFor` rejects; it adds tier 1, tier 2, and tier 3 servers up
  to 40,000 tracked remotes, at most 3,000 new servers per UTC day
  (`discover_day`, `discover_day_count`). Each slice walks at most 3 recent
  pages and 12 backfill pages. Newly discovered remotes get `next_check_at`
  spread across the next 24 hours. Discovery state lives in `meta` keys
  `discover_recent_since`, `discover_recent_cursor`,
  `discover_backfill_cursor`, and `discover_last_run` (saved on a successful
  discovery run).
- Unauthenticated requests only, through the same SSRF guard as
  `check_server_health` (`lib/health.mjs`): https on 443/8443 only, no
  credentials, no private or metadata hosts, redirects not followed, 4 s
  timeout per request, response bodies capped at 256 KiB.
- Streamable HTTP tries MCP `2026-07-28` first (`server/discover`, then
  `tools/list`, stateless, version and client capabilities in `_meta`,
  `MCP-Protocol-Version` and `Mcp-Method` headers). If that is not a modern
  MCP response, it falls back to `initialize` with protocol `2025-06-18` and
  then `tools/list`. It never calls `tools/call`.
- After a 401 or 403, the checker reads OAuth discovery metadata
  (`/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-authorization-server`, at most two GETs). Documents
  must be JSON with public HTTPS endpoint URLs. No test account is used.
- SSE endpoints get a GET for reachability only. Their bodies are not kept.
- `check_server_health` is unchanged: one `initialize` (or SSE GET), body
  unread. The tool-list read is only the status checker.
- User-Agent: `NodeWright-MCP-Status/1.0 (+https://mcp.nodewright.com/status/about)`.
- Cadence: Tier 1 (vendors' own verified namespaces, at most 150 remotes)
  every 10 min, Tier 2 (active known servers, at most 1,500 remotes) every
  60 min, Tier 3 (long-tail, the remaining remotes up to 40,000) every 24 h,
  ±10% jitter; at most 100 checks per run, 12 at a time, and 2 remotes per
  host per run. At those caps the hourly load is about 3,998 checks, under
  the 5,500 checks/hour probe budget. Probe runs skip minutes 7, 17, 22, 37 and 52 so they never
  share a minute with discovery or the daily job. A tool-list
  read adds a few HTTP calls to that same host. An OAuth discovery read
  adds at most two GETs after a 401 or 403. An endpoint that keeps answering
  a plain 403 (no OAuth challenge) is checked every 24 h whatever its tier,
  and its page and `checkInterval` say 24 hours. The account is on Workers
  Paid, which is why a run can do 100 checks. Caps are 40,000 tracked remotes.

## What a check means

| Result | Counts as |
| --- | --- |
| 2xx, or 401/403 (with or without an OAuth challenge) | ok: it answered |
| timeout, unreachable, 5xx | failure |
| 429 | neither: back off ≥ 1 h (or `Retry-After`), not logged, not in uptime |
| 404, 405, other 4xx, redirect | answered, unexpected: never "down"; 3 in a row = degraded |
| URL refused by the SSRF guard | not checked |

Uptime means "it answered". A 404, another unexpected 4xx or a redirect is
stored as an answered check, so an endpoint can be Degraded with 100% uptime.
This is on purpose for now: `daily` rows are kept permanently under this
definition, and changing it would mix two meanings in one percentage.

## States

- **Up**: answered (an auth challenge counts). Not a claim that tools work.
- **Degraded**: 1-2 failures in a row, p50 over 3 s across recent checks, or 3
  unexpected answers in a row.
- **Failure reason**: when the last check was not healthy, pages and
  `/status/api/summary.json` show one of: SSL expired, HTTP 5xx, Broken OAuth
  config, MCP handshake error, Timeout, DNS / dead domain. Healthy servers
  have `failure_reason: null`.
- **Not reachable** ("down"): ≥ 3 consecutive failures spanning ≥ 15 minutes,
  including a confirmation re-check 5-10 min after the 2nd failure.
- **Up again**: 2 consecutive oks after degraded or down (1 from unknown).
- **Unknown**: never checked, or not checked for 3× its interval (our checker
  stalled). Never shown as down. An endpoint waiting for its planned 24 h
  recheck after repeated plain 403s, or in 429 backoff, keeps its last state.
  A 403 recheck that is more than 30 minutes overdue does turn Unknown.

A server with several endpoints gets one headline state. A legacy endpoint
(SSE transport, or a URL path ending in `/sse`) is secondary when the server
also lists another endpoint:

| Main endpoints | Legacy endpoint | Headline |
| --- | --- | --- |
| up | anything | Reachable |
| degraded | anything | Degraded |
| down | up or degraded | Degraded, never plain Reachable |
| down | down, unknown or blocked | Not reachable |
| unknown or blocked | any | all endpoints count equally |

Endpoints that count equally: all the same state gives that state, any down or
degraded gives Degraded, otherwise any up gives Reachable. Server-level uptime,
check counts and the daily chart cover the main endpoints only. The rule lives
in `headlineRemotes()` (`status/src/state.mjs`) and, for the counters and
`summary.json`, in SQL in `visibleServersSql()` (`status/src/db.mjs`). A test
compares the two.

Circuit breaker: if at least 30% of one run's probes of previously healthy
remotes fail (up or degraded with no failure streak, minimum 5 such probes),
or most configured canaries fail, the run is treated as our own network
problem: those new failures are not recorded and no counter moves; the
remotes are re-queued 5-10 minutes later. Remotes that were already failing
don't count toward the 30% and are never held back, so a few permanently dead
servers can't keep the breaker tripped and still reach "Not reachable" on
their normal schedule.

## SEO rules

A server page is indexable only if it is Tier 1 or 2, its description has at
least 40 characters, it has at least 24 h of check history, and it is not
opted out. Everything else is `noindex,follow` and left out of the sitemap.
Registry text is untrusted: it is HTML-escaped everywhere and labeled as
publisher-supplied; JSON-LD escapes `<`. No ratings in structured data, and no
live status in structured data.

## Data kept

Hot D1 keeps raw `checks` (plus the list hash, tool count and protocol version
when a list was read) for 30 days. Completed UTC days are copied first to the
R2 bucket `mcp-status-archive` as gzipped NDJSON at
`checks/YYYY/MM/YYYY-MM-DD.ndjson.gz`. If `ARCHIVE_BUCKET` is not bound
(local runs and tests), the upload is skipped and D1 still prunes by age. If
the bucket is bound and an upload fails, that day's raw `checks` stay in D1.
`daily` rollups (including `auth_fail`, `timeout`, `http_5xx`, `other_fail`,
and `p95_latency_ms`), `tool_changes`, and `state_transitions` are kept
permanently. `runs` stay 8 days. The newest 3 tool-list snapshots per remote
are kept. These records contain no cookies, no visitor counts and no raw IP addresses. Separately,
Cloudflare Web Analytics (cookieless) counts page visits on the public status pages and /claude.
It does not run on /smithery. Each tool has
five SHA-256 hashes: name and title together, description, input schema,
output schema, and annotations. A change event names which of those hashes
changed. Snapshots also keep required input names and only four boolean
annotation values when present (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`). Raw descriptions and full schemas are
discarded. These extra values do not affect hashes. An unchanged scan
fills in missing baseline data without emitting an event.

For existing tools, `tool_changes.fields_json` can hold `safetyChanges`
(previous and current booleans using MCP defaults for missing hints,
with null for unspecified values in older rows), `addedRequired`
(up to five publishable names or name hashes) and `addedCount`. Both
changes share one `changed` row. The `change_type` column stays the same.
For these changes, `fields_json.changeTypes` and the JSON feed event's
`changeTypes` array contain `safety_label_changed` for a safety hint change,
`breaking_input_change` for a newly required input, or both in that order.
Older rows may omit the array. New required inputs remain breaking.
Feeds (`changes.json`, `changes.atom`, `changes.rss`) describe both changes
in plain words, alongside field names, hashes and timestamps. Events with these changes
include a `labels` array in JSON. The JSON feed is paged with a `next` link.

## Opt-out

Open a `status-optout` issue on `nodewright-llc/mcp-registry`. Within 48 h the
host (and its subdomains) is added to `optouts` and never probed again; its
pages say the owner asked not to be monitored.

## Known limits

- One vantage point per run (whichever Cloudflare location runs the cron).
- Workers Paid cadence: 100 probes on every minute except 7, 17, 22, 37 and 52, enough for
  the reachable public remote set at the tier intervals above.
- `/status` pages and `/status/api/summary.json` include `uptime_7d` and
  `uptime_30d` (0-100, or null when there is no history), `latency_ms`, and
  whether a recent tool-list change was breaking (tool removed, renamed, or
  a new required input on an existing tool). `checks_7d`, `checks_30d` and
  `first_checked_at` give the sample size and history length behind those
  percentages. `/status/api/<slug>.json` has the same per endpoint, plus
  `checks_24h`. A 100% from a handful of checks is not a long record, so read
  the counts too. Pages show the count in brackets after each percentage.
- `/status/api/summary.json` returns one page of servers (default 500, max
  1,000) plus aggregate counts.
- `/status/map` is the live ecosystem map. `/status/api/map.json` returns every
  visible monitored server in one compact payload, classified into ecosystem
  categories from registry name, title and description.
- Remote URLs that a tracked server drops from the registry stay tracked
  until removed from D1 by hand (the daily sync only adds and refreshes).
- The status site focuses on verifiable provenance and neutrality. Install
  counts and popularity leaderboards can be faked, so they are not used.
  Provenance data and signed change diffs are objective facts, not a safety
  verdict, a security audit, or a malware scan. A listed repository or a
  verified namespace does not mean the code is safe. A server that is not
  listed is not suspicious for that reason.

