// The Worker's finished-result cache for search_servers (lib/core.mjs
// searchServers with options.resultCache; remote/registry-cache.mjs
// createSearchResultCache). A hit skips the registry fetches and the parsing
// of their pages. Without the option (stdio, Node runner) nothing changes.

import assert from "node:assert/strict";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";
import { getPackageVersion, searchResultKey, setPackageVersion } from "../lib/core.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import {
  DEFAULT_MAX_RESULT_ENTRIES,
  EDGE_KEY_HEADER,
  SEARCH_RESULT_EDGE_PATH,
  SEARCH_RESULT_EDGE_TAG,
  createRegistryCache,
  createSearchResultCache,
} from "../remote/registry-cache.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";

function named(name) {
  return {
    server: { name, version: "1.0.0", title: name, description: `${name} server`, packages: [], remotes: [] },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

const NAMES = [
  "io.github.google/gemini-mcp",
  "com.googleapis.run/mcp",
  ...Array.from({ length: 30 }, (_, i) => `io.github.user${i}/google-tool-${i}`),
  "io.github.PagerDuty/pagerduty-mcp",
  "io.github.someone/pagerduty-tools",
];

// Answers like the registry (case-insensitive substring match on the name) and
// counts the requests it gets.
function registryOf(names, calls) {
  return async (url) => {
    const parsed = new URL(String(url));
    if (parsed.origin === "https://mcp.nodewright.com") {
      return new Response("unavailable", { status: 503 });
    }
    assert.equal(parsed.origin, REGISTRY_ORIGIN);
    calls.push(parsed.href);
    const search = (parsed.searchParams.get("search") ?? "").toLowerCase();
    const hits = names.filter((name) => name.toLowerCase().includes(search));
    return new Response(JSON.stringify({ servers: hits.map(named), metadata: { count: hits.length } }), { status: 200 });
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

function textOf(outcome) {
  return outcome.result.content[0].text;
}

function payload(outcome) {
  assert.equal(outcome.result.isError, false, textOf(outcome));
  return JSON.parse(textOf(outcome).slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

function search(args, cache) {
  return executeToolCall("search_servers", args, cache ? { resultCache: cache.forRequest() } : {});
}

// A stand-in for caches.default, keyed by request URL.
function fakeEdgeCache() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async match(req) {
      return store.get(req.url)?.clone();
    },
    async put(req, res) {
      assert.equal(req.method, "GET");
      puts.push({ url: req.url, cacheControl: res.headers.get("cache-control"), tag: res.headers.get(EDGE_KEY_HEADER) });
      store.set(req.url, res.clone());
    },
  };
}

test("a repeat search is a finished-result hit: no registry fetch and the same tool output", async () => {
  const calls = [];
  const cache = createSearchResultCache({ edgeCache: null });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const first = await search({ query: "google" }, cache);
    const fetched = calls.length;
    assert.ok(fetched >= 2);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.puts, 1);
    const second = await search({ query: "google" }, cache);
    assert.equal(calls.length, fetched, "the hit makes no registry fetch");
    assert.equal(textOf(second), textOf(first), "byte-identical tool output");
    assert.equal(cache.stats.memoryHits, 1);
    // And identical to a search with no cache at all.
    const plain = await search({ query: "google" });
    assert.equal(textOf(plain), textOf(first));
  });
});

test("a hit skips the registry cache too, so nothing is parsed again", async () => {
  const calls = [];
  const results = createSearchResultCache({ edgeCache: null });
  const registry = createRegistryCache({ edgeCache: null });
  const options = () => ({ resultCache: results.forRequest(), cache: registry.forRequest() });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    await executeToolCall("search_servers", { query: "google" }, options());
    const lookups = registry.stats.misses + registry.stats.memoryHits;
    await executeToolCall("search_servers", { query: "google" }, options());
    assert.equal(registry.stats.misses + registry.stats.memoryHits, lookups, "no registry cache lookup on a result hit");
  });
});

test("different query, limit or cursor gets its own entry; equivalent arguments share one", async () => {
  const calls = [];
  const cache = createSearchResultCache({ edgeCache: null });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const page1 = payload(await search({ query: "google" }, cache));
    const misses = () => cache.stats.misses;
    assert.equal(misses(), 1);

    // Same normalized arguments: default limit, explicit 10, "10", padded query, empty cursor.
    for (const args of [
      { query: "google", limit: 10 },
      { query: "google", limit: "10" },
      { query: "  google  " },
      { query: "google", cursor: "" },
      { query: "google", cursor: null },
    ]) {
      await search(args, cache);
    }
    assert.equal(misses(), 1, "all served by the first entry");

    await search({ query: "pagerduty" }, cache);
    assert.equal(misses(), 2, "another query");
    const limit11 = payload(await search({ query: "google", limit: 11 }, cache));
    assert.equal(misses(), 3, "another limit");
    assert.equal(limit11.servers.length, 11);
    const page2 = payload(await search({ query: "google", cursor: page1.nextCursor }, cache));
    assert.equal(misses(), 4, "another cursor");
    assert.notDeepEqual(page2.servers, page1.servers);
    await search({ query: "Google" }, cache);
    assert.equal(misses(), 5, "case is kept: it can change the spellings searched");
    assert.equal(cache.size, 5);
  });
});

test("the key is the normalized arguments plus a cache version and the package version", () => {
  const key = searchResultKey("google", 10, undefined);
  assert.equal(key, searchResultKey("google", 10, null));
  assert.notEqual(key, searchResultKey("google", 11, undefined));
  assert.notEqual(key, searchResultKey("google", 10, "ranked:10"));
  assert.notEqual(key, searchResultKey("googl", 10, undefined));
  const parsed = JSON.parse(key);
  assert.equal(parsed[0], "search_servers");
  assert.equal(parsed[1], "3");
  assert.equal(parsed[2], getPackageVersion());
  const original = getPackageVersion();
  setPackageVersion("9.9.9");
  try {
    assert.notEqual(searchResultKey("google", 10, undefined), key, "a release never reads another version's entries");
  } finally {
    setPackageVersion(original);
  }
  assert.equal(searchResultKey("google", 10, undefined), key);
});

test("finished results expire after 5 minutes", async () => {
  const calls = [];
  let clock = 0;
  const cache = createSearchResultCache({ edgeCache: null, now: () => clock });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    await search({ query: "pagerduty" }, cache);
    const fetched = calls.length;
    clock += 299_000;
    await search({ query: "pagerduty" }, cache);
    assert.equal(calls.length, fetched);
    clock += 2_000;
    await search({ query: "pagerduty" }, cache);
    assert.equal(calls.length, fetched * 2);
  });
});

test("registry errors and input errors are never cached", async () => {
  const calls = [];
  const cache = createSearchResultCache({ edgeCache: null });
  let failing = true;
  const ok = registryOf(NAMES, calls);
  await withMockFetch(
    async (url) => {
      if (!failing) return ok(url);
      calls.push(String(url));
      return new Response(JSON.stringify({ detail: "bad request" }), { status: 400 });
    },
    async () => {
      const failed = await search({ query: "pagerduty" }, cache);
      assert.equal(failed.result.isError, true);
      assert.equal(cache.stats.puts, 0);
      assert.equal(cache.size, 0);

      const before = cache.stats.misses;
      for (const args of [{ query: "ab" }, { query: "pagerduty", limit: 0 }, { query: "pagerduty", cursor: "seen:!!" }]) {
        const outcome = await search(args, cache);
        assert.equal(outcome.result.isError, true, JSON.stringify(args));
      }
      assert.equal(cache.stats.misses, before, "input is validated before the cache is consulted");
      assert.equal(cache.size, 0);

      failing = false;
      const good = await search({ query: "pagerduty" }, cache);
      assert.equal(good.result.isError, false);
      assert.equal(cache.size, 1, "the first good answer is cached");
    },
  );
});

test("a throwing result cache falls back to a normal search", async () => {
  const calls = [];
  const broken = {
    async get() {
      throw new Error("cache down");
    },
    put() {
      throw new Error("cache down");
    },
  };
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const outcome = await executeToolCall("search_servers", { query: "pagerduty" }, { resultCache: broken });
    const plain = await executeToolCall("search_servers", { query: "pagerduty" });
    assert.equal(textOf(outcome), textOf(plain));
  });
});

test("caches.default shares finished results across isolates, under their own path and tag", async () => {
  const calls = [];
  const edge = fakeEdgeCache();
  const waited = [];
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const isolateA = createSearchResultCache({ edgeCache: edge });
    const first = await executeToolCall("search_servers", { query: "google" }, {
      resultCache: isolateA.forRequest((p) => waited.push(p)),
    });
    await Promise.all(waited);
    assert.equal(waited.length, 1, "the caches.default write goes to waitUntil");
    assert.equal(edge.puts.length, 1);
    const put = edge.puts[0];
    const url = new URL(put.url);
    assert.equal(url.origin, REGISTRY_ORIGIN);
    assert.equal(url.pathname, SEARCH_RESULT_EDGE_PATH);
    assert.equal(url.searchParams.get("k"), searchResultKey("google", 10, undefined));
    assert.equal(put.cacheControl, "public, max-age=300");
    assert.equal(put.tag, SEARCH_RESULT_EDGE_TAG);

    const fetched = calls.length;
    const isolateB = createSearchResultCache({ edgeCache: edge });
    const second = await executeToolCall("search_servers", { query: "google" }, { resultCache: isolateB.forRequest() });
    assert.equal(calls.length, fetched, "served from caches.default");
    assert.equal(textOf(second), textOf(first));
    assert.equal(isolateB.stats.edgeHits, 1);
  });
});

test("entries of one kind are never read as the other", async () => {
  const edge = fakeEdgeCache();
  const key = `${REGISTRY_ORIGIN}/v0.1/servers?search=x`;
  // A finished-result-tagged entry placed where the registry cache would look.
  const registryUrl = new URL(key);
  registryUrl.searchParams.set("__nodewright_cache", "v1");
  edge.store.set(
    registryUrl.href,
    new Response('{"servers":[]}', { headers: { [EDGE_KEY_HEADER]: SEARCH_RESULT_EDGE_TAG } }),
  );
  assert.equal(await createRegistryCache({ edgeCache: edge }).forRequest().get(key), undefined);
  // And a registry-tagged entry where the result cache would look.
  const resultUrl = new URL(SEARCH_RESULT_EDGE_PATH, REGISTRY_ORIGIN);
  resultUrl.searchParams.set("k", "some-key");
  edge.store.set(resultUrl.href, new Response('{"servers":[]}', { headers: { [EDGE_KEY_HEADER]: "v1" } }));
  assert.equal(await createSearchResultCache({ edgeCache: edge }).forRequest().get("some-key"), undefined);
});

test("a throwing caches.default falls back without an error", async () => {
  const calls = [];
  const broken = {
    async match() {
      throw new Error("down");
    },
    async put() {
      throw new Error("down");
    },
  };
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const cache = createSearchResultCache({ edgeCache: broken });
    const outcome = await search({ query: "pagerduty" }, cache);
    assert.equal(outcome.result.isError, false);
    const again = await search({ query: "pagerduty" }, cache);
    assert.equal(textOf(again), textOf(outcome), "still a memory hit");
    assert.equal(cache.stats.memoryHits, 1);
  });
});

test("the finished-result memory layer is bounded", async () => {
  assert.equal(DEFAULT_MAX_RESULT_ENTRIES, 256);
  const calls = [];
  const cache = createSearchResultCache({ edgeCache: null, maxEntries: 2 });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    for (const limit of [1, 2, 3]) await search({ query: "google", limit }, cache);
    assert.equal(cache.size, 2);
    const fetched = calls.length;
    await search({ query: "google", limit: 3 }, cache);
    assert.equal(calls.length, fetched, "the newest entry is kept");
    await search({ query: "google", limit: 1 }, cache);
    assert.ok(calls.length > fetched, "the oldest entry was evicted");
  });
  const tiny = createSearchResultCache({ edgeCache: null, maxMemoryChars: 10 });
  tiny.forRequest().put("k", "x".repeat(11), { big: true });
  assert.equal(tiny.size, 0, "a result over the size bound is not kept");
});

test("over HTTP the Worker option caches; without it (stdio, Node runner) every search fetches", async () => {
  const calls = [];
  const req = () =>
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_servers", arguments: { query: "pagerduty" } },
      }),
    });
  await withMockFetch(registryOf(NAMES, calls), async () => {
    const cache = createSearchResultCache({ edgeCache: null });
    const a = await (await handleMcpHttp(req(), { resultCache: cache.forRequest() })).text();
    const fetched = calls.length;
    const b = await (await handleMcpHttp(req(), { resultCache: cache.forRequest() })).text();
    assert.equal(calls.length, fetched);
    assert.equal(b, a);

    await handleMcpHttp(req());
    await handleMcpHttp(req());
    assert.equal(calls.length, fetched * 3, "no option, no cache");
  });
});
