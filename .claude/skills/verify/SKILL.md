---
name: verify
description: Use when verifying mcp-registry after a code or docs change, before claiming tests pass, or when asked to install, build, lint, or run the server locally.
---

# Verify mcp-registry

Zero runtime dependencies. No install, no build, no lint script. Node.js 18 or newer (`node -v`).

## Tests

From the repo root:

```sh
npm test
```

That is the CI check (`.github/workflows/ci.yml`, Node 18 / 20 / 24). Status D1 tests need Node 22.13+ (`node:sqlite`); on older Node they skip and the rest still run.

Use made-up example words in tests. Never put real search query text, user agents, or IPs in tests, fixtures, commits, or logs.

## Local server

Stdio (same tools as the npm package):

```sh
node server.mjs
```

Streamable HTTP (no rate limit, cache, or analytics):

```sh
node remote/node.mjs
# POST http://127.0.0.1:8787/mcp
# GET  http://127.0.0.1:8787/health
```

`initialize` then `tools/list` should return the five read-only tools. Live `search_servers` calls the official registry.

Status Worker logic is covered by `npm test`. Do not run live D1 commands. Do not deploy.

## Done

`npm test` exits 0. Do not claim green without that run.
