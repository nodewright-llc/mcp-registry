// Discover remote MCP servers from standard local MCP client config files.
// Supports .cursor/mcp.json, .mcp.json, mcp_config.json, and claude_desktop_config.json.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEFAULT_CONFIG_PATHS = [
  ".cursor/mcp.json",
  ".mcp.json",
  "mcp_config.json",
  "claude_desktop_config.json",
];

function isPrivateOrLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || (!host.includes(".") && !host.includes(":"))) return true;
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1" || /^(?:f[cd]|fe[89ab][0-9a-f])/i.test(host)) return true;
    // IPv4-mapped IPv6 (dotted or WHATWG hex form like ::ffff:7f00:1)
    const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host);
    if (mappedDotted) return isPrivateOrLocalHost(mappedDotted[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrLocalHost(dotted);
    }
  }
  return false;
}

function hasSensitivePathSegment(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true; // Reject malformed percent-encoding as unsafe
  }
  const segments = decoded.split(/[\/\\]+/).filter(Boolean);
  for (const seg of segments) {
    if (/^(?:sk|pk|ghp|gho|pat|tok|secret|apikey|api_key)[_-]/i.test(seg)) return true;
    if (/^(?:token|secret|apikey|api-key|auth|key)$/i.test(seg)) return true;
    if (seg.length >= 24 && /^[A-Za-z0-9._-]+$/.test(seg) && /[A-Za-z]/.test(seg) && /\d/.test(seg)) return true;
  }
  return false;
}

export function redactUrl(raw) {
  try {
    const parsed = new URL(String(raw).trim());
    const hasPath = parsed.pathname && parsed.pathname !== "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${hasPath ? "/<redacted>" : ""}`;
  } catch {
    return "<invalid-url>";
  }
}

export function validatePublicRemoteUrl(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "URL must be a string" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "URL is empty" };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "URL is malformed" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "URL must use http or https" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URL contains embedded credentials and will not be sent to the provenance API" };
  }
  if (parsed.search) {
    return { ok: false, reason: "URL contains query parameters (possible tokens) and will not be sent to the provenance API" };
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { ok: false, reason: "URL points to a local or private network address and will not be sent to the provenance API" };
  }
  if (hasSensitivePathSegment(parsed.pathname)) {
    return { ok: false, reason: "URL path appears to contain a token or secret segment and will not be sent to the provenance API" };
  }
  parsed.hash = "";
  // Trailing slashes are kept: /mcp and /mcp/ can be different endpoints.
  return {
    ok: true,
    normalizedUrl: `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`,
  };
}

export function normalizeUrl(raw) {
  const check = validatePublicRemoteUrl(raw);
  return check.ok ? check.normalizedUrl : null;
}


function remoteUrlOf(entry) {
  if (typeof entry.url === "string") return entry.url;
  if (typeof entry.serverUrl === "string") return entry.serverUrl;
  if (typeof entry.httpUrl === "string") return entry.httpUrl;
  if (typeof entry.remote?.url === "string") return entry.remote.url;
  return null;
}

function isLocalStdioEntry(entry) {
  return typeof entry.command === "string" && entry.command.trim() !== "" && !remoteUrlOf(entry);
}

export function extractRemoteEntriesFromConfig(configObj, sourcePath = "<config>") {
  if (!configObj || typeof configObj !== "object" || Array.isArray(configObj)) {
    throw new Error(`Config file ${sourcePath} must contain a JSON object.`);
  }
  const containers = [configObj.mcpServers, configObj.servers].filter(
    (c) => c && typeof c === "object" && !Array.isArray(c),
  );
  const found = [];
  const skipped = [];
  for (const map of containers) {
    for (const [alias, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== "object") continue;
      const rawUrl = remoteUrlOf(entry);
      if (!rawUrl) continue;
      const check = validatePublicRemoteUrl(rawUrl);
      if (!check.ok) {
        skipped.push({ alias, redactedUrl: redactUrl(rawUrl), reason: check.reason, source: sourcePath });
        continue;
      }
      found.push({
        alias,
        url: check.normalizedUrl,
        normalizedUrl: check.normalizedUrl,
        source: sourcePath,
      });
    }
  }
  return { found, skipped };
}

export function discoverFromConfigs({ cwd = process.cwd(), configPaths = [] } = {}) {
  const explicit = configPaths.length > 0;
  const candidates = explicit ? configPaths : DEFAULT_CONFIG_PATHS;
  const entries = [];
  const skipped = [];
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
      throw new Error(`Failed to parse JSON in ${rel}.`);
    }
    scannedFiles.push(rel);
    const extracted = extractRemoteEntriesFromConfig(parsed, rel);
    skipped.push(...extracted.skipped);
    for (const item of extracted.found) {
      if (!seenUrls.has(item.normalizedUrl)) {
        seenUrls.add(item.normalizedUrl);
        entries.push(item);
      }
    }
  }
  return { entries, skipped, scannedFiles };
}

// --server takes a registry name or slug. If a URL (or anything carrying
// credentials or a query string) is passed, reject it before it is sent to the
// API or echoed back, and never repeat the raw value.
export function sanitizeServerIdentifier(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { ok: false, display: "<empty>", reason: "server identifier is empty" };
  const urlShaped = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  if (urlShaped) {
    const check = validatePublicRemoteUrl(value);
    if (!check.ok) return { ok: false, display: redactUrl(value), reason: check.reason };
    return { ok: false, display: redactUrl(value), reason: "looks like a URL; pass it with --url instead" };
  }
  if (/[@?#]/.test(value) || /\s/.test(value)) {
    return {
      ok: false,
      display: "<redacted>",
      reason: "server identifier must not contain credentials, query strings, fragments, or whitespace",
    };
  }
  if (value.length > 512) return { ok: false, display: "<redacted>", reason: "server identifier is too long" };
  return { ok: true, value };
}

function configEntries(configObj) {
  const containers = [configObj.mcpServers, configObj.servers].filter(
    (c) => c && typeof c === "object" && !Array.isArray(c),
  );
  const entries = [];
  for (const map of containers) {
    for (const [alias, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      entries.push([alias, entry]);
    }
  }
  return entries;
}

// Read one MCP client config for --from-cursor / --from-claude.
// Only clean public remote URLs are returned. headers, env, and other secret
// fields are never copied, and unsafe URLs are reported only in redacted form.
export function importRemoteServersFromConfigFile(absPath, displayPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absPath, "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new Error("Config file not found: " + displayPath);
    }
    throw new Error("Failed to parse JSON in " + displayPath + ".");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Config file " + displayPath + " must contain a JSON object.");
  }
  const extracted = extractRemoteEntriesFromConfig(parsed, displayPath);
  let stdioSkipped = 0;
  for (const [, entry] of configEntries(parsed)) {
    if (isLocalStdioEntry(entry)) stdioSkipped += 1;
  }
  return {
    path: displayPath,
    entries: extracted.found,
    skipped: extracted.skipped,
    stdioSkipped,
    remoteCount: extracted.found.length,
  };
}

export function cursorConfigCandidates({ cwd, homeDir }) {
  return [
    { abs: resolve(cwd, ".cursor/mcp.json"), display: ".cursor/mcp.json" },
    { abs: resolve(homeDir, ".cursor/mcp.json"), display: "~/.cursor/mcp.json" },
  ];
}

export function claudeConfigCandidates({ cwd, homeDir, platform, env }) {
  const candidates = [{ abs: resolve(cwd, ".mcp.json"), display: ".mcp.json" }];
  if (platform === "darwin") {
    candidates.push({
      abs: resolve(homeDir, "Library/Application Support/Claude/claude_desktop_config.json"),
      display: "~/Library/Application Support/Claude/claude_desktop_config.json",
    });
  } else if (platform === "win32") {
    const appData = typeof env.APPDATA === "string" && env.APPDATA.trim() ? env.APPDATA : resolve(homeDir, "AppData/Roaming");
    candidates.push({
      abs: resolve(appData, "Claude/claude_desktop_config.json"),
      display: "%APPDATA%/Claude/claude_desktop_config.json",
    });
  } else {
    candidates.push({
      abs: resolve(homeDir, ".config/Claude/claude_desktop_config.json"),
      display: "~/.config/Claude/claude_desktop_config.json",
    });
  }
  return candidates;
}

export function resolveImportConfig({ explicitPath, candidates, cwd, label }) {
  if (explicitPath) {
    const abs = resolve(cwd, explicitPath);
    if (!existsSync(abs)) {
      throw new Error("Config file not found: " + explicitPath);
    }
    return { abs, display: explicitPath };
  }
  for (const candidate of candidates) {
    if (existsSync(candidate.abs)) return candidate;
  }
  const searched = candidates.map((c) => c.display).join(", ");
  throw new Error("No " + label + " MCP config found. Looked for: " + searched + ".");
}
