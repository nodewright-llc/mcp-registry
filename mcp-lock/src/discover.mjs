// Discover remote MCP servers from standard local MCP client config files.
// Supports .cursor/mcp.json, .mcp.json, and claude_desktop_config.json.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEFAULT_CONFIG_PATHS = [
  ".cursor/mcp.json",
  ".mcp.json",
  "claude_desktop_config.json",
];

export function normalizeUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    parsed.hash = "";
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function extractRemoteEntriesFromConfig(configObj, sourcePath = "<config>") {
  if (!configObj || typeof configObj !== "object" || Array.isArray(configObj)) {
    throw new Error(`Config file ${sourcePath} must contain a JSON object.`);
  }
  const containers = [configObj.mcpServers, configObj.servers].filter(
    (c) => c && typeof c === "object" && !Array.isArray(c),
  );
  const found = [];
  for (const map of containers) {
    for (const [alias, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== "object") continue;
      const rawUrl =
        typeof entry.url === "string"
          ? entry.url
          : typeof entry.serverUrl === "string"
            ? entry.serverUrl
            : typeof entry.remote?.url === "string"
              ? entry.remote.url
              : null;
      if (!rawUrl) continue;
      const normalized = normalizeUrl(rawUrl);
      if (!normalized) continue;
      found.push({
        alias,
        url: rawUrl.trim(),
        normalizedUrl: normalized,
        source: sourcePath,
      });
    }
  }
  return found;
}

export function discoverFromConfigs({ cwd = process.cwd(), configPaths = [] } = {}) {
  const explicit = configPaths.length > 0;
  const candidates = explicit ? configPaths : DEFAULT_CONFIG_PATHS;
  const entries = [];
  const seenUrls = new Set();
  const scannedFiles = [];

  for (const rel of candidates) {
    const abs = resolve(cwd, rel);
    if (!existsSync(abs)) {
      if (explicit) {
        throw new Error(`Config file not found: ${rel}`);
      }
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(abs, "utf8"));
    } catch (err) {
      throw new Error(`Failed to parse JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
    scannedFiles.push(rel);
    for (const item of extractRemoteEntriesFromConfig(parsed, rel)) {
      if (!seenUrls.has(item.normalizedUrl)) {
        seenUrls.add(item.normalizedUrl);
        entries.push(item);
      }
    }
  }
  return { entries, scannedFiles };
}
