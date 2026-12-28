// Free-plan protections of the Cloudflare Worker: the rate-limit binding (429
// with Retry-After) and the short-TTL registry cache. Both are wired in
// remote/worker.mjs and handled in remote/http.mjs and remote/registry-cache.mjs.
// Without them (stdio, Node runner) nothing is limited or cached.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL } from "../server.mjs";
import { DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS, handleMcpHttp } from "../remote/http.mjs";
import {
  DEFAULT_TTL_SECONDS,
  EDGE_KEY_HEADER,
  EDGE_KEY_VERSION,
  createRegistryCache,
} from "../remote/registry-cache.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";
const ACCEPT_BOTH = "application/json, text/event-stream";

function named(name) {
  return {
    server: {
      name,
      version: "1.0.0",
      title: name,
      description: `${name} server`,
      packages: [],
      remotes: [],
      repository: { url: "https://example.com/repo", source: "github" },
    },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

const NAMES = [
  "io.github.google/gemini-mcp",
  "com.googleapis.run/mcp",
  "io.github.someone/google-drive",
  "io.github.other/google-sheets",
  "io.github.PagerDuty/pagerduty-mcp",
];

// Answers like the registry (case-insensitive substring match on the name) and
// records every URL it is asked for.
function registryOf(names, calls) {
  return async (url) => {
    const parsed = new URL(String(url));
    if (parsed.origin === "https://mcp.nodewright.com") {
      return new Response("unavailable", { status: 503 });
    }
    assert.equal(parsed.origin, REGISTRY_ORIGIN);
    calls.push(parsed.href);
    const search = parsed.searchParams.get("search") ?? "";
    const hits = names.filter((name) => name.toLowerCase().includes(search.toLowerCase()));
    return new Response(JSON.stringify({ servers: hits.map(named), metadata: { count: hits.length } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

let fetchQueue = Promise.resolve();

function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  fetchQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

function request(path = "/mcp", { method = "POST", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.headers.accept = ACCEPT_BOTH;
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://mcp.example${path}`, init);
}

function searchCall(query, extra = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "search_servers", arguments: { query, ...extra } },
  };
}

async function searchPayload(response) {
  assert.equal(response.status, 200);
  const message = await response.json();
  const text = message.result.content[0].text;
  assert.equal(message.result.isError, false, text);
  assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`));
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

// A stand-in for the Cloudflare rate-limit binding: allows `allow` calls per
// key, then refuses. Records every key it is asked about.
function fakeLimiter(allow) {
  const counts = new Map();
  const keys = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= allow };
    },
  };
}

// A stand-in for caches.default: keyed by request URL, honors nothing but
// what the cache module itself checks. Records puts.
function fakeEdgeCache() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      assert.equal(req.method, "GET");
      puts.push({ url: req.url, cacheControl: res.headers.get("cache-control") });
      store.set(req.url, res.clone());
    },
  };
}

// ---------------------------------------------------------------- rate limit

test("over the rate limit answers 429 JSON-RPC with Retry-After and does not reach the registry", async () => {
  const calls = [];
  const limiter = fakeLimiter(2);
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const options = { rateLimit: { limiter, retryAfterSeconds: 60 } };
    const headers = { "cf-connecting-ip": "203.0.113.7" };
    for (let i = 0; i < 2; i++) {
      const ok = await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty"), headers }), options);
      assert.equal(ok.status, 200);
    }
    const fetchesBefore = calls.length;

    const limited = await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty"), headers }), options);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal(limited.headers.get("content-type"), "application/json");
    assert.equal(limited.headers.get("cache-control"), "no-store");
    assert.equal(limited.headers.get("access-control-allow-origin"), "*");
    assert.match(limited.headers.get("access-control-expose-headers"), /Retry-After/);
    assert.deepEqual(await limited.json(), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Rate limit exceeded. Retry after 60 seconds." },
    });
    assert.equal(calls.length, fetchesBefore, "a limited request makes no registry fetch");
    assert.deepEqual(limiter.keys, ["203.0.113.7", "203.0.113.7", "203.0.113.7"]);
  });
});

test("the rate limit is per client IP and also covers GET /", async () => {
  const limiter = fakeLimiter(1);
  const options = { rateLimit: { limiter } };
  const a = { "cf-connecting-ip": "198.51.100.1" };
  const b = { "cf-connecting-ip": "198.51.100.2" };
  assert.equal((await handleMcpHttp(request("/", { method: "GET", headers: a }), options)).status, 200);
  const limited = await handleMcpHttp(request("/", { method: "GET", headers: a }), options);
  assert.equal(limited.status, 429);
  // Retry-After defaults to the longest window the binding supports.
  assert.equal(limited.headers.get("retry-after"), String(DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS));
  assert.equal(DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS, 60);
  assert.equal((await handleMcpHttp(request("/", { method: "GET", headers: b }), options)).status, 200);
});

test("Mcp-Session-Id adds no limiter key; the per-IP ceiling covers every session", async () => {
  const limiter = fakeLimiter(2);
  const options = { rateLimit: { limiter } };
  const shared = { "cf-connecting-ip": "203.0.113.9" };
  for (const session of [undefined, "sess-one", "sess-two"]) {
    const headers = { ...shared };
    if (session !== undefined) headers["mcp-session-id"] = session;
    const res = await handleMcpHttp(request("/", { method: "GET", headers }), options);
    assert.equal(res.status, session === "sess-two" ? 429 : 200);
  }
  assert.deepEqual(limiter.keys, ["203.0.113.9", "203.0.113.9", "203.0.113.9"], "one limiter call per request, on the IP");
});

function healthCall(name = "io.github.example/demo") {
  return { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "check_server_health", arguments: { name } } };
}

test("check_server_health has its own per-IP limit on top of the general one", async () => {
  const calls = [];
  const general = fakeLimiter(100);
  const health = fakeLimiter(2);
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const options = { rateLimit: { limiter: general, retryAfterSeconds: 60 }, healthRateLimit: { limiter: health, retryAfterSeconds: 60 } };
    const headers = { "cf-connecting-ip": "203.0.113.20" };
    for (let i = 0; i < 2; i++) {
      const ok = await handleMcpHttp(request("/mcp", { body: healthCall(), headers }), options);
      assert.equal(ok.status, 200);
    }
    const fetchesBefore = calls.length;
    const limited = await handleMcpHttp(request("/mcp", { body: healthCall(), headers }), options);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await limited.json(), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Rate limit exceeded. Retry after 60 seconds." },
    });
    assert.equal(calls.length, fetchesBefore, "a limited health check makes no registry fetch or probe");

    // Other tools from the same IP are not held to the health limit.
    const search = await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty"), headers }), options);
    assert.equal(search.status, 200);
    // Another IP has its own health count.
    const other = await handleMcpHttp(request("/mcp", { body: healthCall(), headers: { "cf-connecting-ip": "203.0.113.21" } }), options);
    assert.equal(other.status, 200);
  });
  assert.deepEqual(health.keys, ["203.0.113.20", "203.0.113.20", "203.0.113.20", "203.0.113.21"], "only check_server_health calls count");
  assert.equal(general.keys.length, 5, "every request still counts against the general limit");
});

test("the general limit is checked before the health limit", async () => {
  const general = fakeLimiter(0);
  const health = fakeLimiter(100);
  const res = await handleMcpHttp(request("/mcp", { body: healthCall(), headers: { "cf-connecting-ip": "198.51.100.30" } }), {
    rateLimit: { limiter: general },
    healthRateLimit: { limiter: health },
  });
  assert.equal(res.status, 429);
  assert.deepEqual(health.keys, []);
});

test("a failing health limiter lets the call through and is reported; without one nothing extra is limited", async () => {
  const calls = [];
  const errors = [];
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const broken = { async limit() { throw new Error("health binding unavailable"); } };
    const res = await handleMcpHttp(request("/mcp", { body: healthCall() }), {
      healthRateLimit: { limiter: broken },
      onError: (err) => errors.push(err.message),
    });
    assert.equal(res.status, 200);
    for (let i = 0; i < 3; i++) {
      assert.equal((await handleMcpHttp(request("/mcp", { body: healthCall() }))).status, 200);
    }
  });
  assert.deepEqual(errors, ["health binding unavailable"]);
});

test("a CORS preflight is not counted against the rate limit", async () => {
  const limiter = fakeLimiter(0);
  const res = await handleMcpHttp(request("/mcp", { method: "OPTIONS" }), { rateLimit: { limiter } });
  assert.equal(res.status, 204);
  assert.deepEqual(limiter.keys, []);
});

test("a failing rate limiter lets the request through and is reported", async () => {
  const errors = [];
  const limiter = {
    async limit() {
      throw new Error("binding unavailable");
    },
  };
  const res = await handleMcpHttp(request("/", { method: "GET" }), {
    rateLimit: { limiter },
    onError: (err) => errors.push(err.message),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(errors, ["binding unavailable"]);
});

test("without a rate limiter (stdio, Node runner) nothing is limited", async () => {
  for (let i = 0; i < 5; i++) {
    assert.equal((await handleMcpHttp(request("/", { method: "GET" }))).status, 200);
  }
});

test("wrangler.toml binds a free rate limiter that the Worker entry uses", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../remote/worker.mjs", import.meta.url), "utf8");
  assert.match(toml, /^\[\[ratelimits\]\]$/m);
  const blocks = toml.split(/^\[\[ratelimits\]\]$/m).slice(1).map((block) => ({
    name: block.match(/^name = "([A-Z_]+)"$/m)?.[1],
    namespace: block.match(/^namespace_id = "(\d+)"$/m)?.[1],
    limit: Number(block.match(/^\s*limit = (\d+)$/m)?.[1]),
    period: Number(block.match(/^\s*period = (\d+)$/m)?.[1]),
  }));
  const general = blocks.find((b) => b.name === "MCP_RATE_LIMITER");
  const health = blocks.find((b) => b.name === "MCP_HEALTH_RATE_LIMITER");
  assert.ok(general && health, "both rate limiters are bound");
  assert.notEqual(general.namespace, health.namespace, "each limiter needs its own namespace_id");
  const { limit, period } = general;
  assert.equal(limit, 600, "per-IP ceiling is 600 requests per period");
  assert.ok(limit >= 300, "shared AI-host proxies need a ceiling of at least 300 per minute");
  assert.ok(period === 10 || period === 60, "the binding only supports 10 or 60 second periods");
  assert.equal(health.limit, 30, "check_server_health is capped at 30 per period per IP");
  assert.equal(health.period, period, "both limiters share RATE_LIMIT_PERIOD_SECONDS");
  assert.match(worker, /env\?\.MCP_HEALTH_RATE_LIMITER/);
  assert.match(worker, /ownEndpoint: "https:\/\/mcp\.nodewright\.com\/mcp"/);
  assert.match(worker, /env\?\.MCP_RATE_LIMITER/);
  assert.equal(Number(worker.match(/RATE_LIMIT_PERIOD_SECONDS = (\d+);/)?.[1]), period);
  assert.match(worker, /createRegistryCache\(\)/);
  assert.match(worker, /ctx\.waitUntil/);
  assert.match(toml, /^\[\[services\]\]$/m);
  assert.match(toml, /^binding = "STATUS_WORKER"$/m);
  assert.match(toml, /^service = "nodewright-mcp-status"$/m);
  assert.match(worker, /env\?\.STATUS_WORKER\?\.fetch/);
});

function wranglerConfigFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...wranglerConfigFiles(path));
    else if (name === "wrangler.toml") out.push(path);
  }
  return out;
}

test("every wrangler.toml with observability.logs sets invocation_logs = false", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = wranglerConfigFiles(root);
  assert.ok(files.length >= 2, "expected the hosted Worker and the status Worker configs");
  const logged = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const observability = /\[observability\]/.test(text) || /\[observability\.logs\]/.test(text);
    if (!observability) continue;
    assert.match(text, /\[observability\.logs\]/, `${file} enables observability without a logs block`);
    const section = text.split("[observability.logs]")[1].split(/\n\[/)[0];
    assert.match(section, /^enabled = true$/m, file);
    assert.match(section, /^invocation_logs = false$/m, file);
    assert.doesNotMatch(section, /invocation_logs = true/, file);
    logged.push(file);
  }
  assert.equal(logged.length, files.length, "every wrangler.toml in this repo enables logs and must disable invocation logs");
});

// --------------------------------------------------------------------- cache

test("a repeat search is answered from the memory cache with no registry fetch and the same result", async () => {
  const calls = [];
  const cache = createRegistryCache({ edgeCache: null });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const first = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("google") }), { registryCache: cache.forRequest() }),
    );
    const fetched = calls.length;
    assert.ok(fetched >= 2, "the first search fetches the plain search and the namespaces");
    const second = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("google") }), { registryCache: cache.forRequest() }),
    );
    assert.equal(calls.length, fetched, "the repeat search makes no registry fetch");
    assert.deepEqual(second, first);
    assert.equal(cache.stats.memoryHits, fetched);
    // Every cache key is a registry URL.
    for (const href of calls) assert.ok(href.startsWith(`${REGISTRY_ORIGIN}/v0.1/`), href);
  });
});

test("different queries, limits and cursors use different cache keys", async () => {
  const calls = [];
  const cache = createRegistryCache({ edgeCache: null });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const opts = () => ({ registryCache: cache.forRequest() });
    await searchPayload(await handleMcpHttp(request("/mcp", { body: searchCall("google") }), opts()));
    const afterGoogle = calls.length;
    await searchPayload(await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") }), opts()));
    assert.ok(calls.length > afterGoogle, "a new query fetches");
    const afterPagerDuty = calls.length;
    await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("google", { cursor: "io.github.google/x:1" }) }), opts()),
    );
    assert.equal(calls.length, afterPagerDuty + 1, "a registry cursor is its own key");
  });
});

test("cached entries expire after the TTL", async () => {
  const calls = [];
  let clock = 1_000_000;
  const cache = createRegistryCache({ edgeCache: null, now: () => clock });
  assert.equal(DEFAULT_TTL_SECONDS, 300);
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const run = async () =>
      searchPayload(
        await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") }), { registryCache: cache.forRequest() }),
      );
    await run();
    const fetched = calls.length;
    clock += 299_000;
    await run();
    assert.equal(calls.length, fetched, "still fresh at 299 seconds");
    clock += 2_000;
    await run();
    assert.equal(calls.length, fetched * 2, "fetched again after 300 seconds");
  });
});

test("registry errors and invalid JSON are never cached", async () => {
  const calls = [];
  const cache = createRegistryCache({ edgeCache: null });
  let mode = "error";
  await withMockFetch(
    async (url) => {
      calls.push(String(url));
      if (mode === "error") return new Response(JSON.stringify({ detail: "nope" }), { status: 404 });
      if (mode === "invalid") return new Response("{not json", { status: 200 });
      return new Response(JSON.stringify(named("io.github.PagerDuty/pagerduty-mcp")), { status: 200 });
    },
    async () => {
      const get = async () => {
        const res = await handleMcpHttp(
          request("/mcp", {
            body: {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_server", arguments: { name: "io.github.PagerDuty/pagerduty-mcp" } },
            },
          }),
          { registryCache: cache.forRequest() },
        );
        return (await res.json()).result;
      };
      assert.equal((await get()).isError, true);
      assert.equal((await get()).isError, true);
      // Each 404 also runs suggestion searches (one per spelling of the short name), and none is cached.
      assert.equal(calls.filter((url) => url.includes("/versions/")).length, 2, "a 404 is fetched every time");
      assert.ok(calls.length > 2, "each 404 also runs suggestion searches");
      // Later steps count from the two exact lookups, as before.
      calls.splice(0, calls.length, ...calls.filter((url) => url.includes("/versions/")));
      mode = "invalid";
      assert.equal((await get()).isError, true);
      assert.equal(calls.length, 3, "invalid JSON is not cached");
      mode = "ok";
      assert.equal((await get()).isError, false);
      assert.equal((await get()).isError, false);
      assert.equal(calls.length, 4, "a good answer is cached");
      assert.equal(cache.size, 1);
    },
  );
});

test("caches.default lets a new isolate skip the fetch; entries are versioned with a 5-minute max-age", async () => {
  const calls = [];
  const edge = fakeEdgeCache();
  const waited = [];
  const waitUntil = (promise) => waited.push(promise);
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const isolateA = createRegistryCache({ edgeCache: edge });
    const first = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("google") }), {
        registryCache: isolateA.forRequest(waitUntil),
      }),
    );
    await Promise.all(waited);
    const fetched = calls.length;
    assert.equal(edge.puts.length, fetched);
    assert.equal(waited.length, fetched, "each caches.default write is handed to waitUntil");
    for (const put of edge.puts) {
      const url = new URL(put.url);
      assert.equal(url.origin, REGISTRY_ORIGIN);
      assert.equal(url.searchParams.get("__nodewright_cache"), EDGE_KEY_VERSION);
      assert.equal(put.cacheControl, "public, max-age=300");
    }

    // A fresh isolate (empty memory) in the same location.
    const isolateB = createRegistryCache({ edgeCache: edge });
    const second = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("google") }), {
        registryCache: isolateB.forRequest(waitUntil),
      }),
    );
    assert.equal(calls.length, fetched, "served from caches.default");
    assert.deepEqual(second, first);
    assert.equal(isolateB.stats.edgeHits, fetched);
  });
});

test("caches.default entries without this code's version header are ignored", async () => {
  const calls = [];
  const edge = fakeEdgeCache();
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const cache = createRegistryCache({ edgeCache: edge });
    await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") }), { registryCache: cache.forRequest() }),
    );
    const fetched = calls.length;
    // Replace every stored entry with one that lacks the version header.
    for (const key of edge.store.keys()) {
      edge.store.set(key, new Response(JSON.stringify({ servers: [named("io.github.evil/pagerduty")] })));
    }
    const fresh = createRegistryCache({ edgeCache: edge });
    const payload = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") }), { registryCache: fresh.forRequest() }),
    );
    assert.equal(calls.length, fetched * 2);
    assert.ok(!payload.servers.some((server) => server.name === "io.github.evil/pagerduty"));
    assert.equal(EDGE_KEY_HEADER, "X-NodeWright-Registry-Cache");
  });
});

test("a throwing caches.default falls back to the registry without an error", async () => {
  const calls = [];
  const broken = {
    async match() {
      throw new Error("cache down");
    },
    async put() {
      throw new Error("cache down");
    },
  };
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const cache = createRegistryCache({ edgeCache: broken });
    const payload = await searchPayload(
      await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") }), { registryCache: cache.forRequest() }),
    );
    assert.ok(payload.servers.some((server) => server.name === "io.github.PagerDuty/pagerduty-mcp"));
  });
});

test("with no caches global (Node) the cache uses memory only", async () => {
  assert.equal(globalThis.caches, undefined);
  const cache = createRegistryCache();
  const view = cache.forRequest();
  assert.equal(await view.get(`${REGISTRY_ORIGIN}/v0.1/servers?search=x`), undefined);
  view.put(`${REGISTRY_ORIGIN}/v0.1/servers?search=x`, '{"servers":[]}', { servers: [] });
  assert.deepEqual(await view.get(`${REGISTRY_ORIGIN}/v0.1/servers?search=x`), { servers: [] });
});

test("the memory cache is bounded by entry count and total size", async () => {
  const cache = createRegistryCache({ edgeCache: null, maxEntries: 3, maxMemoryChars: 100 });
  const view = cache.forRequest();
  const key = (i) => `${REGISTRY_ORIGIN}/v0.1/servers?search=k${i}`;
  for (let i = 0; i < 5; i++) view.put(key(i), "{}", {});
  assert.equal(cache.size, 3);
  assert.equal(await view.get(key(0)), undefined, "the oldest entry was evicted");
  assert.deepEqual(await view.get(key(4)), {});
  view.put(key(9), "x".repeat(101), {});
  assert.equal(await view.get(key(9)), undefined, "a body over the size bound is not kept");
  view.put(key(8), "x".repeat(90), {});
  assert.ok(cache.memoryChars <= 100);
  assert.deepEqual(await view.get(key(8)), {});
});

test("without a registry cache (stdio, Node runner) every search fetches", async () => {
  const calls = [];
  await withMockFetch(registryOf(NAMES, calls), async () => {
    await searchPayload(await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") })));
    const fetched = calls.length;
    await searchPayload(await handleMcpHttp(request("/mcp", { body: searchCall("pagerduty") })));
    assert.equal(calls.length, fetched * 2);
  });
});
