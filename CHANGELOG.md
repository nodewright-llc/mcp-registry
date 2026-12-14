# Changelog

## Unreleased
- `search_servers`: among servers with the same `official` flag, a name whose part after the slash is the query now comes first (`com.myclawn/excel` for "excel"), then names that hold the query as whole words (`com.betteranalyst/pdf-to-excel`), then the rest, each group by name. Registry search matches any substring, so before this "excel" listed `ai.beexcellent/excellent`, a restaurant tool, first. A search past the ranked window (the first two registry pages of a very broad query) is still ordered this way within each page. The finished-result cache version is now `2`, so results cached in the old order are not served.
- `search_servers`: hand-run endpoint checks in `lib/endpoint-checks.mjs` now come before the name match (official servers still first): answered without a sign-in (or, for a package-only server, the package resolves), then needs a sign-in, then not checked, then no answer. Each check counts for 30 days after its date, then the server is treated as unchecked again. The first batch is the 12 top-3 results for "excel", "pdf", "shopify" and "amazon", checked by hand on Dec 14, 2026; `app.docwand/pdf` did not answer. Nothing is probed during a search. The npm package now also ships `lib/endpoint-checks.mjs`.
- Live MCP Server Status & Directory (not deployed): a separate Cloudflare Worker in `status/` (`nodewright-mcp-status`, its own `status/wrangler.toml`) for `mcp.nodewright.com/status*`, with D1 storage, a `*/5` probe cron (at most 40 probes and 2 per host per run), a 3-strike "not reachable" rule over at least 15 minutes, a 30% circuit breaker, 429 backoff, opt-outs, SEO-gated HTML pages, a JSON API, sitemap and robots. It reuses `lib/health.mjs` and `lib/core.mjs`. See `status/README.md` and `docs/status.md`. The `/mcp` Worker, its `wrangler.toml` and the npm package are unchanged.
- Status Worker fixes: the 30% circuit breaker now counts only remotes that were healthy before the probe (up or degraded with no failure streak, minimum sample on that set) and never defers remotes already in a failure streak. Before, a fleet with about 10% dead servers tripped it on half of all runs, so dead servers stayed Unknown and were probed 3x as often as healthy ones. Also: Cursor install links use `https://cursor.com/install-mcp` (same as `remote/landing.mjs`), the JSON-LD `url` is emitted only for an `https:` repository URL, and unknown `/status/<slug>` 404s are cached (`Cache-Control: public, max-age=60`, Workers Cache API) so repeats skip D1.
- `lib/health.mjs`: `probeRemotes()` takes an opt-in `captureRetryAfter` option (off by default, so `check_server_health` output is unchanged) and exports `parseRetryAfterSeconds`. `lib/core.mjs` also exports `registryFetch`, `isTestOrTemplateName` and `toListRelease` for the status Worker.
- README: one-click install buttons for the hosted endpoint https://mcp.nodewright.com/mcp (Cursor, VS Code, VS Code Insiders), the direct `cursor://` and `vscode:` deep links, a VS Code `mcp.json` config, and an `mcp-remote` fallback for Claude Desktop without custom connectors. No local Node.js needed for the buttons.
- Hosted endpoint: `GET /` now includes the install links in an `install` object, and browsers (Accept asks for `text/html`, not JSON) get a small HTML page with the same buttons and configs. `Cache-Control: public, max-age=300`, `Vary: Accept`.
- Hosted endpoint: new `GET /health` returns static JSON (`status`, `name`, `version`) with `Cache-Control: public, max-age=60`. It makes no registry fetch and runs no tool, so uptime checks and directory probes stay cheap. It still counts against the per-IP rate limit.
- Not part of the npm package: `remote/landing.mjs` is new, and `package.json` `files` is unchanged.

## 0.3.0 - 2026-12-11
- New read-only tool `check_server_health`: give it an exact server name (and optionally a version, default latest) and it live-checks the remote endpoints that registry entry lists. Per remote it returns `reachable`, `httpStatus`, `latencyMs`, `authHint` (`open`, `oauth`, `auth_required`, `redirect`, `http_error`, `timeout`, `unreachable`, `blocked`), `checkedAt`, and `cached`; per server, `publisher`, `official`, and `officialVendors` (the same exact-namespace rule as `search_servers`). A server with no remotes gets an empty list and a note, not an error.
- `check_server_health` only probes URLs from the registry entry, never a URL from the caller. SSRF guard: https on port 443 or 8443 only, no credentials in the URL, no localhost, `.local`, `.internal`, metadata, or single-label hostnames, and no loopback, private, CGNAT, link-local (including 169.254.169.254), multicast, reserved, IPv6 ULA/link-local, or IPv4-mapped addresses. Redirects are reported, not followed. One unauthenticated request per remote (MCP `initialize` POST, or GET for `sse`), body unread, 4 second timeout, at most 5 remotes per call and 3 at a time, results cached per URL for 5 minutes. The stdio server and Node runner also refuse hostnames that resolve to private addresses. The npm package now also ships `lib/health.mjs`.
- Hosted endpoint only: optional, privacy-safe aggregate query analytics in Cloudflare Workers Analytics Engine (free), through the `MCP_ANALYTICS` binding in `wrangler.toml`. One data point per tool call: tool, normalized query (lowercased, whitespace collapsed, emails and token-like strings masked, max 100 characters), result count, zero-result flag, latency, and status class. No IP, headers, user agent, tokens, cookies, or session ids. Written in `ctx.waitUntil` inside `try`/`catch`, so it can never fail or slow a request; without the binding nothing is recorded. The stdio server and npm package collect nothing. SQL examples: `docs/analytics.md`.
- README leads with the hosted endpoint https://mcp.nodewright.com/mcp (Cursor, Claude Code, Claude Desktop, and other clients), with `npx -y nodewright-mcp-registry` as the local stdio fallback, and has a Privacy section.

## 0.2.0 - 2026-12-11
- New read-only tool `list_servers`: browse the latest servers in the official MCP Registry with no search query. Every argument is optional, so `{}` lists the first 10 servers in the registry's name order. Results are trimmed releases with `publisher` and `updatedAt`, plus `count`, `filters`, and `nextCursor`.
- `namespace` lists one publisher's servers: `com.stripe` returns `com.stripe/mcp` and drops substring look-alikes such as `x.com.stripe/evil`. A namespace ending in a dot (`com.googleapis.`) is a prefix. Matching is case-insensitive.
- `updated_since` lists servers updated at or after an RFC 3339 time. It is checked locally, so a bad time gets a clear error instead of the registry's HTTP 400. The registry returns deleted servers whenever `updated_since` is set; `list_servers` drops them unless `include_deleted` is `true`.
- When a filter drops servers, `list_servers` fetches at most 3 registry pages, each no larger than the servers still needed, so the `nextCursor` it returns stays exact and Worker CPU stays low.
- The stdio server and the hosted endpoint at https://mcp.nodewright.com/mcp both serve the four tools. The same untrusted-data label, 500-character text cap, registry origin lock, 1 MB response cap, Worker rate limit, and 5-minute registry response cache apply to `list_servers`. `search_servers`, `get_server`, and `list_server_versions` are unchanged.

## 0.1.7 - 2026-12-11
- `server.json` lists a `websiteUrl` (https://mcp.nodewright.com) and an icon (the NodeWright LLC GitHub org avatar, PNG). The README has an mcptry badge next to the Glama badge. No change to the tools, the stdio server, or the Worker.

## 0.1.6 - 2026-12-11
- Hosted remote MCP endpoint, live at https://mcp.nodewright.com/mcp (Streamable HTTP, no API key), for Gemini custom apps, Claude.ai, ChatGPT, and other remote MCP clients. `server.json` lists it under `remotes` (`streamable-http`), next to the npm package over stdio. The README shows both ways to connect.
- Remote endpoint: a stateless, read-only MCP Streamable HTTP handler (`remote/http.mjs`) with a Cloudflare Workers entry (`remote/worker.mjs`, `wrangler.toml`) and a Node runner for local use (`remote/node.mjs`). It serves the same three tools at `/mcp`, with CORS for web clients, a 64 KB request cap, and a 30 second request deadline.
- Remote endpoint on Cloudflare Workers, free plan: a rate limit of 60 requests per minute per client IP (Cloudflare's rate-limit binding), answered with HTTP 429, `Retry-After`, and a JSON-RPC error; and a 5-minute cache of registry responses, in memory and in `caches.default` on a custom domain. The stdio server and the Node runner neither limit nor cache.
- The Worker also caches finished `search_servers` results for 5 minutes (in memory, and in `caches.default` on a custom domain), keyed by the normalized query, limit, and cursor plus a cache version and the package version. A repeat search in any Worker instance of a location then skips parsing the registry pages. Only results built without error are cached.
- Less CPU per search, for the Workers free plan's 10 ms limit: a broad search such as `google` builds full results only for the servers on the page it returns, short text skips the character count, and registry responses are decoded with `TextDecoder`. Results, official labels, order, and paging are unchanged.
- The tools, search, and official list moved from `server.mjs` to `lib/core.mjs`, which both the stdio server and the remote handler use. The stdio server's output is unchanged. The npm package now also ships `lib/core.mjs`.

## 0.1.5 - 2026-12-11
- 77 more companies in the official list, each with proof that the namespace is the company's own and a look-alike test. Among them: Google, IBM, SAP, NVIDIA, CrowdStrike, Dynatrace, Zscaler, Snyk, Supabase, Vercel, Figma, Notion, Linear, PayPal, Redis, Neo4j, and ClickHouse. An `io.github` namespace qualifies only if GitHub shows the org as verified for the company's domain; a reverse-DNS namespace only if it is on the company's own domain. Elastic, ServiceNow, Okta, Splunk, and Datadog still have no server under their own namespace.
- Company searches (`google`, `atlassian`, `aws`, and other names such as `google cloud`) show every allowlisted server from the company's own namespaces. Product searches that share a company's namespaces (`jira`, `terraform`, `azure`, `wordpress`, `influxdb`, `sonarqube`) still show only servers that mention the product. Official is still an exact, case-sensitive namespace match.
- Paging a search to the end no longer repeats a server. Sibling namespaces such as Google's `com.googleapis.*` share one registry request.
- The release workflow waits up to 5 minutes for npm to show the new version, and fails unless the MCP Registry lists the new version as `isLatest` after publishing.

## 0.1.4 - 2026-12-10
- More vendors in the official list: Atlassian (`com.atlassian`, also for `jira`), AWS (`io.github.aws`, `io.github.awslabs`), Cloudflare (`com.cloudflare.mcp`), GitHub (`io.github.github`), GitLab (`com.gitlab`), HashiCorp (`io.github.hashicorp`, also for `terraform`), Microsoft (`com.microsoft`, `io.github.microsoft`, `io.github.Azure`, also for `azure`), MongoDB (`io.github.mongodb-js`), Sentry (`io.github.getsentry`), and Stripe (`com.stripe`).
- For a vendor on the list, `search_servers` also fetches the vendor's namespaces directly, so a broad query such as `github` or `aws` still finds the official server.
- Servers whose names have the whole word `test`, `sample`, `demo`, `example`, or `template` are never labeled official.
- The release workflow waits up to 2 minutes for npm to show the new version, then logs in to the MCP Registry and publishes.

## 0.1.3 - 2026-12-10
- `search_servers` labels each result with `publisher` and `official`. A result is official only when its namespace exactly matches a known namespace for the company named in the query: `io.github.PagerDuty`, `io.github.grafana`, `io.github.Snowflake-Labs`, or `com.newrelic`. Official results are ranked first.
- `search_servers` also searches the joined, hyphenated, and underscored spellings of a query. `new relic` and `new-relic` now find the same servers as `newrelic`. Before this change, a query with a space always returned 0 results.
- `search_servers` results add `total`, `complete`, `searched`, and `officialFor`. `count` is now the number of servers in the response. Queries are limited to 100 characters.

## 0.1.2
- Publish to npm with GitHub Actions trusted publishing (OIDC). No npm token.
- Tool results label remote registry text as untrusted third-party data, cap registry text fields and error details at 500 characters, and mark the read-only tools with `readOnlyHint` and `openWorldHint`.
- README leads with the `npx nodewright-mcp-registry` quick start.

## 0.1.1
- Moved the repo to the NodeWright GitHub org: `nodewright-llc/mcp-registry`.
- New MCP Registry name: `io.github.nodewright-llc/mcp-registry`. This replaces `io.github.Ryscott/mcp-registry`.
- npm package name `nodewright-mcp-registry` is unchanged.

## 0.1.0
- First release.
