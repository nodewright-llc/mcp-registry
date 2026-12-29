// Public index in the https://llmstxt.org format. Content comes from server.json,
// the hosted server's tool definitions, and the public site pages.
const LLMS_TXT_PATH = "/llms.txt";

const LLMS_TXT_BODY = `# NodeWright Registry

> Search the official MCP Registry with verified vendor ranking and live health checks. Read-only.

Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub. Hosted on Cloudflare Workers: nothing to install, no API key, no sign-in. There is no paid placement. Not an official MCP project. The MCP Registry is a preview service with no SLA.

## MCP endpoint

- [NodeWright Registry](https://mcp.nodewright.com/): Finds MCP servers from the official registry and shows whether they are reachable.
- [MCP endpoint](https://mcp.nodewright.com/mcp): Streamable HTTP (streamable-http), read-only. Rate limit: 600 requests per minute per client IP. Anonymous aggregate operational telemetry is recorded. New analytics records do not store search query text, but older analytics records may still include a masked search string until they expire. Search queries are sent to the official MCP Registry. Each search cache entry can be reused for up to about 10 minutes. Results built from cached registry data can be reused for up to about 20 minutes after that data was fetched. The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text.
- [Install instructions](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#install): One-click install of the hosted Streamable HTTP endpoint.

## Read-only tools

- [search_servers](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#tools): Search the official MCP Registry for the latest servers whose names contain a 3-to-100-character substring, including spacing, hyphen, and underscore variants. Official results come first.
- [get_server](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#tools): Fetch one official MCP Registry server by exact name and version (default latest).
- [list_server_versions](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#tools): List published versions of one official MCP Registry server by exact name.
- [list_servers](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#tools): Browse the latest version of each server in the official MCP Registry without a search query, in the registry's name order.
- [check_server_health](https://github.com/nodewright-llc/mcp-registry/blob/main/README.md#tools): Live-check the remote endpoints of one official MCP Registry server by exact name and version (default latest).

## Server status

- [Live MCP server status](https://mcp.nodewright.com/status): Live uptime, latency, and tool-change tracking for remote MCP servers. Checked from Cloudflare.
- [Pricing](https://mcp.nodewright.com/status/pricing): Prices for mcp-lock and the provenance feed.
- [How NodeWright checks MCP servers](https://mcp.nodewright.com/status/about): Methodology for NodeWright's live MCP server status: what we check, what reachable and not reachable mean, how often, our User-Agent, and how to opt out. Reachable: Answered a basic request, including sign-in responses. We don't call tools.
- [Live MCP Ecosystem Map](https://mcp.nodewright.com/status/map): Interactive honeycomb map of monitored MCP servers, grouped by ecosystem category with live reachable, degraded, not reachable and unknown status.

## Discovery

- [AI catalog](https://mcp.nodewright.com/.well-known/ai-catalog.json): Machine-readable server card for NodeWright Registry, including its endpoint, license, and read-only tools.
- [Sitemap](https://mcp.nodewright.com/sitemap.xml): XML sitemap index for mcp.nodewright.com.

## Source and policies

- [GitHub repository](https://github.com/nodewright-llc/mcp-registry): Source, docs, and the local stdio version.
- [MIT License](https://github.com/nodewright-llc/mcp-registry/blob/main/LICENSE): The NodeWright Registry project is published under the MIT License.
- [Privacy](https://mcp.nodewright.com/privacy): How NodeWright Registry at mcp.nodewright.com uses personal data, how long it is kept, and what the status checks store.
- [Terms](https://mcp.nodewright.com/terms): Terms for NodeWright Registry and the status observations: point-in-time checks, no warranty, no security certification.

`;

function llmsTxtResponse(method) {
  return new Response(method === "HEAD" ? null : LLMS_TXT_BODY, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export { LLMS_TXT_PATH, llmsTxtResponse };
