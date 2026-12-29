// Public discovery document for https://ai-catalog.io/spec/.
// server.json and package.json are the source metadata; test/ai-catalog.test.mjs
// keeps this document in sync with them. PulseMCP's own catalog uses specVersion 1.0.
import { SUPPORTED_PROTOCOLS, TOOLS } from "../lib/core.mjs";

const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";

const AI_CATALOG_BODY = JSON.stringify({
  specVersion: "1.0",
  host: {
    displayName: "NodeWright LLC",
    identifier: "https://mcp.nodewright.com",
    documentationUrl: "https://github.com/nodewright-llc/mcp-registry#readme",
  },
  entries: [
    {
      identifier: "urn:air:nodewright.com:mcp:mcp-registry",
      type: "application/mcp-server-card+json",
      displayName: "NodeWright Registry",
      description: "Search the official MCP Registry with verified vendor ranking and live health checks. Read-only.",
      data: {
        $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
        name: "io.github.nodewright-llc/mcp-registry",
        title: "NodeWright Registry",
        description: "Search the official MCP Registry with verified vendor ranking and live health checks. Read-only.",
        version: "0.4.0",
        repository: {
          url: "https://github.com/nodewright-llc/mcp-registry",
          source: "github",
        },
        websiteUrl: "https://mcp.nodewright.com",
        icons: [
          {
            src: "https://avatars.githubusercontent.com/u/365016340?v=4",
            mimeType: "image/png",
            sizes: ["420x420"],
          },
        ],
        remotes: [
          {
            type: "streamable-http",
            url: "https://mcp.nodewright.com/mcp",
            supportedProtocolVersions: [...SUPPORTED_PROTOCOLS],
          },
        ],
      },
      extensions: {
        "https://ai-catalog.org/extensions/metadata": {
          license: "MIT",
          tools: TOOLS.map(({ name, annotations }) => ({
            name,
            annotations: { readOnlyHint: annotations.readOnlyHint },
          })),
        },
        "https://ai-catalog.org/extensions/policy-urls": {
          privacyPolicyUrl: "https://mcp.nodewright.com/privacy",
          termsOfServiceUrl: "https://mcp.nodewright.com/terms",
        },
      },
    },
  ],
});

function aiCatalogResponse(method) {
  return new Response(method === "HEAD" ? null : AI_CATALOG_BODY, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export { AI_CATALOG_PATH, aiCatalogResponse };
