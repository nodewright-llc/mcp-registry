// Read-only client for the public per-server status JSON at
// https://mcp.nodewright.com/status/api/<slug>.json. Used to attach live
// health to search_servers and get_server. Failures never throw: a server
// without health gets a reason instead, and the registry result is kept.
//
// Only the servers in the answer are looked up, so the cost does not grow with
// the number of servers the status service tracks. One slow or failed lookup
// never drops the health of the others.
//
// options.statusFetch, when given (the hosted Worker passes a STATUS_WORKER
// Service Binding fetcher), is used instead of global fetch. CLI, stdio,
// tests, and a preview without the binding keep global fetch. Origin, path,
// timeout, size, redirect, and abort protections stay the same either way.
//
// Bounds: MAX_LOOKUPS servers and MAX_REQUESTS requests per answer (a Worker
// request may only make a limited number of Service Binding calls),
// CONCURRENCY at a time, TIMEOUT_MS per lookup, and DEADLINE_MS for all of them.
// Requests are not shared between callers: on Workers, one request must not
// wait on I/O that another request started.

const STATUS_ORIGIN = "https://mcp.nodewright.com";
const STATUS_SERVER_PATH_RE = /^\/status\/api\/[a-z0-9][a-z0-9-]*\.json$/;
const MAX_SLUG_CHARS = 200;
const MAX_LOOKUPS = 24;
const MAX_REQUESTS = 28;
const CONCURRENCY = 6;
const TIMEOUT_MS = 1800;
const DEADLINE_MS = 2500;
const CACHE_TTL_MS = 90_000;
const FAILURE_TTL_MS = 30_000;
// How long good data may stand in when a refresh fails. last_checked shows its age.
const STALE_OK_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 2000;
const MAX_BODY_BYTES = 262_144;
const MAX_ENDPOINTS = 5;
const MAX_URL_CHARS = 500;
const KNOWN_STATES = new Set(["up", "degraded", "down", "unknown", "blocked"]);

// Why a server has no health. short is used in healthSummary.
const UNAVAILABLE = {
  not_tracked: {
    short: "not tracked",
    message: "The NodeWright status service does not track this server. This says nothing about whether it works. Use check_server_health to test it now.",
  },
  no_remote_endpoint: {
    short: "no remote endpoint",
    message: "This registry entry lists no remote endpoint, so there is nothing to monitor.",
  },
  opted_out: {
    short: "opted out of monitoring",
    message: "The owner asked not to be monitored.",
  },
  name_mismatch: {
    short: "status page not matched",
    message: "The status page address for this name belongs to a different server, so its health is not shown here.",
  },
  status_unavailable: {
    short: "status service unavailable",
    message: "The NodeWright status service did not return a usable answer. This says nothing about the server itself. Retry later or use check_server_health.",
  },
  timed_out: {
    short: "status lookup timed out",
    message: "The NodeWright status service did not answer in time. This says nothing about the server itself. Retry later or use check_server_health.",
  },
  lookup_limit: {
    short: "over the per-answer lookup limit",
    message: `At most ${MAX_LOOKUPS} new live status lookups run per answer. Use a smaller limit, or get_server for this one.`,
  },
  cancelled: {
    short: "lookup cancelled",
    message: "The request was cancelled before the live status lookup finished.",
  },
};

// name -> { expires, result, good: { result, at } | null }. result is
// { health } or { reason }. Oldest entries are dropped first.
const cache = new Map();

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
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

// Same rule as status/src/slug.mjs slugify, which is not in the npm package.
// test/live-health.test.mjs fails if the two drift apart.
export function statusSlugOf(name) {
  const text = String(name ?? "").trim().toLowerCase();
  const slash = text.indexOf("/");
  const clean = (part) => part.replace(/[^a-z0-9-]/g, "-");
  const raw = slash === -1 ? clean(text) : `${clean(text.slice(0, slash))}--${clean(text.slice(slash + 1))}`;
  const slug = raw.replace(/^-+|-+$/g, "").slice(0, MAX_SLUG_CHARS).replace(/-+$/, "");
  return slug || "server";
}

function assertStatusUrl(url) {
  if (url.origin !== STATUS_ORIGIN || url.protocol !== "https:" || url.username || url.password) {
    throw new Error("status URL left the allowed origin");
  }
  if (!STATUS_SERVER_PATH_RE.test(url.pathname) || url.search) {
    throw new Error("status URL path is not the per-server API");
  }
}

function stateOf(value) {
  const state = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!state) return null;
  return KNOWN_STATES.has(state) ? state : "unknown";
}

function shortText(value, max) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function endpointHealth(remote) {
  return {
    url: shortText(remote.url, MAX_URL_CHARS),
    status: stateOf(remote.state) ?? "unknown",
    uptime_7d: finiteNumber(remote.uptime_7d, { min: 0, max: 100 }),
    uptime_30d: finiteNumber(remote.uptime_30d, { min: 0, max: 100 }),
    latency_ms: finiteNumber(remote.latency_ms, { min: 0 }),
    last_checked: isoOrNull(remote.lastCheckedAt),
    failure_reason: shortText(remote.failure_reason, 200),
    auth_hint: shortText(remote.authHint, 40),
  };
}

// The per-server JSON has uptime per endpoint and no check counts, so uptimes
// of several endpoints cannot be combined. The top-level numbers all describe
// one endpoint: the first with a failure reason, else the first listed (the
// same pick as the status summary). With more than one endpoint, endpoints
// lists them, so one bad endpoint does not hide a working one.
export function parseServerStatus(body) {
  if (!isRecord(body) || typeof body.name !== "string" || !body.name.trim()) return null;
  if (body.optedOut === true) return { name: body.name, result: { reason: "opted_out" } };
  const status = stateOf(body.state);
  if (!status) return null;
  const endpoints = (Array.isArray(body.remotes) ? body.remotes : []).filter(isRecord).map(endpointHealth);
  const main = endpoints.find((endpoint) => endpoint.failure_reason) ?? endpoints[0] ?? endpointHealth({});
  return {
    name: body.name,
    result: {
      health: {
        status,
        uptime_7d: main.uptime_7d,
        uptime_30d: main.uptime_30d,
        latency_ms: main.latency_ms,
        last_checked: main.last_checked,
        failure_reason: shortText(body.failure_reason, 200) ?? main.failure_reason,
        // Not in the per-server JSON. null means not known, not "no change".
        breaking_change: typeof body.breaking_change === "boolean" ? body.breaking_change : null,
        auth_hint: main.auth_hint,
        endpoint_count: endpoints.length,
        ...(endpoints.length > 1 && { endpoints: endpoints.slice(0, MAX_ENDPOINTS) }),
      },
    },
  };
}

// One GET, plus at most one redirect to another per-server JSON on the same
// origin (a renamed slug). Returns the parsed body, or null for the status
// service's own "not found" answer. Anything else throws.
async function fetchServerJson(slug, { signal, userAgent, statusFetch, budget }) {
  const doFetch = typeof statusFetch === "function" ? statusFetch : fetch;
  let url = new URL(`/status/api/${slug}.json`, STATUS_ORIGIN);
  for (let hop = 0; hop < 2; hop++) {
    assertStatusUrl(url);
    if (budget.requests <= 0) throw new Error("status request budget used up");
    budget.requests -= 1;
    const res = await abortable(
      Promise.resolve(doFetch(url, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": userAgent },
        redirect: "manual",
        signal,
      })),
      signal,
    );
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res);
      const location = res.headers.get("location");
      if (!location) throw new Error("status redirect without a location");
      url = new URL(location, url);
      continue;
    }
    if (!res.ok && res.status !== 404) {
      cancelBody(res);
      throw new Error(`status HTTP ${res.status}`);
    }
    const body = JSON.parse(await readBodyLimited(res, signal));
    if (res.status === 404) {
      // Only the status service's own 404 means "not tracked".
      if (isRecord(body) && body.error === "not_found") return null;
      throw new Error("status HTTP 404 without a not_found body");
    }
    return body;
  }
  throw new Error("status redirected more than once");
}

async function lookupHealth(name, context) {
  const base = statusSlugOf(name);
  // Two names can share a slug; the status service then adds -2 to the later one.
  for (const slug of [base, `${base}-2`]) {
    const body = await fetchServerJson(slug, context);
    if (body === null) return { reason: slug === base ? "not_tracked" : "name_mismatch" };
    const parsed = parseServerStatus(body);
    if (!parsed) throw new Error("status payload malformed");
    if (parsed.name === name) return parsed.result;
  }
  return { reason: "name_mismatch" };
}

function remember(name, entry) {
  cache.delete(name);
  cache.set(name, entry);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
}

export function resetStatusCache() {
  cache.clear();
}

// One lookup with its own timeout. A failure is remembered briefly, but it
// never replaces good data that is still recent enough to show.
async function lookupAndRemember(name, { deadline, timeoutMs, now, ttlMs, signal, ...context }) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { reason: "timed_out" };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.min(timeoutMs, remaining));
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await lookupHealth(name, { ...context, signal: controller.signal });
    remember(name, { expires: now() + ttlMs, result, good: result.health ? { result, at: now() } : null });
    return result;
  } catch {
    // The caller gave up: nothing was learned about the status service.
    if (signal?.aborted) return { reason: "cancelled" };
    const previous = cache.get(name)?.good;
    const good = previous && now() - previous.at <= STALE_OK_MS ? previous : null;
    const result = good ? good.result : { reason: timedOut ? "timed_out" : "status_unavailable" };
    // A lookup cut short by the shared deadline did not get a fair try.
    if (!timedOut || remaining >= timeoutMs) remember(name, { expires: now() + FAILURE_TTL_MS, result, good });
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// Returns a Map of name -> { health } or { reason }, with an entry for every
// server given. servers are releases: { name, remotes }.
export async function loadHealth(servers, options = {}) {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const context = {
    now,
    timeoutMs,
    deadline: Date.now() + (Number.isFinite(options.deadlineMs) ? options.deadlineMs : DEADLINE_MS),
    ttlMs: Number.isFinite(options.ttlMs) ? options.ttlMs : CACHE_TTL_MS,
    userAgent: typeof options.userAgent === "string" && options.userAgent ? options.userAgent : "mcp-registry-status-index",
    statusFetch: options.statusFetch,
    signal: options.signal,
    budget: { requests: MAX_REQUESTS },
  };
  const results = new Map();
  const queue = [];
  for (const server of Array.isArray(servers) ? servers : []) {
    const name = server?.name;
    if (typeof name !== "string" || !name || results.has(name)) continue;
    const cached = cache.get(name);
    if (!Array.isArray(server.remotes) || server.remotes.length === 0) {
      results.set(name, { reason: "no_remote_endpoint" });
    } else if (cached && cached.expires > now()) {
      results.set(name, cached.result);
    } else if (queue.length >= MAX_LOOKUPS) {
      results.set(name, { reason: "lookup_limit" });
    } else {
      results.set(name, { reason: "cancelled" });
      queue.push(name);
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < queue.length && !options.signal?.aborted) {
      const name = queue[next++];
      results.set(name, await lookupAndRemember(name, context));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return results;
}

// The fields a release gets: health, and when it is null, why.
export function healthFields(results, name) {
  const result = results?.get(name) ?? { reason: "not_tracked" };
  if (result.health) return { health: result.health };
  return { health: null, healthUnavailable: { reason: result.reason, message: UNAVAILABLE[result.reason].message } };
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

function missingSummary(servers) {
  const counts = new Map();
  for (const server of servers) {
    const short = UNAVAILABLE[server?.healthUnavailable?.reason]?.short ?? "reason unknown";
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return [...counts].map(([short, n]) => `${n} ${short}`).join(", ");
}

export function healthSummary(servers) {
  const list = Array.isArray(servers) ? servers : [];
  if (list.length === 0) return "Live status: no servers in this result.";
  const withHealth = list.filter((server) => server?.health);
  const missing = missingSummary(list.filter((server) => !server?.health));
  if (withHealth.length === 0) return `No live status for the servers shown: ${missing}.`;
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
  return [head, ...(missing ? [`Without live health: ${missing}.`] : []), ...lines].join(" ");
}

export {
  CACHE_TTL_MS,
  CONCURRENCY,
  FAILURE_TTL_MS,
  MAX_LOOKUPS,
  MAX_REQUESTS,
  STALE_OK_MS,
  STATUS_ORIGIN,
  UNAVAILABLE,
};
