# Weekly search report (found / not found)

`scripts/search-report.mjs` turns one week of hosted analytics rows into a short report: searches split into bot, owner, likely human and unsure, found vs not found for people, and the top 10 searches that found nothing useful. It makes no network calls and writes nothing. Its output contains real search text when the rows still have it, so keep it private: don't commit it, paste it into issues, or post it anywhere public.

Points written by the current Worker (since Dec 18, 2026) store an empty query (`blob2`). They still count: a `search_servers` row with an empty query is a search when it has a `match_tier` (every ok search logs one) or failed after the input checks. Found or not found comes from `match_tier`; who searched comes from the user agent (step 2 below, from zone analytics, not from Workers Logs) and the tools around the search (step 4, rules for rows with no text). The query-text rules apply only to older rows that still hold the masked search text. The report says how many searches were logged without text.

The input files `rows.json`, `agents.json` and `owner.json` hold real search text, user agents and the owner's own times. They are listed in `.gitignore`; keep them private and never commit or share them.

All dates, times and values below are made-up examples.

## 1. Pull the week's rows (Analytics Engine SQL, Account Analytics: Read)

Weeks run Monday 00:00 to Monday 00:00 in the owner's time zone. For America/Denver in winter that is 07:00 UTC.

```sql
SELECT timestamp, blob1 AS tool, blob2 AS query, blob3 AS status,
       double1 AS results, double2 AS latency, double5 AS tier,
       _sample_interval AS si
FROM mcp_registry_tool_calls
WHERE timestamp >= toDateTime('2026-01-05 07:00:00') AND timestamp < toDateTime('2026-01-12 07:00:00')
ORDER BY timestamp ASC
LIMIT 10000
FORMAT JSON
```

Save the response as `rows.json`. The script takes the whole response (`{ "data": [...] }`) or just the array. The raw column names (`blob1`, `double2`, `_sample_interval` and so on) work too. `latency` (`double2`, in ms) widens the user-agent matching window in step 2, because a call is logged when it finishes.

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

Put all returned rows in one array and save it as `agents.json`. Rows of the form `{ "timestamp": "...", "method": "POST", "userAgent": "..." }` are accepted too. A request counts for a logged tool call only if it falls between that call's latency plus 2 seconds before it and 1 second after it, so other clients hitting `/mcp` nearby do not change the result.

## 3. Optional: owner times

`owner.json` lists times when the owner or the owner's own scripts searched, so they are not counted as demand, for example `[{ "from": "2026-01-06 12:00:00", "to": "2026-01-06 12:00:30", "note": "example entry" }]`.

## 4. Run

```bash
node scripts/search-report.mjs --rows rows.json --agents agents.json --owner owner.json \
  --from 2026-01-05T07:00:00Z --to 2026-01-12T07:00:00Z --label "Jan 5 to 11"
```

Flags:

- `--rows file` (required): the rows from step 1.
- `--from ISO`, `--to ISO` (required): the week, start included, end excluded. `--to` must be after `--from`.
- `--agents file` (optional): the user agents from step 2.
- `--owner file` (optional): the owner times from step 3.
- `--label text` (optional): the week's name in the report title. Without it the title shows the two ISO times.
- `--kill-check-target N` (optional): a positive number of likely-human searches a week. When given, the report ends with a kill-check line comparing the week's likely-human searches with your own target (met or not met). Without it there is no kill-check line.
- `--kill-check-label text` (optional): a short note added to the kill-check line, such as the date the check is due.
- `--json`: print the numbers as JSON instead of Markdown.

Timestamps may be `YYYY-MM-DD HH:MM:SS` (UTC, as Analytics Engine stores them) or ISO 8601, with or without fractional seconds.

The script fails with an error, instead of printing an empty week, when a file is not a JSON array or an object with a `data` array, when a row lacks `timestamp` or `tool` (`blob1`), when an agent row lacks a time or `userAgent`, when an owner entry lacks `from` or `to`, or when a timestamp cannot be read.

## Rules

- **Search**: a `search_servers` call with a status other than `input_error` and either a query, a `match_tier` above 0, or a failure after the input checks (status other than `ok`). An `ok` row with no query and no tier is malformed. Counts use `_sample_interval`.
- **Session**: calls with gaps under 2 minutes.

Each session gets one label, from the first of these steps that decides:

1. **Owner list**: the session overlaps a time in `owner.json` → owner.
2. **Bot user agent** (checked first among user agents): there are non-preflight requests in the matching window and every one names itself as a bot, probe, crawler, indexer, scanner, monitor, checker or similar, or carries a `+http` contact URL → bot. A user agent that matches this bot test never counts as a person in step 3, even if it also looks like a browser or a hosted agent.
3. **Verified person's user agent**: a browser user agent that also sent a CORS preflight (`OPTIONS`), or a hosted agent whose user agent's first token is exactly `Google`, `opencode`, `coda-agent-runtime`, `ChatGPT-User`, `Claude-User` or `antigravity-client` (a desktop coding app a person drives) (so `Google-InspectionTool` and `Google-Extended` do not count) → likely human. Only an unmistakable probe query (below) overrides this, and makes it bot.
4. **Row rules**, in order:
   1. **Probe query** → bot. Unmistakable: one of `test`, `testing`, `hello`, `hello world`, `ping`, `example`, `foo`, `bar`, `foobar`, `asdf`, or a "does not exist" canary (`no-such`, `does-not-exist`, `doesnotexist`, `zzz`, `qqq`). Soft: 6 or more consonants in a row (keyboard mash). Short acronyms such as `grpc`, `smtp` or `mqtt` are real searches.
   2. **Sweep** → bot: the same argument sent to 3 or more different tools inside any 5-second window, counted only when `search_servers` is one of them or every lookup in that window failed. A client checking one real server with `get_server`, `list_server_versions` and `check_server_health` together is not a sweep.
   3. **Lone `list_servers`**: the session holds only `list_servers` calls → bot.
   4. **No valid search** in the session → bot.
   5. **Rows with no text** (every search in the session was logged without text, Dec 18, 2026 on). Probe, repeat and real-query rules can't run without the text, so:
      1. **Tool sweep**: 3 or more different tools, `search_servers` among them, inside any 5-second window → bot.
      2. **Opened a result**: an `ok` `get_server`, `list_server_versions` or `check_server_health` call that finished after the search → likely human.
      3. Anything else → unsure.
   6. **Repeated query**: the session's one real query is also the only query of 3 or more separate sessions (with no other calls in them). Bot when those sessions come on a regular schedule with gaps of an hour or more; otherwise unsure, since several people can search the same word. Sessions on the owner list are left out of this count, and a session that goes on to open a result skips this rule.
   7. **2 or more different real queries** → likely human.
   8. **Opened a result**: a follow-up call (not `search_servers` or `list_servers`) whose argument holds a `/`, such as a server name it was shown → likely human.
   9. Anything else, such as one query with no follow-up → unsure. Shown separately, never folded into human.

- **Found**: `match_tier` 1 or 2 (an official server, or a top-3 name that is the query or holds it as whole words). Tier 3 or 4 is not found. Rows from before `match_tier` existed fall back to "returned anything" and are marked unverified.
- **Partial week**: the report warns only when nothing at all was logged for more than 24 hours, counting the stretch from the week's start to the first call and from the last call to the week's end. It names that gap.
