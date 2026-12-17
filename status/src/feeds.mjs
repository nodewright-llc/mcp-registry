// Public tool-change feeds. Hashes, tool names, change type and timestamps
// only. Raw descriptions are never copied, even if a row somehow has one.

import { ORIGIN } from "./config.mjs";

export const FEED_NOTICE =
  "What an anonymous client saw at the time shown. Not a safety verdict and not a security certification. Tool names are untrusted third-party text. Descriptions are not included.";

const CHANGE_TYPES = new Set(["added", "removed", "changed"]);
const FIELD_KEYS = ["name", "description", "inputSchema", "outputSchema", "annotations"];

function hexOrNull(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

// fields_json is { description: { hash, previous } }. Only 64-char hex is kept.
export function fieldRecord(text) {
  let parsed = text;
  if (typeof text === "string") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const fieldHashes = {};
  if (parsed && typeof parsed === "object") {
    for (const key of FIELD_KEYS) {
      const item = parsed[key];
      if (!item || typeof item !== "object") continue;
      const hash = hexOrNull(item.hash);
      const previous = hexOrNull(item.previous);
      if (!hash && !previous) continue;
      fieldHashes[key] = { hash, previous };
    }
  }
  return { fields: Object.keys(fieldHashes), fieldHashes };
}

export function feedEvent(row) {
  const changeType = CHANGE_TYPES.has(row?.change_type) ? row.change_type : "changed";
  const { fields, fieldHashes } = fieldRecord(row?.fields_json ?? row?.fieldHashes);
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
    fields,
    fieldHashes,
  };
}

export function feedNextUrl({ since, before, beforeId, limit }) {
  const query = new URLSearchParams();
  if (since) query.set("since", since);
  query.set("before", before);
  query.set("before_id", String(beforeId));
  if (limit && limit !== 100) query.set("limit", String(limit));
  return `${ORIGIN}/status/feeds/changes.json?${query}`;
}

export function changesFeed(rows, generatedAt, { next = null } = {}) {
  return {
    feed: `${ORIGIN}/status/feeds/changes.json`,
    generatedAt,
    notice: FEED_NOTICE,
    next,
    events: (Array.isArray(rows) ? rows : []).map(feedEvent),
  };
}

function publicTool(tool) {
  if (!tool || typeof tool.name !== "string" || typeof tool.hash !== "string") return null;
  const fields = {};
  for (const key of FIELD_KEYS) {
    const value = hexOrNull(tool.fields?.[key]);
    if (value) fields[key] = value;
  }
  return { name: tool.name, hash: tool.hash, fields };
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
<summary>${xmlEscape(`${event.changeType} ${event.toolName} fields ${event.fields.join(",")} spec ${event.specVersion ?? "unknown"} list ${event.listHash ?? ""} tool ${event.toolHash ?? ""}`)}</summary>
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
<link rel="alternate" type="application/rss+xml" href="${ORIGIN}/status/feeds/changes.rss"/>
<author><name>NodeWright LLC</name></author>
${entries.join("\n")}
</feed>
`;
}

function rfc822(iso) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toUTCString();
}

export function changesRss(rows, generatedAt) {
  const items = (Array.isArray(rows) ? rows : []).map((row) => {
    const event = feedEvent(row);
    const href = event.slug ? `${ORIGIN}/status/${encodeURIComponent(event.slug)}` : `${ORIGIN}/status`;
    const title = `${event.changeType}: ${event.toolName || "(unnamed)"} on ${event.server || "unknown"}`;
    const guid = `tag:mcp.nodewright.com,2026:tool-change:${event.seenAt}:${event.server}:${event.changeType}:${event.toolName}:${event.toolHash}`;
    const summary = `${event.changeType} ${event.toolName} fields ${event.fields.join(",")} spec ${event.specVersion ?? "unknown"} list ${event.listHash ?? ""} tool ${event.toolHash ?? ""}`;
    return `<item>
<title>${xmlEscape(title)}</title>
<link>${xmlEscape(href)}</link>
<guid isPermaLink="false">${xmlEscape(guid)}</guid>
<pubDate>${xmlEscape(rfc822(event.seenAt))}</pubDate>
<description>${xmlEscape(summary)}</description>
</item>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
<channel>
<title>NodeWright MCP tool changes</title>
<link>${ORIGIN}/status/feeds/changes.rss</link>
<description>${xmlEscape(FEED_NOTICE)}</description>
<lastBuildDate>${xmlEscape(rfc822(generatedAt))}</lastBuildDate>
${items.join("\n")}
</channel>
</rss>
`;
}
