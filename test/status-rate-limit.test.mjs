// Limits on the public status Worker: per-client counts, refused page numbers,
// and favicons only for tracked hosts. IPs are from documentation ranges.

import assert from "node:assert/strict";
import test from "node:test";

import { RATE_LIMITS, RATE_LIMIT_WINDOW_MS, clientKey, createRateLimiter } from "../status/src/rate-limit.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const ORIGIN = "https://mcp.nodewright.com";
const IP = "192.0.2.1";

function fixture(servers = 1) {
  const d = createFakeD1(sqlite);
  const at = new Date(T0).toISOString();
  for (let i = 0; i < servers; i++) {
    const name = `com.example/lantern-${i}`;
    d.raw.prepare("INSERT INTO servers (name, slug, tier, added_at) VALUES (?, ?, 3, ?)").run(name, `com-example--lantern-${i}`, at);
    d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', 'mcp.lantern.example', ?)").run(name, `https://mcp.lantern.example/${i}`, at);
  }
  return d;
}

function client(d, { limits, cache = null, ...options } = {}) {
  const rateLimiter = createRateLimiter({ limits: { ...RATE_LIMITS, ...limits } });
  return (path, { ip = IP, now = T0, ...init } = {}) =>
    handleStatusRequest(new Request(ORIGIN + path, { ...init, headers: { ...(ip && { "cf-connecting-ip": ip }), ...init.headers } }), { STATUS_DB: d }, null, {
      now: () => now,
      cache,
      rateLimiter,
      ...options,
    });
}

test("a client over the limit gets 429 with Retry-After and no database work", { skip }, async () => {
  const d = fixture();
  const get = client(d, { limits: { general: 2 } });
  assert.equal((await get("/status/api/summary.json")).status, 200);
  assert.equal((await get("/status/api/summary.json")).status, 200);
  d.resetStats();
  const over = await get("/status/api/summary.json", { now: T0 + 20_000 });
  assert.equal(over.status, 429);
  assert.equal(over.headers.get("retry-after"), "40");
  assert.equal(over.headers.get("cache-control"), "no-store");
  assert.deepEqual(await over.json(), { error: "rate_limited" });
  assert.equal(d.stats.queries, 0);
  assert.equal((await get("/status/api/summary.json", { ip: "192.0.2.2" })).status, 200, "other clients are not affected");
  assert.equal((await get("/status/api/summary.json", { ip: null })).status, 200, "the service binding sends no client IP");
  assert.equal((await get("/status/api/summary.json", { now: T0 + RATE_LIMIT_WINDOW_MS })).status, 200, "the next window starts again");
});

test("answers from the edge cache are not counted", { skip }, async () => {
  const store = new Map();
  const cache = { match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => void store.set(r.url, res) };
  const get = client(fixture(), { limits: { general: 1 }, cache });
  for (let i = 0; i < 5; i++) assert.equal((await get("/status/api/summary.json")).status, 200);
  assert.equal((await get("/status/about")).status, 429);
});

test("claim, provenance and favicon routes have stricter limits, and Stripe's webhook has none", { skip }, async () => {
  assert.ok(RATE_LIMITS.claim < RATE_LIMITS.general && RATE_LIMITS.provenance < RATE_LIMITS.general && RATE_LIMITS.favicon < RATE_LIMITS.general);
  let lookups = 0;
  const get = client(fixture(), {
    limits: { claim: 1, provenance: 1, favicon: 1, general: 6 },
    registryLookup: async () => { lookups++; return null; },
  });
  const provenance = "/status/api/provenance.json?server=com.example/lantern-0";
  assert.equal((await get(provenance)).status, 200);
  assert.equal((await get(provenance)).status, 429);
  assert.equal(lookups, 1, "a refused request makes no registry lookup");
  assert.equal((await get("/status/map/favicon/unknown.example")).status, 200);
  assert.equal((await get("/status/map/favicon/unknown.example")).status, 429);
  const claim = () => get("/status/alerts/claim", { method: "POST", body: "session_id=x" });
  assert.notEqual((await claim()).status, 429);
  assert.equal((await claim()).status, 429);
  for (let i = 0; i < 10; i++) {
    assert.notEqual((await get("/status/alerts/stripe", { method: "POST", body: "{}" })).status, 429);
  }
  assert.equal((await get("/status/about")).status, 429, "strict routes also use the general limit");
});

test("an IPv6 /64 is one client, and the counter map stays bounded", () => {
  const key = (ip) => clientKey(new Request(ORIGIN, { headers: ip ? { "cf-connecting-ip": ip } : {} }));
  assert.equal(key("2001:db8::1"), key("2001:0db8:0:0:ffff::2"));
  assert.notEqual(key("2001:db8::1"), key("2001:db8:0:1::1"));
  assert.equal(key(IP), IP);
  assert.equal(key(null), null);
  const limiter = createRateLimiter({ limits: { general: 1 }, maxKeys: 2 });
  assert.equal(limiter.hit("general", "a", T0), 0);
  assert.equal(limiter.hit("general", "a", T0), 60);
  limiter.hit("general", "b", T0);
  limiter.hit("general", "c", T0); // drops a
  assert.equal(limiter.hit("general", "a", T0), 0);
});

test("summary pages past the end are refused and not cached", { skip }, async () => {
  const puts = [];
  const get = client(fixture(3), { cache: { match: async () => undefined, put: async (r) => void puts.push(r.url) } });
  const page = async (n) => {
    const res = await get(`/status/api/summary.json?pageSize=2&page=${n}`);
    return [res.status, await res.json()];
  };
  assert.equal((await page(2))[1].servers.length, 1);
  const [status, body] = await page(3);
  assert.deepEqual([status, body.servers, body.nextPage], [200, [], null], "a client whose nextPage just disappeared does not fail");
  puts.length = 0;
  assert.deepEqual(await page(4), [400, { error: "page_out_of_range", pages: 2 }]);
  assert.deepEqual(await page(999999), [400, { error: "page_out_of_range", pages: 2 }]);
  assert.deepEqual(puts, []);
});

test("the favicon route only fetches icons for tracked hosts", { skip }, async () => {
  const d = fixture();
  const get = client(d);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });
  };
  try {
    const miss = await get("/status/map/favicon/unknown.example");
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get("content-type"), "image/png");
    assert.equal(miss.headers.get("cache-control"), "no-store", "made-up hosts do not fill the cache");
    assert.equal(calls.length, 0);
    d.resetStats();
    await get("/status/map/favicon/other.example");
    assert.equal(d.stats.queries, 0, "the host list is reused");
    await get("/status/map/favicon/mcp.lantern.example");
    await get("/status/map/favicon/lantern.example");
    assert.equal(calls.length, 2);
    await get("/status/map/favicon/example");
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = original;
  }
});
