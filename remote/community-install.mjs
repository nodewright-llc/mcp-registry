// Short-name install links for community directories (Cline, awesome lists).
// Fixed to the public hosted endpoint. The longer `nodewright-mcp-registry`
// links in landing.mjs and status/src/install.mjs stay as they are.

export const HOSTED_MCP_URL = "https://mcp.nodewright.com/mcp";
export const COMMUNITY_NAME = "nodewright";
export const INDEPENDENT_DISCLAIMER =
  "Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.";
// The listing URL already published in README.md. Do not invent another.
export const GLAMA_LISTING_URL = "https://glama.ai/mcp/servers/nodewright-llc/mcp-registry";

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function communityInstall() {
  const cursorConfig = base64(JSON.stringify({ url: HOSTED_MCP_URL }));
  const vscodeConfig = encodeURIComponent(
    JSON.stringify({ name: COMMUNITY_NAME, type: "http", url: HOSTED_MCP_URL }),
  );
  return {
    cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=${COMMUNITY_NAME}&config=${cursorConfig}`,
    vscode: `vscode:mcp/install?${vscodeConfig}`,
    claudeCode: `claude mcp add --transport http ${COMMUNITY_NAME} ${HOSTED_MCP_URL}`,
    json: JSON.stringify({ mcpServers: { [COMMUNITY_NAME]: { url: HOSTED_MCP_URL } } }),
  };
}
