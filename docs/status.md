# MCP server status: methodology, limits, opt-out

The status pages at `https://mcp.nodewright.com/status` (code in `status/`,
setup in [status/README.md](../status/README.md)) show whether the remote
endpoints of a curated set of MCP Registry servers answer.

## What is checked

- Only the public `remotes[]` URLs that publishers list in the official MCP
  Registry, for servers in `status/tracked.json`. Never arbitrary URLs.
- One unauthenticated request per remote per check: an MCP `initialize` POST
  (or a GET for SSE), through the same code and SSRF guard as
  `check_server_health` (`lib/health.mjs`): https on 443/8443 only, no
  credentials, no private or metadata hosts, redirects not followed, body
  never read, 4 s timeout.
- User-Agent: `NodeWright-MCP-Status/1.0 (+https://mcp.nodewright.com/status/about)`.
- Cadence: Tier 1 (vendors' own namespaces) every 30 min, Tier 2 every 2 h,
  Tier 3 every 12 h, ±10% jitter; at most 40 probes per run and 2 per host
  per run.

## What a check means

| Result | Counts as |
| --- | --- |
| 2xx, or 401/403 (with or without an OAuth challenge) | ok: it answered |
| timeout, unreachable, 5xx | failure |
| 429 | neither: back off ≥ 1 h (or `Retry-After`), not logged, not in uptime |
| 404, 405, other 4xx, redirect | answered, unexpected: never "down"; 3 in a row = degraded |
| URL refused by the SSRF guard | not checked |

## States

- **Up**: answered (an auth challenge counts). Not a claim that tools work.
- **Degraded**: 1-2 failures in a row, p50 over 3 s across recent checks, or 3
  unexpected answers in a row.
- **Not reachable** ("down"): ≥ 3 consecutive failures spanning ≥ 15 minutes,
  including a confirmation re-check 5-10 min after the 2nd failure.
- **Up again**: 2 consecutive oks after degraded or down (1 from unknown).
- **Unknown**: never checked, or not checked for 3× its interval (our checker
  stalled). Never shown as down.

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

`checks` (raw results) for 8 days, `daily` rollups for 90 days, `runs` for
8 days. No cookies, no tracking scripts, no visitor data. Probes store only
status code, latency and the auth-hint class, never response bodies.

## Opt-out

Open a `status-optout` issue on `nodewright-llc/mcp-registry`. Within 48 h the
host (and its subdomains) is added to `optouts` and never probed again; its
pages say the owner asked us not to monitor it.

## Known limits

- One vantage point per run (whichever Cloudflare location runs the cron).
- Free-plan cadence: about 11,500 probes a day across all tracked remotes.
- Remote URLs that a tracked server drops from the registry stay tracked
  until removed from D1 by hand (the daily sync only adds and refreshes).
