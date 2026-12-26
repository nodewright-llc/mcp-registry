# Install NodeWright Registry

Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.

Remote MCP server. Streamable HTTP. Zero auth required: no API key, no sign-in, no token.

Read-only MCP Skills extension: `io.modelcontextprotocol/skills`. Skill URI: `skill://mcp-registry/SKILL.md`. Methods: `skills/list`, `skills/get`, `resources/list`, `resources/read`.

## Endpoint

`https://mcp.nodewright.com/mcp`

## Config

```json
{"mcpServers":{"nodewright-mcp-registry":{"url":"https://mcp.nodewright.com/mcp"}}}
```

## Claude Code

```bash
claude mcp add --transport http nodewright-mcp-registry https://mcp.nodewright.com/mcp
```

## One-click

- Cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ==`
- VS Code: `vscode:mcp/install?%7B%22name%22%3A%22nodewright-mcp-registry%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.nodewright.com%2Fmcp%22%7D`

## Verify

No `Authorization` header. A successful call returns HTTP 200 and a JSON-RPC `result`.

```bash
curl -sS -D - -o /dev/null -X POST https://mcp.nodewright.com/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"directory-check","version":"0"}}}'
```
