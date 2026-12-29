# Hosted query analytics

The hosted endpoint at https://mcp.nodewright.com/mcp records one aggregate data point per `tools/call` in [Cloudflare Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) (free on the Workers free plan). This shows which tools are called, which calls return nothing, and how fast they answer. Search query text is not stored.

Only the hosted Worker records anything. The npm package (`npx nodewright-mcp-registry@0.4.0`), the stdio server, and the local Node runner (`node remote/node.mjs`) collect nothing.

## What is recorded

One data point per tool call, and nothing else:

| Column | Name | Value |
| --- | --- | --- |
| `index1` | tool | Tool name, such as `search_servers` |
| `blob1` | tool | Tool name |
| `blob2` | unused | Always an empty string. Search query text, server names, and filter strings are not stored. The column remains so older rows, and `blob3` / `blob4`, keep their positions. |
| `blob3` | status | `ok`, `input_error`, `not_found`, `registry_http_error`, `registry_timeout`, `registry_error`, `cancelled`, `internal_error`, or `deadline` |
| `blob4` | server_version | Package version of the Worker, such as `0.4.0` |
| `blob5` | reason_code | Fixed reason code, listed below. Older rows have an empty value. |
| `double1` | result_count | Servers returned (`get_server`: 1; `check_server_health`: remotes checked) |
| `double2` | latency_ms | Time the tool took, in milliseconds |
| `double3` | zero_result | `1` when a successful call returned nothing, else `0` |
| `double4` | is_error | `1` when the call failed, else `0` |
| `double5` | match_tier | `search_servers` only: how well the best of the top 3 results matches the query. `1` official or exact name, `2` whole words in the name, `3` substring only, `4` no results. `0` for other tools, failed calls, and rows written before this column existed. Worked out from the result names the tool already returned. |

### Reason codes

`blob5` only ever contains one of these fixed values:

| Reason code | Meaning |
| --- | --- |
| `ok` | Successful call with results. |
| `zero_results` | Successful call that returned zero results. For `check_server_health`, the server lists no remote endpoints. |
| `missing_field` | A required field was missing or blank. |
| `invalid_type` | An argument had the wrong type. |
| `invalid_length` | An argument was too short, too long, or a blank version. |
| `invalid_value` | An argument had another invalid value, such as a bad limit or cursor. |
| `upstream_404_no_fallback_match` | The registry returned 404 and the fallback search found no candidates, or the name was too short to search. |
| `ambiguous_name` | Close candidates were found, but none could be chosen as the only safe match. Includes names that differ only in separators. |
| `no_exact_match` | The fallback search returned candidates, but none resolved to the requested name. |
| `upstream_inconsistent_exact_match` | The direct registry lookup returned 404, but the fallback search returned the exact full name. A request for a specific version is recorded as `version_not_found`. |
| `version_not_found` | The server exists, but the requested version was not found. |
| `fallback_failed` | The fallback search after an initial 404 failed. The caller still sees the same "Server not found" response, and `blob3` remains `not_found`. |
| `registry_404` | The registry returned 404 for a request that did not run a name-lookup fallback, such as a search or list. |
| `registry_http_error`, `registry_timeout`, `registry_error`, `cancelled`, `internal_error`, `deadline` | Other failures, matching the status in `blob3`. |

The reason code never stores an argument or anything derived from one.

## What is never recorded

No search query text, no server names, no filter strings, no IP address (`CF-Connecting-IP` or any other), no request headers, no user agent, no `Authorization` or other tokens, no cookies, no `Mcp-Session-Id` or other session or request ids, and no result contents. The data point is built from the tool name, the result count, and the timing only. The code that writes it (`remote/analytics.mjs`) never sees the HTTP request or the tool arguments. Analytics Engine samples its data and keeps each point for up to about 3 months.

Rows written before query text was removed may still have a masked string in `blob2` until that retention ends. New points leave `blob2` empty.

The rate limiter still reads the client IP, and a well-formed `Mcp-Session-Id` when the client sends one, to count requests for a short window. Those counts are not stored by this project.

Workers Logs stay on for explicit runtime logs the code writes (`console.error`, and on the status Worker a short run summary) and for uncaught exceptions. Both `wrangler.toml` files set `[observability.logs]` `enabled = true` and `invocation_logs = false`. Per-request invocation logs are disabled, so Workers Logs do not record request headers, client IPs (`cf-connecting-ip`), user agents, or `Mcp-Session-Id`. Workers Traces are not enabled. Application code does not write search query text into these logs. The anonymous aggregate counters above are the only tool-call telemetry, and they do not include search query text.

## Setup at deploy time

`wrangler.toml` declares the binding:

```toml
[[analytics_engine_datasets]]
binding = "MCP_ANALYTICS"
dataset = "mcp_registry_tool_calls"
```

No manual dataset creation is needed: Analytics Engine creates the dataset on the first write after the first deploy. If the binding is missing (removed from `wrangler.toml`, or a self-hosted copy without it), the Worker records nothing and works the same. Writes run in `ctx.waitUntil` after the response and are wrapped in `try`/`catch`, so analytics can never fail or slow a request.

## Querying with the SQL API

You need your Cloudflare account ID and an API token with the **Account Analytics: Read** permission. Keep both in environment variables; do not commit them.

```bash
export CF_ACCOUNT_ID="your-account-id"
export CF_API_TOKEN="your-api-token"

aesql() {
  curl -sS "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql" \
    -H "Authorization: Bearer ${CF_API_TOKEN}" \
    --data-binary "$1"
}
```

Analytics Engine samples writes, so count with `SUM(_sample_interval)` rather than `COUNT()`.

Calls per tool, last 7 days:

```bash
aesql "SELECT blob1 AS tool, SUM(_sample_interval) AS calls
FROM mcp_registry_tool_calls
WHERE timestamp > NOW() - INTERVAL '7' DAY
GROUP BY tool
ORDER BY calls DESC
FORMAT JSON"
```

Search calls that returned nothing, last 30 days (no query text; the count is the signal):

```bash
aesql "SELECT SUM(_sample_interval) AS misses
FROM mcp_registry_tool_calls
WHERE blob1 = 'search_servers' AND double3 = 1 AND timestamp > NOW() - INTERVAL '30' DAY
FORMAT JSON"
```

Match tier for `search_servers`, last 7 days (`1` official or exact name, `2` whole words, `3` substring, `4` no results):

```bash
aesql "SELECT double5 AS match_tier, SUM(_sample_interval) AS calls
FROM mcp_registry_tool_calls
WHERE blob1 = 'search_servers' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY match_tier
ORDER BY match_tier
FORMAT JSON"
```

Latency per tool (average and an approximate 95th percentile):

```bash
aesql "SELECT blob1 AS tool,
  SUM(_sample_interval * double2) / SUM(_sample_interval) AS avg_ms,
  quantileWeighted(0.95)(double2, _sample_interval) AS p95_ms
FROM mcp_registry_tool_calls
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY tool
FORMAT JSON"
```

Errors by status class:

```bash
aesql "SELECT blob1 AS tool, blob3 AS status, SUM(_sample_interval) AS calls
FROM mcp_registry_tool_calls
WHERE double4 = 1 AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY tool, status
ORDER BY calls DESC
FORMAT JSON"
```

Errors by reason code, last day:

```bash
aesql "SELECT blob1 AS tool, blob5 AS reason_code, SUM(_sample_interval) AS calls
FROM mcp_registry_tool_calls
WHERE double4 = 1 AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY tool, reason_code
ORDER BY calls DESC
FORMAT JSON"
```

`check_server_health` call volume, last 7 days. Server names are not stored, so this is a count only:

```bash
aesql "SELECT SUM(_sample_interval) AS checks
FROM mcp_registry_tool_calls
WHERE blob1 = 'check_server_health' AND timestamp > NOW() - INTERVAL '7' DAY
FORMAT JSON"
```
