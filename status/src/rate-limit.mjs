// In-memory request limits for the status Worker. Counts live in one Worker
// isolate for one minute and are never written anywhere. Cloudflare runs many
// isolates, so this slows a busy client down; it is not an exact global quota.
//
// The key is CF-Connecting-IP, which Cloudflare sets on every public request
// and clients cannot set. A request without it (the MCP Worker's service
// binding, local tests) is not limited.

export const RATE_LIMIT_WINDOW_MS = 60_000;
// Requests per window and client. "general" covers every request the edge
// cache did not answer. The others are extra limits on routes that call out.
export const RATE_LIMITS = Object.freeze({ general: 240, claim: 10, provenance: 20, favicon: 60 });
const MAX_KEYS = 10_000;

// One IPv6 customer usually controls a whole /64, so count those together.
export function clientKey(request) {
  const ip = (request.headers.get("cf-connecting-ip") ?? "").trim().toLowerCase();
  if (!ip.includes(":") || ip.includes(".")) return ip || null;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

export function createRateLimiter({ limits = RATE_LIMITS, windowMs = RATE_LIMIT_WINDOW_MS, maxKeys = MAX_KEYS } = {}) {
  let windowStart = null;
  let counts = new Map();
  return {
    // Counts one request. Returns 0 when allowed, else seconds until retry.
    hit(bucket, client, nowMs) {
      if (!client) return 0;
      const start = Math.floor(nowMs / windowMs) * windowMs;
      if (start !== windowStart) {
        windowStart = start;
        counts = new Map();
      }
      const key = `${bucket} ${client}`;
      const n = (counts.get(key) ?? 0) + 1;
      // Bounded memory: drop the oldest key when the window has too many.
      if (n === 1 && counts.size >= maxKeys) counts.delete(counts.keys().next().value);
      counts.set(key, n);
      return n > limits[bucket] ? Math.max(1, Math.ceil((start + windowMs - nowMs) / 1000)) : 0;
    },
  };
}
