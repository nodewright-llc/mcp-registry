// Passive tool-list watch for the status checker. Not used by check_server_health.
//
// Protocol (MCP 2026-07-28, verified against the spec changelog and the
// Streamable HTTP backward-compatibility section): try a stateless
// server/discover, then tools/list, with the protocol version and client
// capabilities in params._meta and the MCP-Protocol-Version and Mcp-Method
// headers. If that request is not a modern MCP response, fall back to the
// initialize handshake this checker used before (protocol 2025-06-18) and
// then tools/list. Never sends tools/call. Never follows redirects.
//
// Every response is untrusted: a size cap, a timeout, and JSON parsing only.
// Descriptions are hashed and then discarded. Nothing here stores raw text.

import { classifyNologin } from "./nologin-classify.mjs";
import { createHash } from "node:crypto";
import { blockedReason, parseRetryAfterSeconds } from "../../lib/health.mjs";
import { checkOAuthDiscovery } from "./oauth.mjs";
import { ERROR_BODY_CAP, compactFlags, headerSnapshot, scanTrustSignals } from "./trust-signals.mjs";

export const SPEC_2026_07_28 = "2026-07-28";
export const SPEC_2025_06_18 = "2025-06-18";
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_TOOLS = 400;
export const MAX_NAME_CHARS = 256;
export const PUBLISHED_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
export const MAX_CURSOR_CHARS = 512;
export const MAX_TOOL_PAGES = 2;
// Counted requests: server/discover, an optional initialize, an optional
// notifications/initialized, and at most two tools/list pages. A legacy
// session is then closed with DELETE, which is not part of this count, so a
// legacy server with two tool pages is 6 requests.
export const MAX_HTTP_PER_REMOTE = 5;

export const ALLOWED_METHODS = Object.freeze([
  "server/discover",
  "tools/list",
  "initialize",
  "notifications/initialized",
]);

// Modern servers use these JSON-RPC codes (2026-07-28). A body that carries
// one is a modern server, so the checker must not fall back to initialize.
// -32601 (method not found) is how a legacy server answers an unknown method,
// including on HTTP 404. It is not a reason to skip the initialize fallback.
const MODERN_ERROR_CODES = new Set([-32020, -32021, -32022]);

const CLIENT_INFO = { name: "nodewright-mcp-status", version: "1" };

// Separate hashes. "name" covers the tool name and title together.
export const FIELD_KEYS = ["name", "description", "inputSchema", "outputSchema", "annotations"];

export function recordedProtocolVersion(value, fallback = SPEC_2025_06_18) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// A name is published only when it is a short token. Anything else, including
// bidi controls and non-characters, is replaced with a hash of the raw name.
// An empty name is the list-level change emitted when the previous list was
// only a skipped marker, not a tool.
export const LIST_LEVEL_NAME = "(tool list)";

export function publishedToolName(name) {
  if (name === "") return LIST_LEVEL_NAME;
  if (typeof name === "string" && PUBLISHED_NAME.test(name)) return name;
  const basis = typeof name === "string" ? name : "";
  return `name-sha256:${sha256Hex(basis)}`;
}

function cleanName(name) {
  if (typeof name !== "string") return null;
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > MAX_NAME_CHARS ? chars.slice(0, MAX_NAME_CHARS).join("") : cleaned;
}

function jsonValue(value) {
  if (value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") return null;
    JSON.parse(encoded);
    return value;
  } catch {
    return null;
  }
}

function hexField(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

export function sanitizeFields(fields) {
  const out = {};
  for (const key of FIELD_KEYS) {
    const value = hexField(fields?.[key]);
    if (value) out[key] = value;
  }
  return out;
}

// MCP ToolAnnotations defaults apply only when comparing observed snapshots.
const SAFETY_DEFAULTS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
export const SAFETY_KEYS = Object.keys(SAFETY_DEFAULTS);

function safetyFlags(source) {
  return Object.fromEntries(SAFETY_KEYS.filter(key => typeof source?.[key] === "boolean").map(key => [key, source[key]]));
}

function safetyDiff(before, after) {
  // Missing metadata is a legacy baseline. An empty object is an observed
  // tool with no boolean hints. Null marks ambiguous duplicate tool names.
  if (!before || !after) return undefined;
  const changes = {};
  for (const key of SAFETY_KEYS) {
    const previous = typeof before[key] === "boolean" ? before[key] : SAFETY_DEFAULTS[key];
    const current = typeof after[key] === "boolean" ? after[key] : SAFETY_DEFAULTS[key];
    if (previous !== current) changes[key] = { previous, current };
  }
  return Object.keys(changes).length ? changes : undefined;
}

export function requiredParamNames(schema) {
  const required = schema && typeof schema === "object" ? schema.required : null;
  if (!Array.isArray(required)) return [];
  const names = [];
  for (const item of required) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!cleaned || cleaned.length > MAX_NAME_CHARS) continue;
    if (!names.includes(cleaned)) names.push(cleaned);
  }
  return names.sort();
}

export function hashTool(tool) {
  const name = cleanName(tool?.name);
  if (!name) return null;
  const title = typeof tool.title === "string" ? tool.title : null;
  const description = typeof tool.description === "string" ? tool.description : jsonValue(tool?.description);
  const fields = {
    name: sha256Hex(canonical({ name, title })),
    description: sha256Hex(canonical(description)),
    inputSchema: sha256Hex(canonical(jsonValue(tool?.inputSchema))),
    outputSchema: sha256Hex(canonical(jsonValue(tool?.outputSchema))),
    annotations: sha256Hex(canonical(jsonValue(tool?.annotations))),
  };
  return { name, hash: sha256Hex(canonical(fields)), fields, safety: safetyFlags(tool.annotations), required: requiredParamNames(tool?.inputSchema) };
}

// Full list hash, in the order the server returned. Per-tool hashes are
// grouped by name so a duplicate name still has one comparable hash.
export function hashToolList(tools) {
  if (!Array.isArray(tools)) return null;
  // Before any hashing: the server being checked controls the length.
  if (tools.length > MAX_TOOLS) return { incomplete: true, toolCount: tools.length, tools: [], listHash: null };
  const byName = new Map();
  let count = 0;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const hashed = hashTool(tool);
    if (!hashed) continue;
    count++;
    const existing = byName.get(hashed.name);
    if (!existing) byName.set(hashed.name, { name: hashed.name, parts: [hashed] });
    else existing.parts.push(hashed);
  }
  const entries = [];
  const done = new Set();
  for (const tool of tools) {
    const name = cleanName(tool?.name);
    if (!name || done.has(name)) continue;
    done.add(name);
    const group = byName.get(name);
    if (!group) continue;
    const fields =
      group.parts.length === 1
        ? group.parts[0].fields
        : Object.fromEntries(FIELD_KEYS.map((key) => [key, sha256Hex(canonical(group.parts.map((part) => part.fields[key])))]));
    const hash = group.parts.length === 1 ? group.parts[0].hash : sha256Hex(canonical(fields));
    const required = group.parts.length === 1 ? group.parts[0].required ?? [] : [...new Set(group.parts.flatMap((part) => part.required ?? []))].sort();
    entries.push({ name, hash, fields, required, safety: group.parts.length === 1 ? group.parts[0].safety : null });
  }
  // Hash stays name/hash/fields so adding comparison metadata does not look like a
  // tool-list change on the first check after this deploy.
  const hashed = entries.map(({ name, hash, fields }) => ({ name, hash, fields }));
  return {
    incomplete: false,
    toolCount: count,
    tools: entries,
    listHash: sha256Hex(canonical(hashed)),
  };
}

// previous/next are [{name, hash}] in any order. First observation (previous
// null) is a baseline: no events. Returns added, removed and changed only.
function fieldDiff(previousFields, nextFields) {
  const fieldHashes = {};
  const fields = [];
  for (const key of FIELD_KEYS) {
    const previous = hexField(previousFields?.[key]);
    const hash = hexField(nextFields?.[key]);
    if (previous === hash) continue;
    fields.push(key);
    fieldHashes[key] = { hash, previous };
  }
  return { fields, fieldHashes };
}

export function diffToolLists(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next)) return [];
  const prev = new Map(previous.filter((t) => t && typeof t.name === "string").map((t) => [t.name, t]));
  const nxt = new Map(next.filter((t) => t && typeof t.name === "string").map((t) => [t.name, t]));
  const events = [];
  for (const [name, tool] of nxt) {
    const before = prev.get(name);
    if (!before) {
      const { fields, fieldHashes } = fieldDiff(null, tool.fields);
      events.push({
        changeType: "added",
        toolName: name,
        toolHash: tool.hash ?? null,
        previousHash: null,
        fields,
        fieldHashes,
        required: Array.isArray(tool.required) ? tool.required : [],
        previousRequired: null,
      });
    } else if ((before.hash ?? null) !== (tool.hash ?? null)) {
      const { fields, fieldHashes } = fieldDiff(before.fields, tool.fields);
      events.push({
        changeType: "changed",
        toolName: name,
        toolHash: tool.hash ?? null,
        previousHash: before.hash ?? null,
        fields,
        fieldHashes,
        required: Array.isArray(tool.required) ? tool.required : [],
        safetyChanges: safetyDiff(before.safety, tool.safety),
        previousRequired: Array.isArray(before.required) ? before.required : null,
      });
    }
  }
  for (const [name, tool] of prev) {
    if (nxt.has(name)) continue;
    const { fields, fieldHashes } = fieldDiff(tool.fields, null);
    events.push({
      changeType: "removed",
      toolName: name,
      toolHash: null,
      previousHash: tool.hash ?? null,
      fields,
      fieldHashes,
      required: [],
      previousRequired: Array.isArray(tool.required) ? tool.required : [],
    });
  }
  return classifyDiffEvents(events);
}

function addedRequired(previous, next) {
  const before = new Set(Array.isArray(previous) ? previous : []);
  return (Array.isArray(next) ? next : []).filter((name) => !before.has(name));
}

function schemaKey(event, side) {
  const rec = event.fieldHashes?.inputSchema;
  if (!rec) return null;
  return side === "previous" ? rec.previous ?? null : rec.hash ?? null;
}

// Rename only when one removed tool and one added tool share the same input
// schema hash. Any other remove+add pair stays removed + added.
function renamePairs(events) {
  const removed = events.filter((event) => event.changeType === "removed");
  const added = events.filter((event) => event.changeType === "added");
  const usedAdded = new Set();
  const renamedRemoved = new Set();
  const renamedAdded = new Set();
  for (const gone of removed) {
    const key = schemaKey(gone, "previous");
    if (!key) continue;
    const matches = added.filter((item) => !usedAdded.has(item.toolName) && schemaKey(item, "next") === key);
    if (matches.length !== 1) continue;
    const only = matches[0];
    const rivals = removed.filter((item) => item.toolName !== gone.toolName && schemaKey(item, "previous") === key);
    if (rivals.length > 0) continue;
    usedAdded.add(only.toolName);
    renamedRemoved.add(gone.toolName);
    renamedAdded.add(only.toolName);
  }
  return { renamedRemoved, renamedAdded };
}

// breaking: tool removed, tool renamed, or a new required input on an existing
// tool. non-breaking: tool added, optional parameter, description-only change.
export function classifyDiffEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const { renamedRemoved, renamedAdded } = renamePairs(list);
  return list.map((event) => {
    let impact = "non-breaking";
    let impactReason = event.changeType;
    if (event.changeType === "removed") {
      impact = "breaking";
      impactReason = renamedRemoved.has(event.toolName) ? "renamed" : "removed";
    } else if (event.changeType === "added" && renamedAdded.has(event.toolName)) {
      impact = "breaking";
      impactReason = "renamed";
    } else if (event.changeType === "changed" && event.fields?.includes("inputSchema")) {
      const added = Array.isArray(event.previousRequired) ? addedRequired(event.previousRequired, event.required) : [];
      if (added.length) {
        impact = "breaking";
        impactReason = "required_param";
        // Bound the change row independently of the size of the schema.
        return { ...event, impact, impactReason, addedRequired: added.slice(0, 5).map(publishedToolName), addedCount: added.length };
      }
    }
    return { ...event, impact, impactReason };
  });
}

export function changeImpact(row) {
  if (row?.impact === "breaking" || row?.impact === "non-breaking") return row.impact;
  let parsed = row?.fields_json ?? row?.fieldHashes ?? null;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (parsed && (parsed.impact === "breaking" || parsed.impact === "non-breaking")) return parsed.impact;
  if (row?.change_type === "removed" || row?.changeType === "removed") return "breaking";
  return "non-breaking";
}

// What to write after a successful tool-list read. A first list is a baseline
// (no change events). A later list emits added, removed and changed. An
// unchanged hash does not insert another snapshot row.
function storedToolList(toolsJson) {
  if (typeof toolsJson !== "string" || !toolsJson) return { tools: null, skipped: false };
  try {
    const parsed = JSON.parse(toolsJson);
    if (Array.isArray(parsed)) return { tools: parsed, skipped: false };
    if (parsed && parsed.skipped === true) return { tools: null, skipped: true };
  } catch {
    // Not a list. Treat it as no baseline rather than a diff against garbage.
  }
  return { tools: null, skipped: false };
}

function storedMetadataMissing(toolsJson) {
  const previous = storedToolList(toolsJson);
  if (!previous.tools) return false;
  return previous.tools.some((tool) => !Array.isArray(tool?.required) || tool.safety === undefined);
}

export function planToolWrite(remote, snapshot, checkedAt) {
  if (!snapshot?.listHash || !Array.isArray(snapshot.tools)) return null;
  const tools = snapshot.tools
    .filter((tool) => tool && typeof tool.name === "string" && typeof tool.hash === "string")
    .map((tool) => ({
      name: tool.name,
      hash: tool.hash,
      fields: sanitizeFields(tool.fields),
      safety: tool.safety == null ? null : safetyFlags(tool.safety),
      required: Array.isArray(tool.required) ? requiredParamNames({ required: tool.required }) : [],
    }));
  // Same hash: backfill comparison metadata on a legacy snapshot, otherwise leave
  // the stored list as it is.
  if (remote.list_hash === snapshot.listHash) {
    if (!storedMetadataMissing(remote.tools_json)) return null;
    return {
      state: {
        id: remote.id,
        spec_version: snapshot.specVersion,
        tool_count: snapshot.toolCount,
        list_hash: snapshot.listHash,
        tools_json: JSON.stringify(tools),
        tools_checked_at: checkedAt,
      },
      snapshot: null,
      changes: [],
    };
  }
  const state = {
    id: remote.id,
    spec_version: snapshot.specVersion,
    tool_count: snapshot.toolCount,
    list_hash: snapshot.listHash,
    tools_json: JSON.stringify(tools),
    tools_checked_at: checkedAt,
  };
  const row = {
    remote_id: remote.id,
    server_name: remote.server_name,
    checked_at: checkedAt,
    spec_version: snapshot.specVersion,
    tool_count: snapshot.toolCount,
    list_hash: snapshot.listHash,
    tools_json: state.tools_json,
  };
  const previous = storedToolList(remote.tools_json);
  const base = {
    remote_id: remote.id,
    server_name: remote.server_name,
    seen_at: checkedAt,
    spec_version: snapshot.specVersion,
    list_hash: snapshot.listHash,
    previous_list_hash: remote.list_hash ?? null,
    tool_count: snapshot.toolCount,
  };
  // A skipped marker has a hash but no tool rows, so it cannot be diffed.
  // One changed event, with no field list, records that the list moved on.
  const changes = previous.skipped
    ? [
        {
          ...base,
          change_type: "changed",
          tool_name: "",
          tool_hash: null,
          previous_hash: null,
          fields_json: "{}",
        },
      ]
    : previous.tools === null
      ? []
      : diffToolLists(previous.tools, tools).map((event) => ({
          ...base,
          change_type: event.changeType,
          tool_name: event.toolName,
          tool_hash: event.toolHash,
          previous_hash: event.previousHash,
          fields_json: JSON.stringify({
            ...(event.fieldHashes ?? {}),
            impact: event.impact ?? "non-breaking",
            impactReason: event.impactReason ?? event.changeType,
            changeTypes: event.safetyChanges || event.addedCount ? [
              ...(event.safetyChanges ? ["safety_label_changed"] : []),
              ...(event.addedCount ? ["breaking_input_change"] : []),
            ] : undefined,
            safetyChanges: event.safetyChanges,
            addedRequired: event.addedRequired,
            addedCount: event.addedCount,
          }),
        }));
  return { state, snapshot: row, changes };
}

export function assertAllowedMethod(method) {
  if (!ALLOWED_METHODS.includes(method)) {
    throw new Error(`refusing MCP method ${method}`);
  }
}

function metaFor(version) {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

export function buildRpc(method, { id = 1, protocolVersion, params = {}, legacy = false } = {}) {
  assertAllowedMethod(method);
  const body = { jsonrpc: "2.0", method };
  if (method !== "notifications/initialized") body.id = id;
  if (legacy && method === "initialize") {
    body.params = {
      protocolVersion: SPEC_2025_06_18,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    };
  } else if (method === "notifications/initialized") {
    body.params = {};
  } else {
    body.params = { ...params, _meta: metaFor(protocolVersion) };
  }
  return body;
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function anySignal(signals) {
  const live = signals.filter(Boolean);
  if (live.length === 1) return live[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(live);
  const controller = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function authHintFor(status, headers) {
  if (status >= 300 && status < 400) return "redirect";
  if (status >= 200 && status < 300) return "open";
  if (status === 401 || status === 403) {
    const www = headers.get("www-authenticate") || "";
    return /\bbearer\b|resource_metadata/i.test(www) ? "oauth" : "auth_required";
  }
  return "http_error";
}

function locationHost(headers, base) {
  const location = headers.get("location");
  if (!location) return null;
  try {
    return new URL(location, base).host.slice(0, 255) || null;
  } catch {
    return null;
  }
}

function decodeChunks(chunks, cap = Infinity) {
  const total = Math.min(
    cap,
    chunks.reduce((n, chunk) => n + chunk.byteLength, 0),
  );
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, buf.byteLength - offset);
    if (take <= 0) break;
    buf.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return new TextDecoder().decode(buf);
}

function pushPrefix(prefixChunks, prefixSize, value) {
  if (prefixSize >= ERROR_BODY_CAP) return prefixSize;
  const remain = ERROR_BODY_CAP - prefixSize;
  const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
  prefixChunks.push(slice);
  return prefixSize + slice.byteLength;
}

async function readLimited(res, budget) {
  const reader = res.body?.getReader?.();
  if (!reader) return { text: "", truncated: false, errorPrefix: "" };
  const chunks = [];
  const prefixChunks = [];
  let size = 0;
  let prefixSize = 0;
  try {
    while (true) {
      const { done, value } = await withDeadline(reader.read(), budget);
      if (done) break;
      prefixSize = pushPrefix(prefixChunks, prefixSize, value);
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await cancelBody({ body: { cancel: () => reader.cancel() } }, budget);
        return { text: "", truncated: true, errorPrefix: decodeChunks(prefixChunks, ERROR_BODY_CAP) };
      }
      chunks.push(value);
    }
  } catch {
    await cancelBody({ body: { cancel: () => reader.cancel() } }, budget);
    return { text: "", truncated: true, errorPrefix: decodeChunks(prefixChunks, ERROR_BODY_CAP) };
  }
  const text = decodeChunks(chunks);
  return { text, truncated: false, errorPrefix: text.slice(0, ERROR_BODY_CAP) };
}

function bodyBudget(ctx, startedMs = Date.now()) {
  const timeoutMs = Number(ctx?.timeoutMs) > 0 ? Number(ctx.timeoutMs) : 4000;
  return {
    deadlineMs: startedMs + timeoutMs,
    signal: ctx?.signal,
  };
}

async function withDeadline(promise, budget) {
  const settled = Promise.resolve(promise);
  settled.catch(() => {});
  const remaining = budget?.deadlineMs == null ? null : Math.max(0, budget.deadlineMs - Date.now());
  if (remaining === 0 || budget?.signal?.aborted) {
    const err = new Error("timeout");
    err.timedOut = true;
    throw err;
  }
  if (remaining == null) return settled;
  let timer;
  try {
    return await Promise.race([
      settled,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error("timeout");
          err.timedOut = true;
          reject(err);
        }, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function cancelBody(res, budget) {
  try {
    const cancel = res.body?.cancel?.();
    if (!cancel) return;
    const pending = Promise.resolve(cancel);
    pending.catch(() => {});
    await withDeadline(pending, budget);
  } catch {
    // Already closed or the remaining timeout budget expired.
  }
}

async function readErrorBody(res, budget) {
  const reader = res.body?.getReader?.();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await withDeadline(reader.read(), budget);
      if (done) break;
      const next = size + value.byteLength;
      if (next > ERROR_BODY_CAP) {
        const remain = ERROR_BODY_CAP - size;
        if (remain > 0) chunks.push(value.subarray(0, remain));
        size = ERROR_BODY_CAP;
        await cancelBody({ body: { cancel: () => reader.cancel() } }, budget);
        break;
      }
      chunks.push(value);
      size = next;
    }
  } catch {
    await cancelBody({ body: { cancel: () => reader.cancel() } }, budget);
  }
  return decodeChunks(chunks, ERROR_BODY_CAP);
}

function scanBody(read) {
  const text = read?.text || read?.errorPrefix || "";
  return text.slice(0, ERROR_BODY_CAP);
}

function ensureTrust(ctx) {
  if (!ctx.trust) ctx.trust = {};
  if (!Array.isArray(ctx.trust.flags)) ctx.trust.flags = [];
  return ctx.trust;
}

function scanHttpResponse(ctx, url, status, headers, extra = {}) {
  const trust = ensureTrust(ctx);
  if (headers && typeof headers.get === "function" && String(headers.get("www-authenticate") ?? "").trim()) {
    trust.sawWwwAuthenticate = true;
  }
  const snap = headerSnapshot(headers);
  trust.flags.push(
    ...scanTrustSignals({
      url,
      httpStatus: status,
      headers: snap,
      location: snap.location,
      errorBody: extra.errorBody ?? "",
      jsonRpcError: !!extra.jsonRpcError,
    }),
  );
}

function attachTrustFlags(outcome, url, ctx) {
  const trust = ctx?.trust ?? {};
  outcome.trustFlags = compactFlags([
    ...scanTrustSignals({ url }),
    ...(trust.flags ?? []),
    ...scanTrustSignals({
      oauth: trust.oauth ?? null,
      authRequired: outcome.authHint === "oauth" || outcome.authHint === "auth_required" || !!trust.sawWwwAuthenticate,
      tools: trust.tools ?? null,
      unauthToolsList: !!trust.unauthToolsList,
    }),
  ]);
  outcome.trustMeta = {
    oauthChecked: trust.oauthChecked === true,
    oauthPkceChecked: trust.oauthPkceChecked === true,
    toolsChecked: !!trust.unauthToolsList,
  };
  try {
    const httpStatus = ctx?.listStatus ?? ctx?.handshakeStatus;
    const snapshot = outcome.toolSnapshot;
    const kind = snapshot ? "listed" : httpStatus === 401 ? "signin" : httpStatus === 403 ? "forbidden" : "unknown";
    outcome.nologin = ctx?.watchTools === false || ctx?.invalidNologinEvidence ? null : classifyNologin({
      kind, httpStatus, stage: ctx?.listStatus ? "tools_list" : "handshake",
      tools: trust.tools, listHash: snapshot?.listHash, toolCount: snapshot?.toolCount,
    });
  } catch {
    outcome.nologin = null;
  }
  if (ctx) ctx.trust = null;
  return outcome;
}

export function parseRpc(text, contentType = "") {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  const asSse = contentType.includes("text/event-stream") || trimmed.startsWith("data:") || trimmed.startsWith("event:");
  if (asSse) {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        return JSON.parse(data);
      } catch {
        // Try the next data line.
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isModernError(rpc) {
  const code = rpc?.error?.code;
  return rpc?.jsonrpc === "2.0" && Number.isInteger(code) && MODERN_ERROR_CODES.has(code);
}

function httpOutcome(res, url, started, now, captureRetryAfter) {
  const authHint = authHintFor(res.status, res.headers);
  const out = {
    reachable: true,
    httpStatus: res.status,
    latencyMs: Math.max(0, Math.round(now() - started)),
    authHint,
    redirectHost: authHint === "redirect" ? locationHost(res.headers, url) : null,
    specVersion: null,
    toolSnapshot: null,
    wwwAuthenticate: res.headers.get("www-authenticate") || "",
  };
  if (captureRetryAfter) {
    out.retryAfterSeconds = res.status === 429 || res.status === 503 ? parseRetryAfterSeconds(res.headers.get("retry-after"), now()) : null;
  }
  return out;
}

export function transportHint(err, signal) {
  const timedOut = signal?.aborted || err?.name === "TimeoutError" || err?.timedOut;
  if (timedOut) return "timeout";
  const text = `${err?.message ?? ""} ${err?.cause?.message ?? ""} ${err?.cause?.code ?? ""} ${err?.code ?? ""}`.toLowerCase();
  if (/expired/.test(text) && /cert|ssl|tls/.test(text)) return "ssl_expired";
  if (/cert|ssl|tls|unable to verify/.test(text)) return "ssl_error";
  if (/enotfound|eai_again|dns|getaddrinfo|nxdomain|name not resolved|err_name_not_resolved/.test(text)) return "dns_error";
  return "unreachable";
}

function failureOutcome(err, signal, started, now) {
  return {
    reachable: false,
    httpStatus: null,
    latencyMs: Math.max(0, Math.round(now() - started)),
    authHint: transportHint(err, signal),
    redirectHost: null,
    specVersion: null,
    toolSnapshot: null,
    retryAfterSeconds: null,
  };
}

async function postJson(url, body, headers, { userAgent, signal, timeoutMs }) {
  const { signal: timeout, clear } = timeoutSignal(timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": userAgent,
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: anySignal([timeout, signal]),
    });
    clear();
    return res;
  } catch (err) {
    clear();
    err.timedOut = timeout.aborted || err?.name === "TimeoutError";
    throw err;
  }
}

function snapshotFromPages(pages, specVersion) {
  const tools = [];
  for (const page of pages) tools.push(...page);
  const hashed = hashToolList(tools);
  if (!hashed || hashed.incomplete || !hashed.listHash) return { snapshot: null, tools };
  return {
    snapshot: {
      specVersion,
      toolCount: hashed.toolCount,
      listHash: hashed.listHash,
      tools: hashed.tools,
    },
    tools,
  };
}

async function readToolPages(url, { specVersion, session, userAgent, signal, timeoutMs, calls, trust, ctx }) {
  const pages = [];
  let toolTotal = 0;
  let cursor;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    if (calls.count >= MAX_HTTP_PER_REMOTE) return null;
    const params = {};
    if (cursor) params.cursor = cursor;
    const rpc = buildRpc("tools/list", { id: `tools-${page + 1}`, protocolVersion: specVersion, params, legacy: specVersion !== SPEC_2026_07_28 });
    if (specVersion !== SPEC_2026_07_28) {
      // Legacy tools/list has no _meta requirement. Drop it so an old server
      // sees the same shape it did before 2026-07-28.
      delete rpc.params._meta;
      if (Object.keys(rpc.params).length === 0) rpc.params = {};
    }
    const headers = { "MCP-Protocol-Version": specVersion, "Mcp-Method": "tools/list" };
    if (session) headers["Mcp-Session-Id"] = session;
    calls.count++;
    let res;
    const reqStarted = Date.now();
    try {
      res = await postJson(url, rpc, headers, { userAgent, signal, timeoutMs });
    } catch {
      return null;
    }
    // A later challenge means an incomplete list, not sign-in at entry.
    if (ctx && page === 0) ctx.listStatus = res.status;
    if (res.status === 429 && ctx?.captureRetryAfter) {
      ctx.toolListRateLimit = {
        retryAfterSeconds: parseRetryAfterSeconds(res.headers.get("retry-after"), ctx.now()),
      };
    }
    const budget = bodyBudget(ctx ?? { timeoutMs, signal }, reqStarted);
    if (res.status < 200 || res.status >= 300) {
      const errorBody = res.status >= 400 ? await readErrorBody(res, budget) : (await cancelBody(res, budget), "");
      if (ctx) scanHttpResponse(ctx, url, res.status, res.headers, { errorBody });
      return null;
    }
    const read = await readLimited(res, budget);
    if (read.truncated) {
      if (ctx) scanHttpResponse(ctx, url, res.status, res.headers, { errorBody: scanBody(read) });
      return null;
    }
    const parsed = parseRpc(read.text, res.headers.get("content-type") || "");
    const tools = parsed?.result?.tools;
    if (!Array.isArray(tools) || parsed.error) {
      if (ctx) {
        scanHttpResponse(ctx, url, res.status, res.headers, {
          errorBody: parsed?.error ? scanBody(read) : "",
          jsonRpcError: !!parsed?.error,
        });
      }
      return null;
    }
    if (ctx) scanHttpResponse(ctx, url, res.status, res.headers);
    toolTotal += tools.length;
    if (toolTotal > MAX_TOOLS) {
      // Too many tools to watch. Stop before hashing or reading another page,
      // and leave a bounded sample for the trust-signal scan.
      if (trust) trust.tools = [...pages.flat(), ...tools.slice(0, MAX_TOOLS)].slice(0, MAX_TOOLS);
      return null;
    }
    pages.push(tools);
    const next = parsed.result.nextCursor;
    // parseRpc returns the first parseable SSE message. A later match
    // cannot validate the tools from that first message.
    if (ctx && (("jsonrpc" in parsed && parsed.jsonrpc !== "2.0") ||
        ("id" in parsed && parsed.id !== rpc.id) ||
        (next != null && typeof next !== "string") ||
        tools.some(tool => !cleanName(tool?.name)))) {
      ctx.invalidNologinEvidence = true;
    }
    if (typeof next !== "string" || !next) {
      const packed = snapshotFromPages(pages, specVersion);
      if (ctx && packed.snapshot && packed.snapshot.toolCount !== pages.reduce((n, page) => n + page.length, 0)) {
        ctx.invalidNologinEvidence = true;
      }
      if (trust) {
        trust.tools = packed.tools;
        trust.unauthToolsList = !!packed.snapshot;
      }
      return packed.snapshot;
    }
    if (next.length > MAX_CURSOR_CHARS) return null;
    cursor = next;
  }
  // Another page remains. A partial list would look like deletions.
  return null;
}

async function legacyFlow(url, ctx, started) {
  const { userAgent, signal, timeoutMs, now, captureRetryAfter, calls } = ctx;
  if (calls.count >= MAX_HTTP_PER_REMOTE) return failureOutcome(new Error("budget"), signal, started, now);
  const rpc = buildRpc("initialize", { id: 1, legacy: true });
  calls.count++;
  let res;
  const reqStarted = Date.now();
  try {
    res = await postJson(
      url,
      rpc,
      { "MCP-Protocol-Version": SPEC_2025_06_18 },
      { userAgent, signal, timeoutMs },
    );
  } catch (err) {
    return failureOutcome(err, signal, started, now);
  }
  const outcome = httpOutcome(res, url, started, now, captureRetryAfter);
  const budget = bodyBudget(ctx, reqStarted);
  if (res.status < 200 || res.status >= 300) {
    const errorBody = res.status >= 400 ? await readErrorBody(res, budget) : (await cancelBody(res, budget), "");
    scanHttpResponse(ctx, url, res.status, res.headers, { errorBody });
    return outcome;
  }
  const read = await readLimited(res, budget);
  const parsed = parseRpc(read.text, res.headers.get("content-type") || "");
  if (read.truncated) {
    scanHttpResponse(ctx, url, res.status, res.headers, { errorBody: scanBody(read) });
    return outcome;
  }
  if (!parsed?.result) {
    outcome.authHint = "mcp_error";
    scanHttpResponse(ctx, url, res.status, res.headers, {
      errorBody: parsed?.error ? scanBody(read) : "",
      jsonRpcError: !!parsed?.error,
    });
    return outcome;
  }
  scanHttpResponse(ctx, url, res.status, res.headers);
  const session = res.headers.get("mcp-session-id");
  // The version the server actually returned, not the one we asked for.
  const negotiated = recordedProtocolVersion(parsed.result.protocolVersion);
  outcome.specVersion = negotiated;
  if (ctx.watchTools !== false) {
    if (calls.count < MAX_HTTP_PER_REMOTE) {
      calls.count++;
      try {
        const note = await postJson(
          url,
          buildRpc("notifications/initialized", { legacy: true }),
          {
            "MCP-Protocol-Version": negotiated,
            ...(session ? { "Mcp-Session-Id": session } : {}),
          },
          { userAgent, signal, timeoutMs },
        );
        await cancelBody(note, bodyBudget(ctx));
      } catch {
        // The notification is optional for the watch. tools/list still runs.
      }
    }
    outcome.toolSnapshot = await readToolPages(url, {
      specVersion: negotiated,
      session,
      userAgent,
      signal,
      timeoutMs,
      calls,
      trust: ctx.trust,
      ctx,
    });
  }
  if (outcome.toolSnapshot) outcome.specVersion = negotiated;
  if (session) await closeSession(url, session, negotiated, ctx);
  return outcome;
}

async function closeSession(url, session, protocolVersion, ctx) {
  const { userAgent, signal, timeoutMs } = ctx;
  const { signal: timeout, clear } = timeoutSignal(timeoutMs);
  try {
    const res = await fetch(url, {
      method: "DELETE",
      headers: {
        "MCP-Protocol-Version": protocolVersion,
        "Mcp-Session-Id": session,
        "User-Agent": userAgent,
      },
      redirect: "manual",
      signal: anySignal([timeout, signal]),
    });
    clear();
    await cancelBody(res, bodyBudget(ctx));
  } catch {
    clear();
  }
}

async function modernFlow(url, ctx, started) {
  const { userAgent, signal, timeoutMs, now, captureRetryAfter, calls } = ctx;
  const rpc = buildRpc("server/discover", { id: "discover-1", protocolVersion: SPEC_2026_07_28 });
  calls.count++;
  let res;
  const reqStarted = Date.now();
  try {
    res = await postJson(
      url,
      rpc,
      { "MCP-Protocol-Version": SPEC_2026_07_28, "Mcp-Method": "server/discover" },
      { userAgent, signal, timeoutMs },
    );
  } catch (err) {
    return failureOutcome(err, signal, started, now);
  }
  const status = res.status;
  const budget = bodyBudget(ctx, reqStarted);
  // 401/403/429/3xx/5xx: the reachability answer is this response. No fallback
  // and no tool list (a sign-in wall has no anonymous tool list).
  if (status === 401 || status === 403 || status === 429 || (status >= 300 && status < 400) || status >= 500) {
    const outcome = httpOutcome(res, url, started, now, captureRetryAfter);
    const errorBody = status >= 400 ? await readErrorBody(res, budget) : (await cancelBody(res, budget), "");
    scanHttpResponse(ctx, url, status, res.headers, { errorBody });
    return outcome;
  }
  const read = await readLimited(res, budget);
  if (read.truncated && status >= 200 && status < 300) {
    // A huge body is discarded. The server answered, and a partial parse must
    // not become a tool-list change or a second protocol attempt.
    scanHttpResponse(ctx, url, status, res.headers);
    return httpOutcome(res, url, started, now, captureRetryAfter);
  }
  const parsed = read.truncated ? null : parseRpc(read.text, res.headers.get("content-type") || "");
  const fallbackStatus = status === 400 || status === 404 || status === 405;
  const legacy200 = status >= 200 && status < 300 && parsed?.error?.code === -32601;
  if ((fallbackStatus && !isModernError(parsed)) || legacy200 || (status >= 200 && status < 300 && !parsed?.result)) {
    scanHttpResponse(ctx, url, status, res.headers, {
      errorBody: status >= 400 || parsed?.error ? scanBody(read) : "",
      jsonRpcError: !!parsed?.error,
    });
    return legacyFlow(url, ctx, started);
  }
  const outcome = httpOutcome(res, url, started, now, captureRetryAfter);
  if (status >= 200 && status < 300 && parsed && !parsed.result && !parsed.error && !isModernError(parsed)) {
    outcome.authHint = "mcp_error";
    scanHttpResponse(ctx, url, status, res.headers);
    return outcome;
  }
  if (!(status >= 200 && status < 300) || !parsed?.result || parsed.error) {
    scanHttpResponse(ctx, url, status, res.headers, {
      errorBody: parsed?.error || status >= 400 ? scanBody(read) : "",
      jsonRpcError: !!parsed?.error,
    });
    return outcome;
  }
  scanHttpResponse(ctx, url, status, res.headers);
  outcome.specVersion = SPEC_2026_07_28;
  if (ctx.watchTools === false) return outcome;
  outcome.toolSnapshot = await readToolPages(url, {
    specVersion: SPEC_2026_07_28,
    session: null,
    userAgent,
    signal,
    timeoutMs,
    calls,
    trust: ctx.trust,
    ctx,
  });
  if (outcome.toolSnapshot) outcome.specVersion = outcome.toolSnapshot.specVersion;
  return outcome;
}

async function watchOne(url, transport, options) {
  const now = options.now ?? (() => Date.now());
  const started = now();
  const calls = { count: 0 };
  const ctx = { ...options, now, calls, trust: {} };
  if (transport === "sse") {
    const { signal: timeout, clear } = timeoutSignal(options.timeoutMs);
    try {
      const reqStarted = Date.now();
      const res = await fetch(url, {
        method: "GET",
        headers: { Accept: "text/event-stream", "User-Agent": options.userAgent },
        redirect: "manual",
        signal: anySignal([timeout, options.signal]),
      });
      calls.count++;
      // SSE is reachability only. Private sign-in status stays unknown even on 401.
      // Do not POST server/discover or tools/list.
      const outcome = httpOutcome(res, url, started, now, options.captureRetryAfter);
      const budget = bodyBudget(ctx, reqStarted);
      const errorBody = res.status >= 400 ? await readErrorBody(res, budget) : (await cancelBody(res, budget), "");
      clear();
      scanHttpResponse(ctx, url, res.status, res.headers, { errorBody });
      return attachTrustFlags(outcome, url, ctx);
    } catch (err) {
      clear();
      return attachTrustFlags(failureOutcome(err, timeout, started, now), url, ctx);
    }
  }
  const outcome = await modernFlow(url, ctx, started);
  if (ctx.toolListRateLimit) outcome.toolListRateLimit = ctx.toolListRateLimit;
  if (outcome.httpStatus === 401 || outcome.httpStatus === 403) {
    ctx.handshakeStatus = outcome.httpStatus;
    const oauth = await checkOAuthDiscovery(url, {
      wwwAuthenticate: outcome.wwwAuthenticate,
      userAgent: options.userAgent,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      optouts: options.optouts,
    });
    // A reachable 401/403 stays an auth challenge even if the secondary
    // OAuth metadata fetch times out. Only a broken document changes the hint.
    if (oauth.broken) outcome.authHint = "oauth_broken";
    ctx.trust.oauthChecked = !oauth.timedOut && !oauth.skipped;
    ctx.trust.oauthPkceChecked = Boolean(oauth.valid && oauth.authServer);
    ctx.trust.oauth = {
      broken: !!oauth.broken,
      valid: !!oauth.valid,
      authServer: oauth.authServer ?? null,
    };
  }
  delete outcome.wwwAuthenticate;
  return attachTrustFlags(outcome, url, ctx);
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

// Same shape as probeRemotes(), plus specVersion and toolSnapshot. One result
// per input remote, in order. watchTools: false skips the tool list (canaries).
export async function watchRemotes(remotes, options = {}) {
  const {
    userAgent = "mcp-registry-health-check",
    signal,
    timeoutMs = 4000,
    maxRemotes = 5,
    concurrency = 6,
    now = () => Date.now(),
    captureRetryAfter = false,
    optouts = [],
  } = options;
  const list = [];
  const seen = new Set();
  for (const remote of Array.isArray(remotes) ? remotes : []) {
    if (!remote || typeof remote !== "object") continue;
    const url = typeof remote.url === "string" ? remote.url.trim() : "";
    const transport = String(remote.type || "").trim().toLowerCase() === "sse" ? "sse" : "streamable-http";
    const key = `${transport} ${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ url, transport, watchTools: remote.watchTools !== false });
  }
  const chosen = list.slice(0, maxRemotes);
  const results = await mapWithConcurrency(chosen, concurrency, async ({ url, transport, watchTools }) => {
    const shown = url.length > 500 ? `${url.slice(0, 499)}…` : url;
    const blocked = blockedReason(url);
    if (blocked) {
      return {
        url: shown,
        transport,
        reachable: false,
        httpStatus: null,
        latencyMs: null,
        authHint: "blocked",
        blockedReason: blocked,
        redirectHost: null,
        checkedAt: new Date(now()).toISOString(),
        cached: false,
        specVersion: null,
        toolSnapshot: null,
        nologin: null,
        trustFlags: scanTrustSignals({ url }),
      };
    }
    const probe = await watchOne(url, transport, { userAgent, signal, timeoutMs, now, captureRetryAfter, watchTools, optouts });
    if (!watchTools) probe.toolSnapshot = null;
    return { url: shown, transport, ...probe, checkedAt: new Date(now()).toISOString(), cached: false };
  });
  return { results, skipped: list.length - chosen.length };
}
