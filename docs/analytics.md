# Hosted query analytics

The hosted endpoint at https://mcp.nodewright.com/mcp records one aggregate data point per `tools/call` in [Cloudflare Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) (free on the Workers free plan). This shows which searches people run, which ones return nothing, and how fast the tools answer, so the search and the official vendor list can be improved.

Only the hosted Worker records anything. The npm package (`npx nodewright-mcp-registry`), the stdio server, and the local Node runner (`node remote/node.mjs`) collect nothing.

## What is recorded

One data point per tool call, and nothing else:

| Column | Name | Value |
| --- | --- | --- |
| `index1` | tool | Tool name, such as `search_servers` |
| `blob1` | tool | Tool name |
| `blob2` | query | The lowercased search text: the search query, server name, or `list_servers` filters, with whitespace collapsed, emails and 32+ character token-like strings masked, cut to 100 characters. It is stored in Cloudflare Analytics Engine for up to about 3 months. |
| `blob3` | status | `ok`, `input_error`, `not_found`, `registry_http_error`, `registry_timeout`, `registry_error`, `cancelled`, `internal_error`, or `deadline` |
| `blob4` | server_version | Package version of the Worker, such as `0.3.0` |
| `double1` | result_count | Servers returned (`get_server`: 1; `check_server_health`: remotes checked) |
| `double2` | latency_ms | Time the tool took, in milliseconds |
| `double3` | zero_result | `1` when a successful call returned nothing, else `0` |
| `double4` | is_error | `1` when the call failed, else `0` |
| `double5` | match_tier | `search_servers` only: how well the best of the top 3 results matches the query. `1` official or exact name, `2` whole words in the name, `3` substring only, `4` no results. `0` for other tools, failed calls, and rows written before this column existed. Worked out from the result names the tool already returned. |

## What is never recorded

No IP address (`CF-Connecting-IP` or any other), no request headers, no user agent, no `Authorization` or other tokens, no cookies, no `Mcp-Session-Id` or other session or request ids, and no result contents. The data point is built from the tool name, its arguments, the result count, and the timing only; the code that writes it (`remote/analytics.mjs`) never sees the HTTP request. Analytics Engine also samples its data and keeps it for up to about 3 months, including the lowercased search text in `blob2`.

The rate limiter still reads the client IP to count requests, as before, but that value is not stored by this project.

## Setup at deploy time

`wrangler.toml` declares the binding:

```toml
[[analytics_engine_datasets]]
binding = "MCP_ANALYTICS"
dataset = "mcp_registry_tool_calls"
```

No manual dataset creation is needed: Analytics Engine creates the dataset on the first write after `npx wrangler deploy`. If the binding is missing (removed from `wrangler.toml`, or a self-hosted copy without it), the Worker records nothing and works the same. Writes run in `ctx.waitUntil` after the response and are wrapped in `try`/`catch`, so analytics can never fail or slow a request.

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

Top search terms, last 7 days:

```bash
aesql "SELECT blob2 AS query, SUM(_sample_interval) AS searches
FROM mcp_registry_tool_calls
WHERE blob1 = 'search_servers' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY query
ORDER BY searches DESC
LIMIT 50
FORMAT JSON"
```

Searches that returned nothing (candidates for better spelling handling or new vendors):

```bash
aesql "SELECT blob2 AS query, SUM(_sample_interval) AS misses
FROM mcp_registry_tool_calls
WHERE blob1 = 'search_servers' AND double3 = 1 AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY query
ORDER BY misses DESC
LIMIT 50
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

Most-checked servers with `check_server_health`:

```bash
aesql "SELECT blob2 AS server, SUM(_sample_interval) AS checks
FROM mcp_registry_tool_calls
WHERE blob1 = 'check_server_health' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY server
ORDER BY checks DESC
LIMIT 25
FORMAT JSON"
```
