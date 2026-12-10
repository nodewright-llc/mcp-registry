# Changelog

## Unreleased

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
