# Weekly search report (found / not found)

`scripts/search-report.mjs` turns one week of hosted analytics rows into a short report: searches split into bot, owner, likely human and unsure, found vs not found for people, and the top 10 searches that found nothing useful. It makes no network calls. Its output contains real search text, so keep it private: don't commit it, paste it into issues, or post it anywhere public.

## 1. Pull the week's rows (Analytics Engine SQL, Account Analytics: Read)

Weeks run Monday 00:00 to Monday 00:00 in the owner's time zone. For America/Denver in winter that is 07:00 UTC.

```sql
SELECT timestamp, blob1 AS tool, blob2 AS query, blob3 AS status,
       double1 AS results, double5 AS tier, _sample_interval AS si
FROM mcp_registry_tool_calls
WHERE timestamp >= toDateTime('2026-12-07 07:00:00') AND timestamp < toDateTime('2026-12-14 07:00:00')
ORDER BY timestamp ASC
LIMIT 10000
FORMAT JSON
```

Save the response as `rows.json`.

## 2. Optional: user agents for each session (zone HTTP analytics, free plan keeps about 31 days)

For each group of calls (gaps under 2 minutes), query a small window, a few seconds either side, so the rows come back unsampled. Ask only for these fields; never request IP fields.

```graphql
query($zoneTag: string, $from: Time, $to: Time) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    httpRequestsAdaptive(limit: 500, orderBy: [datetime_ASC], filter: {
      datetime_geq: $from, datetime_lt: $to,
      clientRequestHTTPHost: "mcp.nodewright.com", clientRequestPath: "/mcp"
    }) { datetime clientRequestHTTPMethodName userAgent }
  } }
}
```

Put all returned rows in one array and save it as `agents.json`. Only requests in the same second as a logged tool call are used, so other clients hitting `/mcp` nearby do not change the result.

## 3. Optional: owner times

`owner.json` lists times when the owner or the owner's own scripts searched, so they are not counted as demand: `[{ "from": "2026-12-14 18:53:40", "to": "2026-12-14 18:54:00", "note": "post-deploy check" }]`. Keep this file outside the repository.

## 4. Run

```bash
node scripts/search-report.mjs --rows rows.json --agents agents.json --owner owner.json \
  --from 2026-12-07T07:00:00Z --to 2026-12-14T07:00:00Z --label "Dec 7 to 13"
```

Add `--json` for the numbers as JSON.

## Rules

- **Search**: a `search_servers` call with a query and a status other than `input_error`. Counts use `_sample_interval`.
- **Session**: calls with gaps under 2 minutes.
- **Owner**: the session overlaps a time in `owner.json`.
- **Bot**: a probe query (`test`, `hello world`, nonsense, "no-such" canaries), the same argument sent to 3 or more tools within 5 seconds, a session with no valid search, a query repeated 3+ times in the week with nothing else around it, or user agents in those seconds that all name themselves as bots, probes, indexers or checkers.
- **Likely human**: a browser that sent a CORS preflight, a hosted agent user agent (a person driving an agent), 2 or more different real queries in a session, or a follow-up call on a server it was shown.
- **Unsure**: anything else, such as one query with no follow-up. Shown separately, never folded into human.
- **Found**: `match_tier` 1 or 2 (an official server, or a top-3 name that is the query or holds it as whole words). Tier 3 or 4 is not found. Rows from before `match_tier` existed fall back to "returned anything" and are marked unverified.
