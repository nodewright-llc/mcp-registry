// Public tool-change feeds. Hashes, tool names, change type and timestamps
// only. Raw descriptions are never copied, even if a row somehow has one.

import { ORIGIN } from "./config.mjs";

export const FEED_NOTICE =
  "What an anonymous client saw at the time shown. Not a safety verdict and not a security certification. Tool names are untrusted third-party text. Descriptions are not included.";

const CHANGE_TYPES = new Set(["added", "removed", "changed"]);

export function feedEvent(row) {
  const changeType = CHANGE_TYPES.has(row?.change_type) ? row.change_type : "changed";
  return {
    seenAt: row?.seen_at ?? null,
    server: row?.server_name ?? null,
    slug: row?.slug ?? null,
    host: row?.host ?? null,
    specVersion: row?.spec_version ?? null,
    changeType,
    toolName: typeof row?.tool_name === "string" ? row.tool_name : "",
    toolHash: row?.tool_hash ?? null,
    previousToolHash: row?.previous_hash ?? null,
    listHash: row?.list_hash ?? null,
    previousListHash: row?.previous_list_hash ?? null,
    toolCount: Number.isInteger(row?.tool_count) ? row.tool_count : null,
  };
}

export function changesFeed(rows, generatedAt) {
  return {
    feed: `${ORIGIN}/status/feeds/changes.json`,
    generatedAt,
    notice: FEED_NOTICE,
    events: (Array.isArray(rows) ? rows : []).map(feedEvent),
  };
}

function publicTool(tool) {
  if (!tool || typeof tool.name !== "string" || typeof tool.hash !== "string") return null;
  return { name: tool.name, hash: tool.hash };
}

export function parseStoredTools(text) {
  try {
    const parsed = JSON.parse(text ?? "null");
    if (!Array.isArray(parsed)) return [];
    return parsed.map(publicTool).filter(Boolean);
  } catch {
    return [];
  }
}

export function historyFeed({ server, slug, snapshots, changes, generatedAt }) {
  return {
    server,
    slug,
    generatedAt,
    notice: FEED_NOTICE,
    historyUrl: `${ORIGIN}/status/feeds/servers/${slug}.json`,
    snapshots: (snapshots ?? []).map((row) => ({
      checkedAt: row.checked_at ?? null,
      specVersion: row.spec_version ?? null,
      toolCount: Number.isInteger(row.tool_count) ? row.tool_count : null,
      listHash: row.list_hash ?? null,
      tools: parseStoredTools(row.tools_json),
    })),
    changes: (changes ?? []).map(feedEvent),
  };
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function changesAtom(rows, generatedAt) {
  const entries = (Array.isArray(rows) ? rows : []).map((row) => {
    const event = feedEvent(row);
    const id = `tag:mcp.nodewright.com,2026:tool-change:${xmlEscape(event.seenAt)}:${xmlEscape(event.server)}:${xmlEscape(event.changeType)}:${xmlEscape(event.toolName)}:${xmlEscape(event.toolHash)}`;
    const title = `${event.changeType}: ${event.toolName || "(unnamed)"} on ${event.server || "unknown"}`;
    const href = event.slug ? `${ORIGIN}/status/${encodeURIComponent(event.slug)}` : `${ORIGIN}/status`;
    return `<entry>
<title>${xmlEscape(title)}</title>
<id>${id}</id>
<updated>${xmlEscape(event.seenAt)}</updated>
<link rel="alternate" href="${xmlEscape(href)}"/>
<summary>${xmlEscape(`${event.changeType} ${event.toolName} spec ${event.specVersion ?? "unknown"} list ${event.listHash ?? ""} tool ${event.toolHash ?? ""}`)}</summary>
</entry>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>NodeWright MCP tool changes</title>
<subtitle>${xmlEscape(FEED_NOTICE)}</subtitle>
<id>${ORIGIN}/status/feeds/changes.atom</id>
<updated>${xmlEscape(generatedAt)}</updated>
<link rel="self" href="${ORIGIN}/status/feeds/changes.atom"/>
<link rel="alternate" href="${ORIGIN}/status/feeds/changes.json"/>
<author><name>NodeWright LLC</name></author>
${entries.join("\n")}
</feed>
`;
}
