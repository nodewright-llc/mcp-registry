// Privacy-safe aggregate query analytics for the hosted Worker only, written to
// Cloudflare Workers Analytics Engine (free) through the optional
// MCP_ANALYTICS binding in wrangler.toml. Without the binding, createAnalytics
// returns null and nothing is recorded. The stdio server, the npm package and
// the Node runner never create a recorder.
//
// What one data point holds (one per tools/call), and nothing else:
//   index1  tool name
//   blob1   tool name
//   blob2   always empty. Search query text, server names, and filter strings
//           are not stored. The column stays so older rows and blob3/blob4
//           keep their positions.
//   blob3   status class: ok, input_error, not_found, registry_http_error,
//           registry_timeout, registry_error, cancelled, internal_error, deadline
//   blob4   server package version
//   blob5   fixed reason code from REASON_CODES (appended; earlier slots unchanged)
//   double1 result count
//   double2 latency in milliseconds
//   double3 1 when the call returned zero results, else 0
//   double4 1 when the call failed, else 0
//   double5 search_servers only: how well the best of the top 3 results
//           matches the query, so a weekly report can tell "found" from
//           "results, but nothing about it". 1 official or exact name,
//           2 whole words in the name, 3 substring only, 4 no results.
//           0 for other tools, failed calls and rows written before this
//           field existed.
//
// Never recorded: search query text, server names, filter strings, IP
// addresses (CF-Connecting-IP or any other), request headers, user agent,
// auth tokens, cookies, session ids, request ids, or result contents. The
// event is built only from the tool name, the result count and the timing,
// never from the Request and never from the tool arguments.

import { matchTier } from "../lib/core.mjs";

const ANALYTICS_SCHEMA = Object.freeze({
  index1: "tool",
  blob1: "tool",
  blob2: "unused",
  blob3: "status",
  blob4: "server_version",
  blob5: "reason_code",
  double1: "result_count",
  double2: "latency_ms",
  double3: "zero_result",
  double4: "is_error",
  double5: "match_tier",
});

// double5 codes. Found = MATCH_EXACT or MATCH_WORDS.
const MATCH_NONE_RECORDED = 0;
const MATCH_EXACT = 1;
const MATCH_WORDS = 2;
const MATCH_SUBSTRING = 3;
const MATCH_NO_RESULTS = 4;
const MATCH_TOP_N = 3;

function resultCountOf(tool, payload) {
  if (!payload || typeof payload !== "object") return 0;
  if (tool === "get_server") return 1;
  if (tool === "check_server_health") return Array.isArray(payload.remotes) ? payload.remotes.length : 0;
  if (Number.isFinite(payload.count)) return payload.count;
  if (Array.isArray(payload.servers)) return payload.servers.length;
  return 0;
}

// Closed set: never write a value that is not listed here.
const REASON_CODES = Object.freeze([
  "ok", "zero_results",
  "missing_field", "invalid_type", "invalid_length", "invalid_value",
  "upstream_404_no_fallback_match", "ambiguous_name", "no_exact_match", "upstream_inconsistent_exact_match", "version_not_found",
  "fallback_failed",
  "registry_404", "registry_http_error", "registry_timeout", "registry_error",
  "cancelled", "internal_error", "deadline",
]);
const REASON_CODE_SET = new Set(REASON_CODES);

function reasonCodeOf(status, reasonCode, zeroResult) {
  if (status === "ok") return zeroResult ? "zero_results" : "ok";
  if (status === "input_error") {
    return ["missing_field", "invalid_type", "invalid_length", "invalid_value"].includes(reasonCode)
      ? reasonCode
      : "invalid_value";
  }
  if (status === "not_found") {
    return ["upstream_404_no_fallback_match", "ambiguous_name", "no_exact_match", "upstream_inconsistent_exact_match", "version_not_found", "fallback_failed"].includes(reasonCode)
      ? reasonCode
      : "registry_404";
  }
  return REASON_CODE_SET.has(status) && ["registry_http_error", "registry_timeout", "registry_error", "cancelled", "internal_error", "deadline"].includes(status)
    ? status
    : "internal_error";
}

// Best match among the top 3 search results, from the names and official flags
// the tool already returned. Uses the same name tiers as the search order
// (lib/core.mjs matchTier); no extra registry call.
function matchTierOf(tool, payload, ok) {
  if (tool !== "search_servers" || !ok) return MATCH_NONE_RECORDED;
  const servers = Array.isArray(payload?.servers) ? payload.servers.slice(0, MATCH_TOP_N) : [];
  if (servers.length === 0) return MATCH_NO_RESULTS;
  const key = typeof payload.officialFor === "string" ? payload.officialFor : null;
  let best = MATCH_SUBSTRING;
  for (const server of servers) {
    if (server?.official === true) return MATCH_EXACT;
    const tier = matchTier(server?.name, key);
    if (tier === 0) return MATCH_EXACT;
    if (tier === 1) best = MATCH_WORDS;
  }
  return best;
}

// The event recorded for one tool call. Only these keys ever reach the binding.
function toolEvent({ tool, payload, status, latencyMs, reasonCode }) {
  const ok = status === "ok";
  const count = ok ? resultCountOf(tool, payload) : 0;
  return {
    tool: typeof tool === "string" && /^[a-z_]{1,64}$/.test(tool) ? tool : "unknown",
    // Kept as an empty string so blob2 stays in place. Query text is not stored.
    query: "",
    status: typeof status === "string" ? status.slice(0, 32) : "unknown",
    resultCount: count,
    zeroResult: ok && count === 0,
    isError: !ok,
    latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : 0,
    matchTier: matchTierOf(tool, payload, ok),
    reasonCode: reasonCodeOf(status, reasonCode, ok && count === 0),
  };
}

function toDataPoint(event, version) {
  return {
    indexes: [event.tool],
    blobs: [
      event.tool, event.query, event.status, String(version ?? "").slice(0, 32),
      REASON_CODE_SET.has(event.reasonCode) ? event.reasonCode : reasonCodeOf(event.status, undefined, event.zeroResult),
    ],
    doubles: [event.resultCount, event.latencyMs, event.zeroResult ? 1 : 0, event.isError ? 1 : 0, event.matchTier],
  };
}

// dataset: env.MCP_ANALYTICS (an Analytics Engine dataset binding) or absent.
// waitUntil: ctx.waitUntil, so the write runs after the response is sent.
// Returns { record(info) } or null. record never throws and never awaits.
function createAnalytics(dataset, { waitUntil, version, onError } = {}) {
  if (!dataset || typeof dataset.writeDataPoint !== "function") return null;
  const write = (info) => {
    try {
      dataset.writeDataPoint(toDataPoint(toolEvent(info), version));
    } catch (err) {
      try {
        onError?.(err);
      } catch {
        // A failing logger must not change anything.
      }
    }
  };
  return {
    record(info) {
      try {
        if (typeof waitUntil === "function") {
          waitUntil(Promise.resolve().then(() => write(info)));
        } else {
          write(info);
        }
      } catch {
        // No live request context or a broken waitUntil: drop the event.
      }
    },
  };
}

export {
  ANALYTICS_SCHEMA,
  REASON_CODES,
  MATCH_EXACT,
  MATCH_NO_RESULTS,
  MATCH_NONE_RECORDED,
  MATCH_SUBSTRING,
  MATCH_WORDS,
  createAnalytics,
  matchTierOf,
  toDataPoint,
  toolEvent,
};
