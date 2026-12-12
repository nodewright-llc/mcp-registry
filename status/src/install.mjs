// One-click install links for a remote MCP server: Cursor, VS Code, Claude
// Desktop (through mcp-remote) and Claude Code. installLinks(name, url) is the
// generalised helper from spec §8. remote/landing.mjs has its own installLinks,
// but it is fixed to NodeWright's server name, so this one takes any name. The
// Cursor link uses the same https://cursor.com/install-mcp web form as
// remote/landing.mjs. Used for NodeWright's own endpoint on every page and,
// clearly labelled, for the tracked server's own remote URL.

import { blockedReason } from "../../lib/health.mjs";
import { MCP_ENDPOINT } from "./config.mjs";

export const NODEWRIGHT_NAME = "nodewright-mcp-registry";

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// A client config key: lowercase letters, digits and dashes.
export function safeClientName(name) {
  return String(name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "mcp-server";
}

// A URL that may be offered as an install target: public https only (the
// probe SSRF guard), and nothing a shell would interpret inside single quotes.
export function installableUrl(url) {
  if (typeof url !== "string" || blockedReason(url) !== null) return null;
  let href;
  try {
    href = new URL(url.trim()).href;
  } catch {
    return null;
  }
  if (/['"\\\s<>`]/.test(href)) return null;
  return href;
}

export function installLinks(name, url, { transport = "streamable-http" } = {}) {
  const href = installableUrl(url);
  if (!href) return null;
  const clientName = safeClientName(name);
  const sse = transport === "sse";
  const cursorConfig = base64(JSON.stringify({ url: href }));
  const vscode = JSON.stringify({ name: clientName, type: sse ? "sse" : "http", url: href });
  return {
    name: clientName,
    url: href,
    cursor: `https://cursor.com/install-mcp?name=${encodeURIComponent(clientName)}&config=${encodeURIComponent(cursorConfig)}`,
    vscode: `vscode:mcp/install?${encodeURIComponent(vscode)}`,
    claudeDesktopConfig: JSON.stringify(
      { mcpServers: { [clientName]: { command: "npx", args: ["-y", "mcp-remote", href] } } },
      null,
      2,
    ),
    claudeCode: `claude mcp add --transport ${sse ? "sse" : "http"} ${clientName} '${href}'`,
  };
}

export const NODEWRIGHT_INSTALL = installLinks(NODEWRIGHT_NAME, MCP_ENDPOINT);
