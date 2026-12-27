// Read-only client for the public status summary at
// https://mcp.nodewright.com/status/api/summary.json. Used to attach live
// health to search_servers and get_server. Failures never throw: callers get
// a null index and keep the registry result.
//
// options.statusFetch, when given (the hosted Worker passes a STATUS_WORKER
// Service Binding fetcher), is used instead of global fetch. CLI, stdio,
// tests, and a preview without the binding keep global fetch. Origin, path,
// timeout, size, non-2xx, and abort protections stay the same either way.
//
// Pagination: pageSize 500, follow nextPage, at most MAX_PAGES so a runaway
// total cannot exhaust Worker subrequests. Timeout stays active through the
// body read. Concurrent misses share one in-flight fetch. A caller abort
// does not cancel that shared fetch and does not poison the failure cache.

const STATUS_ORIGIN = "https://mcp.nodewright.com";
const STATUS_SUMMARY_PATH = "/status/api/summary.json";
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
const TIMEOUT_MS = 1800;
const CACHE_TTL_MS = 90_000;
const FAILURE_TTL_MS = 30_000;
const MAX_BODY_BYTES = 1_048_576;
const KNOWN_STATES = new Set(["up", "degraded", "down", "unknown", "blocked"]);

let cache = { expires: 0, index: null, failed: false };
let inflight = null;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function summaryUrl(page) {
  const url = new URL(STATUS_SUMMARY_PATH, STATUS_ORIGIN);
  url.searchParams.set("page", String(page));
  url.searchParams.set("pageSize", String(PAGE_SIZE));
  return url;
}

function assertStatusUrl(url) {
  if (url.origin !== STATUS_ORIGIN || url.protocol !== "https:" || url.username || url.password) {
    throw new Error("status URL left the allowed origin");
  }
  if (url.pathname !== STATUS_SUMMARY_PATH) {
    throw new Error("status URL path is not the summary API");
  }
}

function cancelBody(res) {
  try {
    Promise.resolve(res.body?.cancel?.()).catch(() => {});
  } catch {
    // Synchronous cancel failures must not stall the timeout path.
  }
}

async function readBodyLimited(res, signal) {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    cancelBody(res);
    throw new Error("status body too large");
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await abortable(res.text(), signal);
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new Error("status body too large");
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const parts = [];
  let size = 0;
  try {
    while (true) {
      if (signal?.aborted) throw abortError(signal);
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new Error("status body too large");
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    try {
      Promise.resolve(reader.cancel()).catch(() => {});
    } catch {
      // Already closed or cancelled. Fire-and-forget so a hanging cancel
      // cannot stall past timeoutMs.
    }
  }
  parts.push(decoder.decode());
  return parts.join("");
}

function abortError(signal) {
  const err = new Error("aborted");
  err.name = "AbortError";
  err.cause = signal?.reason;
  return err;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function finiteNumber(value, { min, max } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (min !== undefined && value < min) return null;
  if (max !== undefined && value > max) return null;
  return value;
}

function isoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? value : null;
}

function healthFromRow(row) {
  if (!isRecord(row) || typeof row.name !== "string" || !row.name.trim()) return null;
  const rawState = typeof row.state === "string" ? row.state.trim().toLowerCase() : "";
  if (!rawState) return null;
  const status = KNOWN_STATES.has(rawState) ? rawState : "unknown";
  return {
    name: row.name,
    health: {
      status,
      uptime_7d: finiteNumber(row.uptime_7d, { min: 0, max: 100 }),
      uptime_30d: finiteNumber(row.uptime_30d, { min: 0, max: 100 }),
      latency_ms: finiteNumber(row.latency_ms, { min: 0 }),
      last_checked: isoOrNull(row.lastCheckedAt ?? row.last_checked),
      failure_reason: typeof row.failure_reason === "string" && row.failure_reason.trim()
        ? row.failure_reason.trim().slice(0, 200)
        : null,
      breaking_change: typeof row.breaking_change === "boolean" ? row.breaking_change : null,
    },
  };
}

export function parseSummaryPage(body) {
  if (!isRecord(body) || !Array.isArray(body.servers)) return null;
  const entries = [];
  for (const row of body.servers) {
    const parsed = healthFromRow(row);
    if (parsed) entries.push(parsed);
  }
  return { entries, nextPage: body.nextPage ?? null, total: Number.isInteger(body.total) ? body.total : null };
}

async function fetchPage(page, { timeoutMs, userAgent, statusFetch }) {
  const url = summaryUrl(page);
  assertStatusUrl(url);
  const { signal: timeout, clear } = timeoutSignal(timeoutMs);
  const doFetch = typeof statusFetch === "function" ? statusFetch : fetch;
  try {
    const res = await doFetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      redirect: "manual",
      signal: timeout,
    });
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res);
      throw new Error("status redirect refused");
    }
    if (!res.ok) {
      cancelBody(res);
      throw new Error(`status HTTP ${res.status}`);
    }
    const text = await readBodyLimited(res, timeout);
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new Error("status JSON malformed");
    }
    const parsed = parseSummaryPage(body);
    if (!parsed) throw new Error("status payload missing servers");
    return parsed;
  } finally {
    clear();
  }
}

async function fetchIndex(options) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const userAgent = typeof options.userAgent === "string" && options.userAgent
    ? options.userAgent
    : "mcp-registry-status-index";
  const deadline = Date.now() + timeoutMs;
  const byName = new Map();
  const visited = new Set();
  let page = 1;
  for (let i = 0; i < MAX_PAGES; i++) {
    if (visited.has(page)) throw new Error("status nextPage repeated");
    visited.add(page);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("status timeout");
    const parsed = await fetchPage(page, {
      timeoutMs: remaining,
      userAgent,
      statusFetch: options.statusFetch,
    });
    for (const entry of parsed.entries) {
      if (!byName.has(entry.name)) byName.set(entry.name, entry.health);
    }
    if (parsed.nextPage == null) return byName;
    if (!Number.isInteger(parsed.nextPage) || parsed.nextPage <= page || visited.has(parsed.nextPage)) {
      throw new Error("status nextPage did not advance");
    }
    page = parsed.nextPage;
  }
  throw new Error("status index exceeded page cap");
}

function waitForShared(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

export function resetStatusIndexCache() {
  cache = { expires: 0, index: null, failed: false };
  inflight = null;
}

export function statusIndexCacheTtlMs() {
  return CACHE_TTL_MS;
}

async function refreshIndex(options) {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : CACHE_TTL_MS;
  try {
    const index = await fetchIndex(options);
    if (options.cache !== false) {
      cache = { expires: now() + ttlMs, index, failed: false };
    }
    return index;
  } catch {
    if (options.cache !== false) {
      cache = { expires: now() + FAILURE_TTL_MS, index: null, failed: true };
    }
    return null;
  }
}

// Returns a Map of name -> health, or null when the index is unavailable.
export async function loadStatusIndex(options = {}) {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  if (options.signal?.aborted) return null;
  if (options.cache !== false && cache.expires > now()) {
    return cache.failed ? null : cache.index;
  }
  if (options.cache !== false && inflight) {
    return waitForShared(inflight, options.signal);
  }
  const pending = refreshIndex(options).finally(() => {
    if (inflight === pending) inflight = null;
  });
  if (options.cache !== false) inflight = pending;
  return waitForShared(pending, options.signal);
}

export function healthFor(index, name) {
  if (!index || typeof name !== "string") return null;
  return index.get(name) ?? null;
}

export function healthLine(name, health) {
  if (!health) return `${name}: live status unavailable`;
  const bits = [health.status];
  if (health.failure_reason) bits.push(health.failure_reason);
  if (health.uptime_7d != null) bits.push(`uptime 7d ${health.uptime_7d}%`);
  if (health.latency_ms != null) bits.push(`${health.latency_ms}ms`);
  if (health.breaking_change === true) bits.push("breaking change");
  return `${name}: ${bits.join(", ")}`;
}

export function healthSummary(servers, index) {
  if (!index) return "Live status unavailable.";
  const list = Array.isArray(servers) ? servers : [];
  if (list.length === 0) return "Live status: no servers in this result.";
  const withHealth = list.filter((server) => server?.health);
  if (withHealth.length === 0) return "Live health data unavailable for the servers shown.";
  const lines = [];
  let down = 0;
  let degraded = 0;
  for (const server of withHealth) {
    const health = server.health;
    if (health.status === "down") down += 1;
    if (health.status === "degraded") degraded += 1;
    if (health.status === "down" || health.status === "degraded" || health.breaking_change === true) {
      lines.push(healthLine(server.name ?? "unknown", health));
    }
  }
  const head = `Live status: ${down} down, ${degraded} degraded, ${withHealth.length} of ${list.length} shown with live health.`;
  return lines.length ? `${head} ${lines.join(" ")}` : head;
}

export {
  CACHE_TTL_MS,
  FAILURE_TTL_MS,
  MAX_PAGES,
  PAGE_SIZE,
  STATUS_ORIGIN,
  STATUS_SUMMARY_PATH,
  TIMEOUT_MS,
};
