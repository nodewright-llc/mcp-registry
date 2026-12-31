# Product principles

NodeWright Registry is a read-only client of the official MCP Registry at `https://registry.modelcontextprotocol.io`. It helps a person or an agent find a published MCP server, see who the registry says published it, and check whether that server's listed remote endpoint answers.

This document states what the product is for. Implementation lives in the code. Deploy and merge rules live in `AGENTS.md`.

## Purpose

The official registry publishes an open index. It is a preview service with no SLA. NodeWright Registry reads that index and adds:

- search and browse of latest published servers
- exact lookup of one server and its versions
- an `official` flag when the registry-verified namespace exactly matches a vendor on this project's allowlist
- a live check of the `remotes` URLs in one named registry entry
- a separate status site that rechecks a curated set of those remotes and publishes signed tool-name change feeds

The product does not publish servers, install them, or call their tools.

## Audience

- People and agents choosing which MCP server to connect
- Clients that speak MCP over Streamable HTTP (`https://mcp.nodewright.com/mcp`) or stdio (`npx -y nodewright-mcp-registry@0.4.0`)
- Operators who need a public, crawlable status page for tracked remotes (`https://mcp.nodewright.com/status`)

No API key and no sign-in are required for the hosted endpoint or the local server.

## Core promises

1. **Read-only.** The six tools (`search_servers`, `get_server`, `list_server_versions`, `list_servers`, `check_server_health`, `replace_smithery_url`) only read the official registry or probe URLs already listed there. The status checker may call `tools/list`. It never calls `tools/call`.
2. **Provenance over popularity.** Publisher identity comes from the registry-verified namespace. Install counts and popularity leaderboards are not used. There is no paid placement.
3. **Facts, not a safety verdict.** A listed repository, a verified namespace, an `official` flag, or an "up" status is not a security audit or a malware scan. A server that is not listed is not suspicious for that reason.
4. **Untrusted third-party text.** Names, titles, and descriptions come from the registry. Tool results label that text as untrusted. Status pages HTML-escape it.
5. **Privacy of search.** Hosted analytics and logs do not store search query text or result contents. They also do not store server names, IPs, or user agents. The hosted Worker's 5-minute search-result cache briefly stores finished results keyed by the query (`searchResultKey` in `lib/core.mjs`). The stdio server and the local Node runner record nothing.
6. **Honest status.** A 2xx, or a 401/403 auth challenge, counts as answered. HTTP 5xx, timeout, and unreachable count as failure. A 404, 405, or redirect is unexpected: it is never "down", and three in a row can show as degraded (`status/src/state.mjs`). "Not reachable" needs repeated failures over time. A checker stall is shown as unknown, not as down.
7. **Independent.** NodeWright LLC is not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.

## Non-goals

- Publishing, updating, or deleting entries in the official MCP Registry
- Ranking by installs, stars, or paid placement
- Declaring a server safe, unsafe, or malicious
- Accepting a caller-supplied URL to probe
- User accounts, cookies, or stored credentials
- Replacing the official registry, or claiming an SLA the upstream preview service does not offer
