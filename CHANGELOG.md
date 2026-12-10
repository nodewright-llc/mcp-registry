# Changelog

## Unreleased
- `search_servers` labels each result with `publisher` and `official`. A result is official when its registry-verified namespace belongs to the company named in the query (for example `io.github.PagerDuty`, `io.github.grafana`, `io.github.Snowflake-Labs`, `com.newrelic`). Official results are ranked first.
- `search_servers` also searches the joined, hyphenated, and underscored spellings of a query. `new relic` and `new-relic` now find the same servers as `newrelic`. Before this change, a query with a space always returned 0 results.
- `search_servers` results add `total`, `complete`, `searched`, and `officialFor`. `count` is now the number of servers in the response.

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
