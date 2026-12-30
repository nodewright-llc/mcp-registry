# @nodewright/mcp-lock

Zero-dependency Node.js CLI and GitHub Action that pins remote MCP servers and their tool schemas in a lockfile (`mcp-lock.json`) and fails CI when a remote server quietly changes.

mcp-lock covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes.

`init` records each server's current provenance from the read-only NodeWright MCP Provenance API. `check` compares the lockfile against live provenance and exits with code 1 if anything drifted.

Live status: https://mcp.nodewright.com/status

## Quick Start

Requires Node.js 22.13 or newer.

```bash
# Create mcp-lock.json from remote servers in .cursor/mcp.json, .mcp.json,
# mcp_config.json, or claude_desktop_config.json
npx @nodewright/mcp-lock init

# Compare the lockfile against live provenance (exit 1 on drift)
npx @nodewright/mcp-lock check
```

Pin specific servers instead of scanning config files:

```bash
npx @nodewright/mcp-lock init --server io.github.github/github-mcp-server --server app.linear/linear
npx @nodewright/mcp-lock init --url https://example.com/mcp
```

Import the remote servers already configured in Cursor or Claude with one command:

```bash
# Cursor: ./.cursor/mcp.json, or ~/.cursor/mcp.json if the project file is missing
npx @nodewright/mcp-lock init --from-cursor

# Claude Code / Claude Desktop: ./.mcp.json, then the Claude Desktop config for this OS
npx @nodewright/mcp-lock init --from-claude

# Or point at a specific file
npx @nodewright/mcp-lock init --from-cursor ./path/to/mcp.json --from-claude ./path/to/claude_desktop_config.json
```

Both flags accept an optional path, either as the next argument or with `=path`. Local stdio servers (a `command` with no remote URL) are skipped, and the import prints how many remote servers were imported and how many local servers were skipped. Headers, `env` values, authorization tokens, URL credentials, and query strings are never copied into `mcp-lock.json` or printed. A remote URL that contains credentials or query parameters is skipped.

After you have reviewed a reported change, refresh the lockfile on purpose:
```bash
npx @nodewright/mcp-lock update
```

If you cloned this repo, run `node mcp-lock/bin/mcp-lock.mjs <command>` instead of `npx @nodewright/mcp-lock`.

## Commands

```
mcp-lock init   [--config <path>] [--from-cursor [path]] [--from-claude [path]] [--server <id>] [--url <remote-url>] [--lockfile <path>] [--api <base-url>] [--json]
mcp-lock check  [--lockfile <path>] [--api <base-url>] [--json]
mcp-lock update [--lockfile <path>] [--api <base-url>] [--json]
```

| Option | Description |
| --- | --- |
| `--config <path>` | MCP config file to scan (repeatable, `init` only). Defaults to `.cursor/mcp.json`, `.mcp.json`, `mcp_config.json`, `claude_desktop_config.json`. |
| `--from-cursor [path]` | Import remote servers from a Cursor MCP config (`init` only). Default: `./.cursor/mcp.json`, then `~/.cursor/mcp.json`. An explicit path is the only file read. |
| `--from-claude [path]` | Import remote servers from a Claude Code or Claude Desktop MCP config (`init` only). Default: `./.mcp.json`, then `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%/Claude/claude_desktop_config.json` on Windows, or `~/.config/Claude/claude_desktop_config.json` on Linux. An explicit path is the only file read. |
| `--server <id>` | Registry server name or slug to pin (repeatable, `init` only). |
| `--url <remote-url>` | Remote MCP server URL to pin (repeatable, `init` only). |
| `--lockfile <path>` | Path to the lockfile (default: `mcp-lock.json`). |
| `--api <base-url>` | Provenance API base URL (default: `https://mcp.nodewright.com`, or `MCP_LOCK_API_URL` if set). |
| `--json` | Output machine-readable JSON. |
| `-h, --help` | Show help. |
| `-v, --version` | Show version. |

`--config`, `--from-cursor`, `--from-claude`, `--server`, and `--url` are rejected on `check` and `update`. `check` and `update` ignore the `api` value stored in the lockfile; only `--api` or `MCP_LOCK_API_URL` can point them at a different API.

## CI with GitHub Actions

Run the CLI directly:

```yaml
name: mcp-lock
on:
  pull_request:
  schedule:
    - cron: "0 6 * * *"

permissions:
  contents: read

jobs:
  mcp-lock:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npx @nodewright/mcp-lock@0.2.0 check --lockfile mcp-lock.json
```

Or use the bundled composite action from this repo:

```yaml
- uses: nodewright-llc/mcp-registry/mcp-lock@main
  with:
    lockfile: mcp-lock.json
```

Requires GitHub Actions runner v2.327.1 or later (`actions/setup-node` v5+ runs on `node24`). GitHub-hosted runners meet this automatically; older self-hosted runners or GitHub Enterprise Server installations may need an upgrade.

Action inputs:
- `lockfile`: path to your lockfile (default: `mcp-lock.json`)
- `api-url`: provenance API base URL (default: `https://mcp.nodewright.com`)
- `node-version`: Node.js version 22.13 or newer (default: `22`)
- `json`: set to `true` for machine-readable JSON output (default: `false`)

Commit `mcp-lock.json` to your repo so CI checks against the versions you approved.

## What `check` Detects

- **Repo owner mismatch** (`CRITICAL`): an `io.github.<owner>/...` server points to a GitHub repository owned by a different account.
- **Tool schema drift** (`HIGH`): the server's `schema_hash` changed since you pinned it.
- **Tool count drift** (`MEDIUM`): tools were added or removed.
- **Auth mode drift** (`HIGH`): the server's observed auth mode changed (for example, from `oauth` to `none`).
- **Official status or repo URL change** (`HIGH`): official status flipped or the repository URL changed.
- **Remote URL change, removal, or opt-out** (`HIGH`): the server endpoint moved, the server disappeared from the API, or it opted out of monitoring.

## Exit Codes

- `0`: all pinned servers match live provenance, or the lockfile was written.
- `1`: `check` found drift or a repo-owner mismatch.
- `2`: usage error, missing or malformed lockfile, or network/API error.

## Provenance API

`GET https://mcp.nodewright.com/status/api/provenance.json`

Use one query mode per request:
- `?server=<name-or-slug>`: one server by registry name, slug, or historical slug alias.
- `?url=<remote-url>`: one server by its remote MCP endpoint URL.
- `?servers=<a,b,c>`: up to 50 comma-separated server names or slugs.

Browse server status at https://mcp.nodewright.com/status.

## Package

- Zero runtime dependencies.
- MIT license.
- Published from GitHub Actions with npm trusted publishing (OIDC) and npm provenance attestations (SLSA v1), so each release is tied to the commit and workflow that built it.
