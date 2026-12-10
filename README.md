# MCP Registry

Read-only MCP server for the official MCP Registry at https://registry.modelcontextprotocol.io. The registry is in preview and has no SLA. This server does not publish anything, and it needs no API key.

Author: NodeWright LLC. License: MIT.

## Quick start

Node.js 18 or newer. Check with `node -v`.

```bash
npx -y nodewright-mcp-registry
```

MCP client config:

```json
{
  "mcpServers": {
    "mcp-registry": {
      "command": "npx",
      "args": ["-y", "nodewright-mcp-registry"]
    }
  }
}
```

The npm package name is `nodewright-mcp-registry`. It ships the MCP server (`server.mjs` and a small launcher). It does not include `plugin.json`, `mcp.json`, or `skills/`.

## Tools

1. `search_servers`: find the latest matching servers by a name substring (at least 3 characters).
2. `get_server`: inspect one exact server name. Version defaults to latest.
3. `list_server_versions`: list published versions of one named server. The default is the 20 newest. The maximum is 100.

These tools only read the registry. Each result says that names, titles, descriptions, and other text were fetched from the remote registry and are untrusted third-party data. Descriptions are capped at 500 characters.

## Cursor plugin

This repo is also a Cursor Agent Plugin (`plugin.json`, `mcp.json`, and `skills/`). mcp.json starts the server with npx -y nodewright-mcp-registry over stdio, so no working directory is needed. Copy the repo into `~/.cursor/plugins/local/mcp-registry` (on Windows, `%USERPROFILE%\.cursor\plugins\local\mcp-registry`), then reload Cursor. Copy the files. A symlink to a checkout outside that folder is skipped.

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
