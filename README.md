# NodeWright Registry

[![nodewright-llc/mcp-registry MCP server](https://glama.ai/mcp/servers/nodewright-llc/mcp-registry/badges/score.svg)](https://glama.ai/mcp/servers/nodewright-llc/mcp-registry) [![mcptry](https://mcptry.com/badge/io.github.nodewright-llc/mcp-registry)](https://mcptry.com/servers/io.github.nodewright-llc/mcp-registry) [![MCP Registry Search — listed on Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/io-github-nodewright-llc-mcp-registry?utm_source=badge)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-nodewright-llc-mcp-registry-03d9b0c4/badge.svg)](https://www.tensorblock.co/mcp/servers/github-nodewright-llc-mcp-registry-03d9b0c4)


NodeWright Registry is a read-only downstream client of the open official MCP Registry at https://registry.modelcontextprotocol.io. That registry publishes its index for clients to build on, and it is in preview with no SLA. Official MCP Registry metadata is published under the [CC0 1.0 public-domain dedication](https://modelcontextprotocol.io/registry/terms-of-service) and the registry is [built for registry aggregators](https://modelcontextprotocol.io/registry/registry-aggregators). On that open index, NodeWright Registry adds its own live health checks, auth hints, verified-vendor flags, and status feeds. This server does not publish anything, and it needs no API key.

mcp.nodewright.com focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so this site does not use them. There is no paid placement. Publisher namespaces are the ones the official MCP Registry verifies. Tool-change feeds are signed with Ed25519. Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.

Author: NodeWright LLC. License: MIT.

## Install

One-click install of the hosted Streamable HTTP endpoint `https://mcp.nodewright.com/mcp`. No API key and no sign-in.

- **Cursor:** `cursor://anysphere.cursor-deeplink/mcp/install?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ==`
- **VS Code:** `vscode:mcp/install?%7B%22name%22%3A%22nodewright-mcp-registry%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.nodewright.com%2Fmcp%22%7D`
- **Claude Code:** `claude mcp add --transport http nodewright-mcp-registry https://mcp.nodewright.com/mcp`
- **Config:** `{"mcpServers":{"nodewright-mcp-registry":{"url":"https://mcp.nodewright.com/mcp"}}}`

Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.

The same links are on [mcp.nodewright.com](https://mcp.nodewright.com). Other clients are in [Quick start](#quick-start). Agent-readable steps: [llms-install.md](llms-install.md).

## Live MCP server status

The Live MCP Server Status & Directory is at https://mcp.nodewright.com/status. It checks whether the remote endpoints of tracked servers from the official MCP Registry answer, as often as every 10 minutes for vendors' own servers, and each page has one-click installs. The scheduled checker also reads each server's tool list (never `tools/call`) and publishes a signed JSON feed and an Atom feed of tool-name changes. Hashes and names only; descriptions are not in the feed. Methodology and opt-out: [docs/status.md](docs/status.md). How to verify a feed: [docs/feed-signing.md](docs/feed-signing.md). To check one server on demand, use the [`check_server_health`](#live-health-checks-with-check_server_health) tool, which still does not read response bodies.

## Quick start

The fastest way is the hosted endpoint: nothing to install, no API key, no sign-in.

```text
https://mcp.nodewright.com/mcp
```

It uses Streamable HTTP and is rate-limited to 600 requests per minute per client IP. It records anonymous aggregate operational telemetry and does not store search query text. See [Privacy](#privacy) and [Remote endpoint](#remote-endpoint-streamable-http) for details.

### Example prompts

- Find the official Stripe MCP server and tell me who publishes it.
- What versions of com.stripe/mcp have been published?
- List the latest MCP servers published under the com.cloudflare.mcp namespace.
- Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.

### One-click install (remote, no Node.js needed)

Install page: [mcp.nodewright.com](https://mcp.nodewright.com), with the buttons below and configs for other clients.

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ%3D%3D)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522nodewright-mcp-registry%2522%252C%2522type%2522%253A%2522http%2522%252C%2522url%2522%253A%2522https%253A%252F%252Fmcp.nodewright.com%252Fmcp%2522%257D)
[![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-Install_Server-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522nodewright-mcp-registry%2522%252C%2522type%2522%253A%2522http%2522%252C%2522url%2522%253A%2522https%253A%252F%252Fmcp.nodewright.com%252Fmcp%2522%257D)
[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=nodewright-mcp-registry&config=%7B%22url%22%3A%22https%3A//mcp.nodewright.com/mcp%22%2C%22disabled%22%3Afalse%2C%22autoApprove%22%3A%5B%5D%7D)

Each button opens the client, which shows the server and asks you to confirm before adding it. The buttons go through `cursor.com` and `vscode.dev` because GitHub does not link `cursor://` or `vscode:` URLs directly. The direct deep links, if you want to paste them into a browser:

| Client | Deep link |
| --- | --- |
| Cursor | `cursor://anysphere.cursor-deeplink/mcp/install?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ%3D%3D` (config is base64 of `{"url":"https://mcp.nodewright.com/mcp"}`) |
| VS Code | `vscode:mcp/install?%7B%22name%22%3A%22nodewright-mcp-registry%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.nodewright.com%2Fmcp%22%7D` |

**VS Code** config, if you prefer a file (`.vscode/mcp.json` in a workspace, or **MCP: Open User Configuration**):

```json
{
  "servers": {
    "nodewright-mcp-registry": {
      "type": "http",
      "url": "https://mcp.nodewright.com/mcp"
    }
  }
}
```

**Claude Desktop without custom connectors:** if your Claude Desktop does not offer Add custom connector under Connectors, bridge to the remote endpoint with [mcp-remote](https://www.npmjs.com/package/mcp-remote) in `claude_desktop_config.json` (this one does need Node.js, to run the bridge):

```json
{
  "mcpServers": {
    "nodewright-mcp-registry": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.nodewright.com/mcp"]
    }
  }
}
```

### Other clients and config files

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "nodewright-mcp-registry": {
      "url": "https://mcp.nodewright.com/mcp"
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add --transport http nodewright-mcp-registry https://mcp.nodewright.com/mcp
```

**Gemini CLI:**

```bash
gemini extensions install https://github.com/nodewright-llc/mcp-registry
```

**Claude Desktop and Claude.ai:** In Claude, open Connectors, choose Add custom connector, then paste this URL: `https://mcp.nodewright.com/mcp`

**Other clients** (ChatGPT, Gemini custom apps, VS Code, Windsurf, and anything else that accepts a remote MCP server): add the same URL as a remote or Streamable HTTP server. A client that only speaks stdio can bridge to it with `npx -y mcp-remote https://mcp.nodewright.com/mcp`, or use the local server below.

### Local fallback (stdio)

Run the same six tools on your own machine over stdio. Nothing is collected in this mode. Node.js 22.13 or newer. Check with `node -v`.

```bash
npx -y nodewright-mcp-registry@0.4.0
```

That command is meant to be started by an MCP client. Published 0.4.0 waits silently if you run it in a terminal. `--help`, `--version`, and a one-line stderr note when stdin is a terminal arrive in the next release.

MCP client config:

```json
{
  "mcpServers": {
    "nodewright-mcp-registry": {
      "command": "npx",
      "args": ["-y", "nodewright-mcp-registry@0.4.0"]
    }
  }
}
```

The npm package name is `nodewright-mcp-registry`. Use that same name as the install key in client configs. It ships the MCP server (`server.mjs` and a small launcher) and the bundled skill used by the Skills extension. It does not include `plugin.json` or `mcp.json`.

## Skills extension

The hosted endpoint and the stdio server support the official MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640), read-only. `initialize` advertises `tools`, `resources`, and that extension. A Skills-aware client can call `skills/list` and `skills/get` for `skill://mcp-registry/SKILL.md`, list it with `resources/list`, then read that URI with `resources/read`. The listing includes the file's SHA-256 digest and byte size. Clients that do not use the Skills extension keep using the six tools as before.

## Try it on Glama

This server is listed on Glama: https://glama.ai/mcp/servers/nodewright-llc/mcp-registry. There you can browse its tools, check its quality score, and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector) before you install it.

## Tools

Each tool has a human-readable `title` for client directories. `search_servers` and `get_server` keep the previous registry fields and add live `health`, `trust`, and official fields. Every successful result also comes as `structuredContent` that matches the tool's `outputSchema`, with the untrusted-data warning inside it as `untrustedDataNotice`. The text content is still there for older clients. `initialize` returns `instructions` that explain the tools, the trust fields, and that warning.

1. `search_servers` (Search MCP servers): find the latest matching servers by a name substring (3 to 100 characters). It matches names only, not descriptions or tasks, so use one product name or keyword; when nothing matches, `hint` says so. Spellings are normalized, so `new relic`, `new-relic`, and `newrelic` all find New Relic's servers. Each result has a `publisher` and an `official` flag, and official servers are listed first (see below). Each result also has live [`health`](#live-status-in-search-results) and [`trust`](#trust-fields) fields. `healthSummary` names down or degraded servers in the page.
2. `get_server` (Get an MCP server): inspect one exact server name. Version defaults to latest. The result includes the same `publisher`, `official`, `officialStatus`, `officialVendors`, `health`, `trust`, and `healthSummary` fields.
3. `list_server_versions` (List MCP server versions): list published versions of one named server. The default is the 20 newest. The maximum is 100.
4. `list_servers` (Browse MCP servers): browse the latest servers with no search query, in the registry's name order. Every argument is optional. See [Browsing with list_servers](#browsing-with-list_servers).
5. `check_server_health` (Check MCP server health): live-check the remote endpoints one named server lists in the registry: is it reachable, how fast, and does it want OAuth. The official registry does not offer this. See [Live health checks](#live-health-checks-with-check_server_health).

### Live status in search results

`search_servers` and `get_server` read the latest scheduled status of the servers in the answer from `https://mcp.nodewright.com/status/api/<slug>.json`. `health` has `status`, `uptime_7d`, `uptime_30d`, `latency_ms`, `last_checked`, `failure_reason`, `auth_hint`, `endpoint_count`, and `breaking_change` (`null` means not known). With more than one endpoint, `status` covers all of them, `endpoints` lists up to 5, and the other values describe one endpoint: the first with a failure, else the first. The status JSON has no check counts, so an uptime of 100 can rest on very few checks.

When `health` is `null`, `healthUnavailable` has a `reason` and a `message`: `not_tracked`, `no_remote_endpoint`, `opted_out`, `name_mismatch`, `status_unavailable`, `timed_out`, `lookup_limit`, or `cancelled`. None of them means the server is down. Up to 24 servers are looked up per answer, 6 at a time, for at most 2.5 seconds. One failed lookup does not affect the others. Answers are reused for 90 seconds, and if a refresh fails, data up to 15 minutes old is kept.

### Trust fields

- `trust.endpoint_matches_publisher_domain`: an endpoint host is on the domain in the publisher's own namespace. It does not mean the publisher is the official vendor: a third-party Stripe wrapper on its own domain is `true`. Use `official` and `officialStatus` for that.
- `trust.registry_entry_updated_at`: when the registry entry last changed, or was published. It is not source repository activity.
- `trust.official_vendor_domain_match` and `trust.repo_last_updated`: deprecated aliases of those two, with the same values. They stay for existing callers. The names promise more than the values say, so do not use them in new code.

Each result repeats these definitions in `fieldNotes`.

### Live health checks with check_server_health

`check_server_health` takes an exact server `name` and an optional `version` (default latest). It looks the entry up in the official registry and probes only the URLs in that entry's `remotes`. It never takes a URL from the caller, so it cannot be pointed at arbitrary hosts.

Each remote gets one unauthenticated request: an MCP `initialize` POST for `streamable-http`, or a GET with `Accept: text/event-stream` for `sse`. No credentials or caller headers are sent, the response body is not read, and the timeout is 4 seconds. At most 5 distinct remotes are checked per call, 3 at a time. Results are cached per URL for 5 minutes (in memory), so a repeat call is instant and says `cached: true`.

Per remote it returns `url`, `transport`, `reachable`, `httpStatus`, `latencyMs`, `authHint`, `checkedAt` (ISO time), and `cached`:

- `open`: answered 2xx without credentials.
- `oauth`: 401 or 403 with a `WWW-Authenticate: Bearer` challenge (MCP OAuth, often with `resource_metadata`).
- `auth_required`: 401 or 403 without a Bearer challenge.
- `redirect`: 3xx. The redirect is not followed; only `redirectHost` (the Location host) is reported.
- `http_error`: any other HTTP status. A 5xx, including 522, sets `reachable` to false. 2xx, 3xx, and 4xx (including 401, 403, and 405) stay `reachable: true`.
- `timeout`: no answer in 4 seconds. `unreachable`: DNS, TLS, or connection failure.
- `blocked`: refused before any request, with `blockedReason`.

The server-level result has `publisher`, `official`, `officialStatus` (see [Official servers](#official-servers)), and `officialVendors`: `official` is true when the namespace exactly matches an allowlisted vendor namespace (the same rule as `search_servers`, including the test/template name exclusion), and `officialVendors` lists the vendor keys it belongs to. A server with no remotes (local packages only) returns `remotes: []` and a `note`, not an error.

SSRF protection: a remote is `blocked` unless it is `https:` on port 443 or 8443 with no user or password in the URL. Hostnames `localhost`, `*.localhost`, `*.local`, `*.internal` (including `metadata.google.internal`), `*.home.arpa`, `metadata.goog`, and single-label names are refused, as are IP literals in loopback, private (10/8, 172.16/12, 192.168/16), CGNAT (100.64/10), link-local (169.254/16, including 169.254.169.254), 0/8, multicast, reserved, and documentation ranges, and IPv6 `::`, `::1`, `fc00::/7`, `fe80::/10`, multicast, IPv4-mapped, NAT64, 6to4, and Teredo addresses. URLs are parsed with WHATWG `URL`, so encoded forms such as `https://0x7f000001/` are caught. The stdio server and Node runner also resolve the hostname first and refuse it if any address is private, or if the lookup fails or returns no addresses (fail closed). This DNS check is best-effort: plain `fetch` resolves the hostname again when it connects, so a name whose DNS answer changes between the check and the connection (DNS rebinding) could still slip through. The hosted Worker's requests leave from Cloudflare's network, which cannot reach private networks.

## Privacy

NodeWright Registry does not collect or store user accounts, authentication tokens, cookies, or personal user profiles.

The hosted endpoint (https://mcp.nodewright.com/mcp) records one anonymous, aggregate data point per tool call in Cloudflare Workers Analytics Engine: the tool name, the result count, a zero-result flag, the latency, a status class, and (for `search_servers`) a match tier. It does not record search query text, server names, filter strings, IP addresses, request headers, the user agent, tokens or cookies, session ids, or result contents. The local stdio server (`npx -y nodewright-mcp-registry@0.4.0`) and the Node runner record nothing.

The Worker does not set its own expiry. Cloudflare Workers Analytics Engine keeps each data point for up to about 3 months, which is that product's retention, and then deletes it. Points already stored may still include a masked search string until that retention ends. New points do not. Both `wrangler.toml` files set `[observability.logs]` to `enabled = true` and `invocation_logs = false`. Per-request Cloudflare invocation logs are off, so Workers Logs do not record request headers, client IPs, user agents, or session ids. Workers Logs keep only explicit runtime error logs the code writes, uncaught exceptions, and on the status Worker a short run summary. Workers Traces are not enabled. Application code does not write search query text into them. The rate limiters read the client IP only to count requests for a short window. Those counts are not stored in a database.

On the site: [Privacy](https://mcp.nodewright.com/privacy), [Terms](https://mcp.nodewright.com/terms), [Support](https://mcp.nodewright.com/support) (support@nodewright.com). Details and the SQL used to read analytics: [docs/analytics.md](docs/analytics.md).

## Feed signing fingerprint

Pin this before trusting a tool-change signature. Do not trust the `X-NodeWright-Public-Key` header by itself. The fingerprint is the SHA-256 hex of the raw 32-byte Ed25519 public key. `X-NodeWright-Key-Id` is the first 16 hex characters of that fingerprint. Also check each feed's `generatedAt` and reject one that is older than you accept.

Fingerprint: `b3e65aa4395efce4bb81f3c5237c1d2907db6d55e75b523482aafcc077730fb0`

### Browsing with list_servers

`list_servers` with `{}` returns the first 10 servers. Each result has a `publisher` and an `updatedAt` time. There is no `official` flag, because no company is named. The filters can be combined:

- `namespace`: only servers published under one namespace, the part of the name before the slash. `com.stripe` returns `com.stripe/mcp`, and not look-alikes such as `x.com.stripe/evil` or `com.stripe.evil/mcp`. End it with a dot for a prefix: `com.googleapis.` returns every `com.googleapis.*` server. Matching is case-insensitive, so `io.github.pagerduty` finds `io.github.PagerDuty/pagerduty-mcp`. 3 to 100 characters.
- `updated_since`: only servers updated at or after an RFC 3339 time, such as `2026-12-01T00:00:00Z`. An invalid time is refused before the registry is called.
- `include_deleted`: deleted servers are left out unless this is `true`. The registry returns them whenever `updated_since` is set, so this server drops them.
- `limit` (1 to 100, default 10) and `cursor` (the `nextCursor` of the previous result). Use the same filters with `cursor`.

When a filter drops servers from a registry page, `list_servers` fetches up to 3 pages to fill `limit`. A result can then hold fewer than `limit` servers while `nextCursor` is still set: keep paging until `nextCursor` is `null`.

### How search_servers ranks results

Official results come first. Among the rest, servers whose endpoint answered a recent hand-run check without a sign-in come first, then ones that need a sign-in, then unchecked ones, then ones that did not answer. Within each of those groups, servers whose name after the slash is the query come first, then names that hold the query as whole words (`pdf-to-excel` for `excel`, not `excellent`), each group by name. The tool always requests `version=latest` and returns trimmed records plus a `nextCursor` for pagination.

### Official servers

A search result is `official: true` when its namespace belongs to the company the query names. Examples: `io.github.PagerDuty/pagerduty-mcp` for `pagerduty`, `io.github.grafana/mcp-grafana` for `grafana`, `io.github.Snowflake-Labs/mcp` for `snowflake`, and `com.newrelic/mcp-server` for `new relic`.

The check only uses the namespace, the part of the name before the slash. The registry verifies that part when a server is published: `io.github.<owner>` by GitHub login, and reverse-DNS names such as `com.newrelic` by proof of the domain. This server keeps a short list of namespaces known to belong to each vendor (`OFFICIAL_NAMESPACES` in `server.mjs`). A result is official only when its namespace equals a listed one exactly. There is no guessing from similar names: `com.grafana.evil`, `example.grafana`, and `io.github.pagerdutyhq` are not official. A vendor that is not on the list gets no official results. A server whose name has the whole word `test`, `sample`, `demo`, `example`, or `template` (such as `com.microsoft/esrp-oss-mcp-test`) is never official. Repository URLs are not verified by the registry, so they are never used.

The list is kept by hand, so `official: false` alone is not proof. `officialStatus` says what it means:

- `official`: the namespace is on the list for this vendor.
- `checked_not_official`: the vendor or namespace is on the list, but this entry is not the vendor's own server (another namespace, a test entry, or a repository owner mismatch).
- `vendor_not_listed`: the search names no vendor on the list, so nothing was checked.
- `namespace_not_listed` (`get_server` and `check_server_health`): no listed vendor uses this namespace.
- `not_checked`: a blank search, with no vendor to check.

In a search result, `vendorListed` says whether the query names a listed vendor. `officialFor` is that vendor, or `null` when there is none. `officialVendors` on each server lists the vendors that own its namespace, whatever was searched for.

Vendors on the list: Airbyte, Airtable, Algolia, Amplitude, Apify, Apollo.io (`apolloio`), Appwrite, Atlassian (also for `jira`), Auth0, Autodesk, Automattic (also for `wordpress`), AWS, Basecamp, Bright Data, Buildkite, Canva, Checkmarx, CircleCI, Clerk, ClickHouse, Cloudflare, Cloudinary, Coralogix, CrowdStrike, DigitalOcean, Dynatrace, Exa, Figma, Firecrawl, Fly.io, GitHub, GitLab, Google (also for `google cloud`), Grafana, HashiCorp (also for `terraform`), Honeycomb, Hostinger, Hugging Face, IBM, InfluxData (also for `influxdb`), JFrog, Linear, Lovable, Make, MariaDB, Microsoft (also for `azure`), Miro, monday.com, MongoDB, Monte Carlo, Mux, Neo4j, Neon, New Relic, Nhost, NodeWright (`nodewright`, namespace `io.github.nodewright-llc`), Notion, NVIDIA, OVHcloud (also for `ovh`), PagerDuty, PayPal, Perplexity, PlanetScale, PostHog, Postman, Prisma, Railway, Redis, Resend, Rootly, Sanity, SAP, Scaleway, Sentry, Snowflake, Snyk, Sonar (also for `sonarqube`, `sonarsource`), Sonatype, Sourcegraph, Statsig, Stripe, Supabase, Unity, UptimeRobot, Vercel, Webflow, Wix, WorkOS, Zapier, Zoom, ZoomInfo, and Zscaler. For these vendors the search also fetches their listed namespaces directly (sibling namespaces such as Google's `com.googleapis.*` share one fetch, but each still has to match exactly to be official). So the official server is found even when the query is too broad to reach it (`github`, `aws`), or when its name does not contain the query (Atlassian's server for `jira`). A company search (`google`, `atlassian`, `aws`) keeps every allowlisted server found that way, even one whose name and description never mention the company. A product search that shares a company's namespaces (`jira`, `terraform`, `azure`, `wordpress`, `influxdb`, `sonarqube`) keeps one only if its name (after the namespace), title, or description mentions the product as a whole word, so `jira` does not return Confluence and `azure` does not match `jazure`.

The search reads up to 200 matches per spelling, ranks them, and pages through them with `nextCursor`. For a very broad query, `complete` is `false`. After the ranked results, `nextCursor` continues with plain registry pages.

These tools only read the registry. Each result says that names, titles, descriptions, and other text were fetched from the remote registry and are untrusted third-party data. Descriptions are capped at 500 characters.

## Remote endpoint (Streamable HTTP)

The same tools can run as a remote MCP server, so web apps that connect by URL can use them. It is stateless and read-only, needs no API key, and has no sessions: each `POST /mcp` carries one JSON-RPC message. CORS allows any origin, because the endpoint has no credentials or cookies to protect.

The hosted endpoint is live at https://mcp.nodewright.com/mcp, on Cloudflare Workers (free plan). `GET https://mcp.nodewright.com/` returns a short JSON description with the install links in `install`; a browser (an `Accept` header that asks for `text/html` and not JSON) gets a small HTML page that says what the site does, links to the live status page, and lists the same install buttons and configs. `GET /health` returns static JSON (`{"status":"ok","name":"mcp-registry","version":"..."}`, `Cache-Control: public, max-age=60`) for uptime checks and directory probes. It never calls the registry or runs a tool, so it only says the Worker is serving, not that the upstream registry is up. The code is in this repo:

- `lib/core.mjs`: the tools, search, and official list, shared with the stdio server.
- `lib/skills.mjs`: read-only Skills extension (`skills/list`, `skills/get`, `resources/list`, `resources/read`, and the `skill://mcp-registry/SKILL.md` resource).
- `remote/http.mjs`: the Streamable HTTP handler (web-standard `Request` in, `Response` out).
- `remote/landing.mjs`: the install links and the HTML page for `GET /`, which opens with a one-line explanation and a link to live status.
- `remote/worker.mjs` and `wrangler.toml`: the Cloudflare Workers entry, for the free plan.
- `remote/registry-cache.mjs`: the Worker's 5-minute caches of registry responses and finished search results.
- `remote/analytics.mjs`: the Worker's optional aggregate operational telemetry (see [Privacy](#privacy)). Search query text is not stored.
- `lib/health.mjs`: the `check_server_health` probes and SSRF guard, shared by every mode.
- `status/`: the Live MCP Server Status & Directory, live at https://mcp.nodewright.com/status. It is a separate Cloudflare Worker. Methodology and opt-out: [docs/status.md](docs/status.md); setup: [status/README.md](status/README.md).
- `remote/node.mjs`: a Node runner for local testing.

Run it locally with Node.js 22.13 or newer, from a clone of this repo. The `remote/` folder is not in the npm package, so `npx nodewright-mcp-registry@0.4.0` only runs the stdio server.

```bash
git clone https://github.com/nodewright-llc/mcp-registry.git
cd mcp-registry
node remote/node.mjs
# MCP endpoint: http://127.0.0.1:8787/mcp (PORT and HOST change it)
```

The hosted Workers for this repo deploy from GitHub Actions when code lands on `main` (see [DEPLOY.md](DEPLOY.md)). To run your own copy on Cloudflare Workers (free plan), upload `remote/worker.mjs` and the modules it imports as an ES module Worker through the Cloudflare API (Workers script upload), with the same name, compatibility date and flags, and bindings (`MCP_RATE_LIMITER`, `MCP_HEALTH_RATE_LIMITER`, `STATUS_WORKER`, and optionally `MCP_ANALYTICS`) as `wrangler.toml`, and turn on its `workers.dev` route (`wrangler.toml` sets `workers_dev = true`). `STATUS_WORKER` is a same-account Service Binding to the status Worker so hosted search can read live health. Without it, search still works, and `health` is null with a `healthUnavailable` reason when the public status URL cannot be fetched. The status Worker is the opposite: `status/wrangler.toml` sets `workers_dev = false`, so it serves only on its `mcp.nodewright.com` routes (see [status/README.md](status/README.md)).

The endpoint is then `https://nodewright-mcp-registry.<your-subdomain>.workers.dev/mcp`. `GET /` returns a short JSON description with the endpoint URL.

The `MCP_ANALYTICS` Analytics Engine binding in `wrangler.toml` is optional: Analytics Engine creates its dataset on the first write, with no manual setup, and without the binding the Worker records nothing. See [docs/analytics.md](docs/analytics.md).

On Cloudflare the Worker also has two free-plan protections. The Node runner and the stdio server have neither.

- Rate limit: 600 requests per 60 seconds per client IP, counted in each Cloudflare location (the `MCP_RATE_LIMITER` binding in `wrangler.toml`). `check_server_health` also has its own limit of 30 calls per 60 seconds per client IP (`MCP_HEALTH_RATE_LIMITER`), since each call can probe a third-party server up to 5 times. Over either limit, the answer is HTTP 429 with `Retry-After: 60` and a JSON-RPC error. The limit is approximate: Cloudflare can let a short burst through.
- Cache: the Worker stores registry responses (for every tool, `list_servers` included) and finished `search_servers` results, so a repeated call does not fetch the registry pages again. Each search cache entry can be reused for up to about 10 minutes. Results built from cached registry data can be reused for up to about 20 minutes after that data was fetched. The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text. The edge cache (`caches.default`) is used when the Worker serves a custom domain. On `workers.dev` the Cloudflare cache has no effect. Only successful responses are cached.

## Cursor plugin

This repo is also a Cursor Agent Plugin (`plugin.json`, `mcp.json`, and `skills/`). mcp.json starts the server with npx -y nodewright-mcp-registry@0.4.0 over stdio, so no working directory is needed. Copy the repo into `~/.cursor/plugins/local/mcp-registry` (on Windows, `%USERPROFILE%\.cursor\plugins\local\mcp-registry`), then reload Cursor. Copy the files. A symlink to a checkout outside that folder is skipped.

The Grok Marketplace manifest is `.cursor-plugin/plugin.json` (`nodewright-mcp-registry`). It connects to the hosted endpoint `https://mcp.nodewright.com/mcp` and includes the skill in `skills/mcp-registry/`. It needs no API key and no environment variables. Submit the repository from the Marketplace publish page.

Grok Remote MCP users can pass `allowed_tools` to load only the tools they need; xAI's native SDK calls it `allowed_tool_names`.

## Credit and status

The plugin talks only to the official MCP Registry at https://registry.modelcontextprotocol.io. That registry is a preview service with no SLA. This plugin is not an official MCP project.

## Release setup (before the first tag)

Do these once, before the first `v*` tag:

1. Create a GitHub environment named `npm-publish` with a required reviewer, limited to `v*` tags.
2. Set up the npm trusted publisher for `nodewright-mcp-registry`, bound to repo `nodewright-llc/mcp-registry`, workflow `publish.yml`, and environment `npm-publish`.
3. Add a tag ruleset protecting `v*`.
4. Protect the `main` branch.

The publish workflow also checks that the tagged commit is on `main`. That check is defense in depth, not the real gate. The real gate is the required reviewer on the `npm-publish` environment.

## Name change

Starting with version 0.1.1, this server is listed in the official MCP Registry as `io.github.nodewright-llc/mcp-registry`, from the GitHub repo `nodewright-llc/mcp-registry`. It replaces the earlier listing `io.github.Ryscott/mcp-registry` (version 0.1.0). The npm package name `nodewright-mcp-registry` is unchanged.
