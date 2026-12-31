// Live health probes for the remote endpoints a registry entry lists, used by
// the check_server_health tool (lib/core.mjs). It loads on Node and on Cloudflare
// Workers: web-standard globals only, no node: imports. node:https is looked up
// at call time, and only when options.resolveHost is set (Node entry points).
//
// Safety rules, all enforced here:
// - Only URLs taken from the registry entry's remotes[] are probed. The tool
//   never accepts a URL from the caller.
// - SSRF guard (blockedReason): https only, port 443 or 8443, no credentials in
//   the URL, no single-label, localhost, .local, .internal, .home.arpa or cloud
//   metadata hostnames, and no IPv4 or IPv6 literal outside public unicast
//   space (loopback, private, CGNAT, link-local incl. 169.254.169.254, 0/8,
//   multicast, reserved, documentation, ::1, fc00::/7, fe80::/10, IPv4-mapped,
//   NAT64, 6to4, Teredo).
// - Optional DNS check (options.resolveHost, passed by the Node entry points):
//   a hostname that resolves to a blocked address is not probed, and the
//   connection is pinned to the addresses that were checked (pinnedRequest), so
//   a DNS answer that changes afterwards (DNS rebinding) is never used. Workers
//   pass none; their fetch egresses from Cloudflare's network.
// - One request per remote, no credentials or caller headers, redirect:
//   "manual" (never followed; only the Location host is reported), a 4 second
//   timeout, and the response body is cancelled unread.
// - At most MAX_PROBED_REMOTES per call, PROBE_CONCURRENCY at a time, and each
//   outcome is cached per URL for 5 minutes in a bounded in-memory map.

const PROBE_TIMEOUT_MS = 4000;
const MAX_PROBED_REMOTES = 5;
const PROBE_CONCURRENCY = 3;
const PROBE_CACHE_TTL_MS = 300_000;
const PROBE_CACHE_MAX_ENTRIES = 256;
const MAX_REMOTE_URL_CHARS = 2048;
const ALLOWED_PORTS = new Set(["", "443", "8443"]);
const PROBE_PROTOCOL_VERSION = "2025-06-18";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

// [first address as a 32-bit number, prefix length, label]
const BLOCKED_IPV4 = [
  ["0.0.0.0", 8, "this-network"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "cgnat"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "reserved"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "reserved"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
].map(([base, bits, label]) => [ipv4ToNumber(base), bits, label]);

function ipv4ToNumber(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function ipv4BlockedLabel(n) {
  for (const [base, bits, label] of BLOCKED_IPV4) {
    const size = 2 ** (32 - bits);
    if (n >= base && n < base + size) return label;
  }
  return null;
}

// "::ffff:7f00:1" -> [0,0,0,0,0,0xffff,0x7f00,1]. Accepts a dotted IPv4 tail.
// Returns null when the text is not an IPv6 address.
function parseIpv6(text) {
  let s = text.toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  if (!s.includes(":")) return null;
  let tail = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const n = ipv4ToNumber(maybeV4);
    if (n === null) return null;
    tail = [Math.floor(n / 65536), n % 65536];
    // Drop the IPv4 tail, keeping a "::" that came right before it.
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  for (const group of [...head, ...rest]) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
  }
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 && known !== 8) return null;
  if (halves.length === 2 && known > 7) return null;
  const fill = halves.length === 2 ? new Array(8 - known).fill(0) : [];
  return [...head.map((g) => parseInt(g, 16)), ...fill, ...rest.map((g) => parseInt(g, 16)), ...tail];
}

function ipv6BlockedLabel(groups) {
  const [a, b] = groups;
  const allZeroUntil = (n) => groups.slice(0, n).every((g) => g === 0);
  if (allZeroUntil(8)) return "unspecified";
  if (allZeroUntil(7) && groups[7] === 1) return "loopback";
  if (allZeroUntil(5) && groups[5] === 0xffff) return "ipv4-mapped";
  if (allZeroUntil(6)) return "ipv4-compatible";
  if (a === 0x64 && b === 0xff9b) return "nat64";
  if ((a & 0xfe00) === 0xfc00) return "unique-local";
  if ((a & 0xffc0) === 0xfe80) return "link-local";
  if ((a & 0xffc0) === 0xfec0) return "site-local";
  if ((a & 0xff00) === 0xff00) return "multicast";
  if (a === 0x2001 && b === 0x0db8) return "documentation";
  if (a === 0x2001 && b === 0x0000) return "teredo";
  if (a === 0x2002) return "6to4";
  // Everything outside global unicast 2000::/3 is reserved.
  if (a < 0x2000 || a > 0x3fff) return "reserved";
  return null;
}

// Why an IP address (as text) must not be contacted, or null when it is public.
function blockedAddressReason(address) {
  const text = String(address ?? "").trim();
  const v4 = ipv4ToNumber(text);
  if (v4 !== null) {
    const label = ipv4BlockedLabel(v4);
    return label ? `ipv4 ${label} address` : null;
  }
  const v6 = parseIpv6(text);
  if (v6) {
    const label = ipv6BlockedLabel(v6);
    return label ? `ipv6 ${label} address` : null;
  }
  return "not an IP address";
}

function isIpLiteral(hostname) {
  return ipv4ToNumber(hostname) !== null || hostname.startsWith("[");
}

// Why this remote URL must not be probed, or null when it may be. The URL is
// parsed with WHATWG URL, which already turns forms such as https://0x7f.1/ or
// https://2130706433/ into 127.0.0.1, so they are caught as IPv4 literals.
function blockedReason(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "missing URL";
  if (rawUrl.length > MAX_REMOTE_URL_CHARS) return "URL is too long";
  if (/[{}]/.test(rawUrl)) return "URL has template variables";
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return "invalid URL";
  }
  if (url.protocol !== "https:") return `scheme ${url.protocol.replace(/:$/, "")} is not allowed (https only)`;
  if (url.username || url.password) return "credentials in URL";
  if (!ALLOWED_PORTS.has(url.port)) return `port ${url.port} is not allowed (443 or 8443 only)`;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "missing host";
  if (isIpLiteral(host)) return blockedAddressReason(host);
  if (BLOCKED_HOSTNAMES.has(host)) return "internal or metadata hostname";
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "internal hostname";
  if (!host.includes(".")) return "single-label hostname";
  return null;
}

function createProbeCache({ ttlMs = PROBE_CACHE_TTL_MS, maxEntries = PROBE_CACHE_MAX_ENTRIES, now = () => Date.now() } = {}) {
  const map = new Map();
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expires <= now()) {
        map.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, { value, expires: now() + ttlMs });
      while (map.size > maxEntries) map.delete(map.keys().next().value);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

// Shared by every call in this process or Worker isolate.
const defaultProbeCache = createProbeCache();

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

function probeRequest(transport, userAgent) {
  if (transport === "sse") {
    return { method: "GET", headers: { Accept: "text/event-stream", "User-Agent": userAgent } };
  }
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROBE_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "nodewright-mcp-registry-health-check", version: "1" },
      },
    }),
  };
}

// A plain (ref'd) timer rather than AbortSignal.timeout: on Node 18 that timer
// is unref'd, so a pending probe could let the event loop exit. Call clear()
// once the probe settles.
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

// Seconds to wait from a Retry-After header (delta-seconds or an HTTP date),
// or null when it is missing or unparseable. Capped at 7 days.
function parseRetryAfterSeconds(header, nowMs = Date.now()) {
  if (typeof header !== "string" || !header.trim()) return null;
  const text = header.trim();
  let seconds;
  if (/^\d+$/.test(text)) {
    seconds = Number(text);
  } else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    seconds = Math.ceil((at - nowMs) / 1000);
  }
  if (!Number.isFinite(seconds)) return null;
  return Math.min(Math.max(0, seconds), 7 * 24 * 3600);
}

// A dns.lookup replacement that never asks DNS. It answers only with the
// addresses that were already checked, and checks each one again.
function pinnedLookup(addresses) {
  return (hostname, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const opts = options && typeof options === "object" ? options : { family: options };
    const wanted = opts.family === 4 || opts.family === "IPv4" ? 4 : opts.family === 6 || opts.family === "IPv6" ? 6 : 0;
    const records = [];
    for (const raw of addresses) {
      const address = String(raw ?? "").trim();
      const why = blockedAddressReason(address);
      if (why) {
        done(new Error(`pinned address refused: ${why}`));
        return;
      }
      const family = address.includes(":") ? 6 : 4;
      if (wanted === 0 || wanted === family) records.push({ address, family });
    }
    if (records.length === 0) done(new Error("no checked address to connect to"));
    else if (opts.all) done(null, records);
    else done(null, records[0].address, records[0].family);
  };
}

// The Node replacement for fetch once a hostname was checked: one https request
// that can connect only to those checked addresses. The URL keeps its hostname,
// so the Host header, SNI and certificate verification are unchanged. node:https
// never follows redirects. agent: false means a fresh direct connection, so no
// pooled socket or environment proxy can bypass the pin. Resolves as soon as
// the headers arrive, with only the parts of a Response that probeOne reads.
function pinnedRequest(url, { method, headers, body, signal }, addresses) {
  return new Promise((resolve, reject) => {
    const https = globalThis.process?.getBuiltinModule?.("node:https");
    // Fail closed: never fall back to a fetch that resolves the name again.
    if (!https) throw new Error("node:https is not available for a pinned connection");
    const req = https.request(url, { method, headers, signal, agent: false, lookup: pinnedLookup(addresses) }, (res) => {
      // Cancelling the unread body can surface as an error on the response.
      res.on("error", () => {});
      resolve({
        status: res.statusCode,
        headers: {
          get(name) {
            const value = res.headers[name.toLowerCase()];
            return value === undefined ? null : String(value);
          },
        },
        body: { cancel: async () => { res.destroy(); } },
      });
    });
    req.on("error", reject);
    // For example a 101 answer, which closes the socket without a response.
    req.on("close", () => reject(new Error("connection closed without a response")));
    req.end(body);
  });
}

async function probeOne(url, transport, { userAgent, signal, timeoutMs, now, captureRetryAfter, pinnedAddresses }) {
  const started = now();
  const { signal: timeout, clear } = timeoutSignal(timeoutMs);
  const base = { reachable: false, httpStatus: null, latencyMs: null, redirectHost: null };
  try {
    const init = { ...probeRequest(transport, userAgent), signal: anySignal([timeout, signal]) };
    const res = pinnedAddresses
      ? await pinnedRequest(url, init, pinnedAddresses)
      : await fetch(url, { ...init, redirect: "manual" });
    clear();
    const latencyMs = Math.max(0, Math.round(now() - started));
    // Nothing from the body is read or returned.
    try {
      await res.body?.cancel();
    } catch {
      // Already closed.
    }
    const authHint = authHintFor(res.status, res.headers);
    // 2xx, 3xx, and 4xx mean the host answered (including 401, 403, and 405).
    // 5xx, including Cloudflare 522, did not: reachable stays false.
    const out = {
      ...base,
      reachable: res.status < 500,
      httpStatus: res.status,
      latencyMs,
      authHint,
      redirectHost: authHint === "redirect" ? locationHost(res.headers, url) : null,
    };
    // Opt-in (the status Worker's scheduler): check_server_health output is unchanged.
    if (captureRetryAfter) {
      out.retryAfterSeconds = res.status === 429 || res.status === 503
        ? parseRetryAfterSeconds(res.headers.get("retry-after"), now())
        : null;
    }
    return out;
  } catch (err) {
    clear();
    const latencyMs = Math.max(0, Math.round(now() - started));
    const timedOut = timeout.aborted || err?.name === "TimeoutError";
    return { ...base, latencyMs, authHint: timedOut ? "timeout" : "unreachable" };
  }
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

function normalizeTransport(type) {
  const t = typeof type === "string" ? type.trim().toLowerCase() : "";
  return t === "sse" ? "sse" : "streamable-http";
}

function endpointPath(url) {
  const trimmed = url.pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function endpointHost(url) {
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

// True when rawUrl is the hosted MCP endpoint named by ownEndpoint
// (https://mcp.nodewright.com/mcp). The hosted Worker sets ownEndpoint so a
// probe of itself is answered in process. A same-zone fetch from that Worker
// is refused by Cloudflare (HTTP 522). Node, stdio, and the status Worker
// leave ownEndpoint unset and perform a real fetch. Query strings and a
// trailing slash do not change the match. This never runs before blockedReason,
// so a private or non-https URL is still refused.
function isOwnHostedEndpoint(rawUrl, ownEndpoint) {
  if (typeof ownEndpoint !== "string" || !ownEndpoint.trim()) return false;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let target;
  let own;
  try {
    target = new URL(rawUrl.trim());
    own = new URL(ownEndpoint.trim());
  } catch {
    return false;
  }
  if (target.protocol !== "https:" || own.protocol !== "https:") return false;
  if (target.username || target.password) return false;
  if (target.port !== "" && target.port !== "443") return false;
  if (endpointHost(target) !== endpointHost(own)) return false;
  return endpointPath(target) === endpointPath(own);
}

// The result a real unauthenticated streamable-HTTP probe returns on HTTP 200:
// reachable, status 200, authHint "open". latencyMs is the in-process time.
function ownHostedProbe(now) {
  const started = now();
  return {
    reachable: true,
    httpStatus: 200,
    latencyMs: Math.max(0, Math.round(now() - started)),
    authHint: "open",
    redirectHost: null,
  };
}

// remotes: the raw remotes[] of one registry entry. Returns
// { results, skipped } where results has one entry per probed remote (at most
// maxRemotes, duplicates removed) and skipped is how many were left out.
async function probeRemotes(remotes, options = {}) {
  const {
    userAgent = "mcp-registry-health-check",
    signal,
    resolveHost,
    cache = defaultProbeCache,
    timeoutMs = PROBE_TIMEOUT_MS,
    maxRemotes = MAX_PROBED_REMOTES,
    concurrency = PROBE_CONCURRENCY,
    now = () => Date.now(),
    captureRetryAfter = false,
    ownEndpoint,
  } = options;
  const seen = new Set();
  const list = [];
  for (const remote of Array.isArray(remotes) ? remotes : []) {
    if (!remote || typeof remote !== "object") continue;
    const url = typeof remote.url === "string" ? remote.url.trim() : "";
    const transport = normalizeTransport(remote.type);
    const key = `${transport} ${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ url, transport, key });
  }
  const chosen = list.slice(0, maxRemotes);

  const results = await mapWithConcurrency(chosen, concurrency, async ({ url, transport, key }) => {
    const shown = url.length > 500 ? `${url.slice(0, 499)}…` : url;
    const common = { url: shown, transport };
    const blocked = blockedReason(url);
    if (blocked) {
      return {
        ...common,
        reachable: false,
        httpStatus: null,
        latencyMs: null,
        authHint: "blocked",
        blockedReason: blocked,
        redirectHost: null,
        checkedAt: new Date(now()).toISOString(),
        cached: false,
      };
    }
    const hit = cache?.get(key);
    if (hit) return { ...common, ...hit, cached: true };

    if (isOwnHostedEndpoint(url, ownEndpoint)) {
      const probe = ownHostedProbe(now);
      const value = { ...probe, checkedAt: new Date(now()).toISOString() };
      if (!signal?.aborted) {
        try {
          cache?.set(key, value);
        } catch {
          // Best effort.
        }
      }
      return { ...common, ...value, cached: false };
    }

    let pinnedAddresses = null;
    if (typeof resolveHost === "function") {
      let reason = null;
      try {
        const addresses = await resolveHost(new URL(url).hostname);
        if (!Array.isArray(addresses) || addresses.length === 0) {
          // Fail closed: no usable answer means the hostname was not checked.
          reason = "hostname lookup returned no addresses";
        } else {
          for (const address of addresses) {
            const why = blockedAddressReason(address);
            if (why) {
              reason = `hostname resolves to ${why}`;
              break;
            }
          }
          pinnedAddresses = [...addresses];
        }
      } catch {
        // Fail closed: a failed lookup means the hostname was not checked.
        reason = "hostname lookup failed";
      }
      if (reason) {
        return {
          ...common,
          reachable: false,
          httpStatus: null,
          latencyMs: null,
          authHint: "blocked",
          blockedReason: reason,
          redirectHost: null,
          checkedAt: new Date(now()).toISOString(),
          cached: false,
        };
      }
    }

    const probe = await probeOne(url, transport, { userAgent, signal, timeoutMs, now, captureRetryAfter, pinnedAddresses });
    const value = { ...probe, checkedAt: new Date(now()).toISOString() };
    // A probe cut short by the caller's own cancellation is not a real outcome.
    if (!signal?.aborted) {
      try {
        cache?.set(key, value);
      } catch {
        // Best effort.
      }
    }
    return { ...common, ...value, cached: false };
  });
  return { results, skipped: list.length - chosen.length };
}

export {
  MAX_PROBED_REMOTES,
  PROBE_CACHE_TTL_MS,
  PROBE_CONCURRENCY,
  PROBE_TIMEOUT_MS,
  blockedAddressReason,
  blockedReason,
  createProbeCache,
  isOwnHostedEndpoint,
  defaultProbeCache,
  parseIpv6,
  parseRetryAfterSeconds,
  probeRemotes,
};
