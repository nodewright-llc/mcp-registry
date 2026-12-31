// Public tool-change feeds. Never copy raw descriptions or annotation text.

import { ORIGIN } from "./config.mjs";
import { changeImpact, publishedToolName, SAFETY_KEYS } from "./tool-watch.mjs";

export const FEED_NOTICE =
  "What an anonymous client saw at the time shown. Not a safety verdict and not a security certification. Safety labels are what the server claims. We don't run tools to check them. Tool and input names are untrusted third-party text. Descriptions are not included.";

const CHANGE_TYPES = new Set(["added", "removed", "changed"]);
const FIELD_KEYS = ["name", "description", "inputSchema", "outputSchema", "annotations"];

function hexOrNull(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function parseFields(text) {
  let parsed = text;
  if (typeof text === "string") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return parsed;
}

export function fieldRecord(text) {
  const parsed = parseFields(text);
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

const hintWords = {
  readOnlyHint: ["can change things", "read-only"],
  destructiveHint: ["only adds data", "can overwrite or delete data"],
  idempotentHint: ["repeating can have extra effects", "repeating has no extra effect"],
  openWorldHint: ["works within a closed system", "can interact with outside systems"],
};

function hintText(key, value) {
  return value === null ? "unspecified" : hintWords[key][Number(value)];
}

export function changeLabels(row) {
  if (row?.change_type !== "changed") return [];
  const data = parseFields(row.fields_json);
  const name = publishedToolName(row.tool_name);
  const labels = [];
  for (const key of SAFETY_KEYS) {
    const pair = data?.safetyChanges?.[key];
    if (!pair || pair.previous === pair.current) continue;
    if (![pair.previous, pair.current].every(value => value === null || typeof value === "boolean")) continue;
    labels.push(`The server changed its label for ${name} from ${hintText(key, pair.previous)} to ${hintText(key, pair.current)}.`);
  }
  if (data?.impactReason === "required_param") {
    const params = Array.isArray(data.addedRequired) ? data.addedRequired.slice(0, 5)
      .filter(value => typeof value === "string" && value.length > 0)
      .map(value => /^name-sha256:[a-f0-9]{64}$/.test(value) ? value : publishedToolName(value)) : [];
    const more = Number.isSafeInteger(data.addedCount) && data.addedCount > params.length
      ? ` and ${data.addedCount - params.length} more` : "";
    labels.push(`Breaking input change: ${name} now requires ${params.join(", ") || "a new input"}${more}`);
  }
  return labels;
}

export function feedEvent(row) {
  const changeType = CHANGE_TYPES.has(row?.change_type) ? row.change_type : "changed";
  const labels = changeLabels(row);
  const data = parseFields(row?.fields_json ?? row?.fieldHashes);
  const { fields, fieldHashes } = fieldRecord(data);
  const changeTypes = changeType === "changed" && Array.isArray(data?.changeTypes)
    ? ["safety_label_changed", "breaking_input_change"].filter(type => data.changeTypes.includes(type))
    : [];
  return {
    seenAt: row?.seen_at ?? null,
    server: row?.server_name ?? null,
    slug: row?.slug ?? null,
    host: row?.host ?? null,
    specVersion: row?.spec_version ?? null,
    changeType,
    ...(changeTypes.length ? { changeTypes } : {}),
    ...(labels.length ? { labels } : {}),
    id: Number.isInteger(row?.id) ? row.id : null,
    toolName: publishedToolName(row?.tool_name),
    toolHash: row?.tool_hash ?? null,
    previousToolHash: row?.previous_hash ?? null,
    listHash: row?.list_hash ?? null,
    previousListHash: row?.previous_list_hash ?? null,
    toolCount: Number.isInteger(row?.tool_count) ? row.tool_count : null,
    fields,
    fieldHashes,
    impact: changeImpact(row),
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

export function changesFeed(rows, generatedAt, { next = null, keyId = null } = {}) {
  return {
    feed: `${ORIGIN}/status/feeds/changes.json`,
    generatedAt,
    keyId,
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
  return { name: publishedToolName(tool.name), hash: tool.hash, fields };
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

export function historyFeed({ server, slug, snapshots, changes, generatedAt, keyId = null }) {
  return {
    server,
    slug,
    generatedAt,
    keyId,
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

// XML 1.0 Char: tab, LF, CR, #x20-#xD7FF, #xE000-#xFFFD, #x10000-#x10FFFF.
// U+FFFE and U+FFFF are excluded.
export function xmlEscape(value) {
  let text = "";
  for (const ch of String(value ?? "")) {
    const cp = ch.codePointAt(0);
    const allowed =
      cp === 0x9 ||
      cp === 0xa ||
      cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff);
    if (!allowed) continue;
    if (ch === "&") text += "&amp;";
    else if (ch === "<") text += "&lt;";
    else if (ch === ">") text += "&gt;";
    else if (ch === '"') text += "&quot;";
    else if (ch === "'") text += "&apos;";
    else text += ch;
  }
  return text;
}

function changeSummary(event) {
  const details = `${event.changeType} ${event.toolName} fields ${event.fields.join(",")} spec ${event.specVersion ?? "unknown"} list ${event.listHash ?? ""} tool ${event.toolHash ?? ""}`;
  const sentences = (event.labels ?? []).map(label => label.endsWith(".") ? label : `${label}.`);
  return [...sentences, details].join(" ");
}

export function changesAtom(rows, generatedAt) {
  const entries = (Array.isArray(rows) ? rows : []).map((row) => {
    const event = feedEvent(row);
    const id = `tag:mcp.nodewright.com,2026:tool-change:${xmlEscape(event.id ?? event.seenAt)}`;
    const title = `${event.changeType}: ${event.toolName || "(unnamed)"} on ${event.server || "unknown"}`;
    const href = event.slug ? `${ORIGIN}/status/${encodeURIComponent(event.slug)}` : `${ORIGIN}/status`;
    return `<entry>
<title>${xmlEscape(title)}</title>
<id>${id}</id>
<updated>${xmlEscape(event.seenAt)}</updated>
<link rel="alternate" href="${xmlEscape(href)}"/>
<summary>${xmlEscape(changeSummary(event))}</summary>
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
    const guid = `tag:mcp.nodewright.com,2026:tool-change:${event.id ?? event.seenAt}`;
    const summary = changeSummary(event);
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
