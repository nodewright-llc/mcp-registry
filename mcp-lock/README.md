# mcp-lock

Zero-dependency Node.js CLI and GitHub Action that pins remote MCP server provenance in `mcp-lock.json` and fails CI when a remote server quietly changes its tool schema, auth mode, repository URL, official status, or GitHub repo owner.

Backed by the read-only NodeWright MCP Provenance API at `https://mcp.nodewright.com/status/api/provenance.json`.

## Quick Start

Run it straight from npm, or use the local path if you cloned this repo:

```bash
npx @nodewright/mcp-lock init
npx @nodewright/mcp-lock check
```

Only after you have reviewed a reported change, refresh the lockfile on purpose:

```bash
npx @nodewright/mcp-lock update
```

Initialize a lockfile from your local MCP config (`.cursor/mcp.json`, `.mcp.json`, or `claude_desktop_config.json`), or by naming servers directly:

```bash
# Discover remote MCP servers from local config files
node mcp-lock/bin/mcp-lock.mjs init

# Or pin specific servers by registry name, slug, or remote URL
node mcp-lock/bin/mcp-lock.mjs init --server com.stripe/mcp --server io.github.nodewright-llc/mcp-registry
```

Check your pinned servers against live provenance:

```bash
node mcp-lock/bin/mcp-lock.mjs check
```

Refresh the lockfile intentionally after reviewing a change:

```bash
node mcp-lock/bin/mcp-lock.mjs update
```

## GitHub Action (3 lines)

Add `mcp-lock` to any workflow to catch silent remote MCP drift on every pull request or scheduled run:

```yaml
- uses: nodewright-llc/mcp-registry/mcp-lock@main
  with:
    lockfile: mcp-lock.json
```

Optional inputs:
- `lockfile`: path to your lockfile (default: `mcp-lock.json`)
- `api-url`: provenance API base URL (default: `https://mcp.nodewright.com`)
- `node-version`: Node.js version 18+ (default: `20`)
- `json`: set to `true` for machine-readable JSON output (default: `false`)

## What `mcp-lock check` Detects

- **Repo owner mismatch** (`CRITICAL`): an `io.github.<owner>/...` server points to a GitHub repository owned by a different account.
- **Tool schema drift** (`HIGH`): the server's `schema_hash` changed since you pinned it.
- **Tool count drift** (`MEDIUM`): tools were added or removed.
- **Auth mode drift** (`HIGH`): the server's observed auth hint changed (for example, from `oauth` to `none` or vice versa).
- **Official status or repo URL change** (`HIGH`): official badge revoked or repository URL changed.
- **Remote URL change, removal, or opt-out** (`HIGH`): server endpoint moved, disappeared, or opted out of monitoring.

## Exit Codes

- `0`: All pinned servers match live provenance (or lockfile created/updated).
- `1`: One or more servers drifted or triggered a repo-owner mismatch.
- `2`: Usage error, missing or malformed lockfile, or network/API error.

## Provenance API Reference

`GET https://mcp.nodewright.com/status/api/provenance.json`

Query modes (use one per request):
- `?server=<name-or-slug>`: lookup one server by registry name, slug, or historical slug alias.
- `?url=<remote-url>`: lookup one server by its remote MCP endpoint URL.
- `?servers=<a,b,c>`: batch lookup of up to 50 comma-separated server names or slugs.
