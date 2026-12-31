import assert from "node:assert/strict";
import test from "node:test";
import { landingHtml } from "../remote/landing.mjs";

const html = landingHtml({ endpoint: "https://example.com/mcp", version: "1.0.0" });

test("landing uses the dark status theme and flat view tabs", () => {
  assert.match(html, /body(?:\.landing)?\{[^}]*background:#090d14/);
  assert.doesNotMatch(html, /#0b57d0|border-radius:\s*999|prefers-color-scheme/i);
  const tabs = html.match(/<nav class="view-tabs" aria-label="Status views">([\s\S]*?)<\/nav>/);
  assert.ok(tabs);
  assert.match(tabs[1], /<a href="\/status">Status Table<\/a>\s*<a href="\/status\/map">Ecosystem Map<\/a>/);
  assert.doesNotMatch(tabs[1], /aria-current/);
});

function normalize(text) {
  return text.replace(/\s+/g, " ").trim();
}

test("landing page text matches the expected content, including the Claude start link", () => {
  const body = html.match(/<body class="landing">([\s\S]*?)<\/body>/)[1];
  const text = body.replace(/<[^>]*>/g, "");
  const original = `NodeWright Registry
Finds MCP servers from the official registry and shows whether they are reachable.
Live MCP server status
Using this from Claude? See how to connect it and try it.
You can look at the live status page without installing anything. Install options are below if you want to search from an editor.
Add to Cursor
Install in VS Code
Claude Code:
claude mcp add --transport http nodewright-mcp-registry https://mcp.nodewright.com/mcp
Config:
{&quot;mcpServers&quot;:{&quot;nodewright-mcp-registry&quot;:{&quot;url&quot;:&quot;https://mcp.nodewright.com/mcp&quot;}}}
Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.
NodeWright Registry is a read-only downstream client of the open official MCP Registry at registry.modelcontextprotocol.io, which publishes its index for clients like this one. Official MCP Registry metadata is published under the CC0 1.0 public-domain dedication and the registry is built for registry aggregators. On that open index, NodeWright Registry adds its own live health checks, auth hints, verified-vendor flags, and status feeds, plus verified vendor ranking (known publisher namespaces are labeled official and listed first) and SSRF-guarded endpoint checks. Hosted on Cloudflare Workers: nothing to install, no API key, no sign-in. Version 1.0.0.
mcp.nodewright.com focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so this site does not use them. There is no paid placement. Publisher namespaces are the ones the official MCP Registry verifies. Tool-change feeds are signed with Ed25519.
Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.
This server also supports the official MCP Skills extension, io.modelcontextprotocol/skills, read-only. Skills-aware clients can call skills/list and skills/get for skill://mcp-registry/SKILL.md, list it with resources/list, and read it with resources/read. Clients that do not use Skills keep using the six tools as before.
Endpoint (Streamable HTTP):
https://example.com/mcp
Rate limit: 600 requests per minute per client IP. Anonymous aggregate operational telemetry is recorded. Search query text is not stored. Privacy · Terms · Support · Live status.
Example prompts
Find the official Stripe MCP server and tell me who publishes it.
What versions of com.stripe/mcp have been published?
List the latest MCP servers published under the com.cloudflare.mcp namespace.
Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.
One-click install
Add to Cursor
Install in VS Code
Install in VS Code Insiders
Each client shows the server and asks you to confirm before it is added.
Claude Desktop and Claude.ai
In Claude, open Connectors, choose Add custom connector, then paste this URL: https://example.com/mcp
Claude Code
claude mcp add --transport http nodewright-mcp-registry https://example.com/mcp
Config files
Cursor (~/.cursor/mcp.json or .cursor/mcp.json):
{
  &quot;mcpServers&quot;: {
    &quot;nodewright-mcp-registry&quot;: {
      &quot;url&quot;: &quot;https://example.com/mcp&quot;
    }
  }
}
VS Code (.vscode/mcp.json):
{
  &quot;servers&quot;: {
    &quot;nodewright-mcp-registry&quot;: {
      &quot;type&quot;: &quot;http&quot;,
      &quot;url&quot;: &quot;https://example.com/mcp&quot;
    }
  }
}
A client that only speaks stdio can bridge with mcp-remote (needs Node.js):
{
  &quot;mcpServers&quot;: {
    &quot;nodewright-mcp-registry&quot;: {
      &quot;command&quot;: &quot;npx&quot;,
      &quot;args&quot;: [
        &quot;-y&quot;,
        &quot;mcp-remote&quot;,
        &quot;https://example.com/mcp&quot;
      ]
    }
  }
}
Source, docs, and the local stdio version: github.com/nodewright-llc/mcp-registry. Machine-readable info: send this page's URL with Accept: application/json. Health: /health.
Not an official MCP project. The MCP Registry is a preview service with no SLA.
NodeWright Registry on Glama`;
  assert.equal(normalize(text), normalize("Status Table Ecosystem Map " + original));
});
