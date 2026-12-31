// The ranked search builds the full release (packages, remotes, capped text)
// only for the servers a page returns. These tests check that the pages are the
// same as labeling every server first: same servers, flags, order and cursors.

import assert from "node:assert/strict";
import test from "node:test";

import { OFFICIAL_NAMESPACES, UNTRUSTED_THIRD_PARTY_LABEL, capText, executeToolCall } from "../server.mjs";
import { UNAVAILABLE } from "../lib/status-index.mjs";
import { createRegistryCache } from "../remote/registry-cache.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const LONG = "Ünïcødé 👍 ".repeat(80); // over 500 code points, multi-byte

function item(name, i) {
  return {
    server: {
      name,
      version: `1.0.${i}`,
      title: `Title ${i}`,
      description: i % 3 === 0 ? LONG : `about ${name}`,
      packages: [{ registryType: "npm", identifier: `pkg-${i}`, version: "1.0.0", extra: "dropped", transport: { type: "stdio", junk: 1 } }],
      remotes: i % 2 ? [{ type: "streamable-http", url: `https://example.com/${i}`, headers: ["dropped"] }] : null,
      repository: { url: `https://example.com/r/${i}`, source: "github", id: "dropped" },
    },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

// ~250 names that contain "google": many publishers, mixed case, official
// Google namespaces, test/demo names under them, and look-alikes.
function googleNames() {
  const names = [];
  for (let i = 0; i < 200; i++) names.push(`io.github.user${i % 37}/Google-Tool-${String(i).padStart(3, "0")}`);
  names.push("io.github.google/gemini-mcp", "io.github.google/a-google-demo", "io.github.google/Zeta-google");
  for (const ns of OFFICIAL_NAMESPACES.get("google").filter((n) => n.startsWith("com.googleapis."))) {
    names.push(`${ns}/mcp`);
  }
  names.push("com.googleapis.evil/mcp", "io.github.Google/not-exact", "io.github.googlee/lookalike-google");
  names.push("ai.example/GOOGLE-upper", "ai.example/google-sample-server", "io.github.zz/ÄÖ-google");
  return names;
}

const NAMES = googleNames();
const ITEMS = new Map(NAMES.map((name, i) => [name, item(name, i)]));

function registry(names, calls) {
  return async (url) => {
    const parsed = new URL(String(url));
    calls.push(parsed.search);
    const search = (parsed.searchParams.get("search") ?? "").toLowerCase();
    const limit = Number(parsed.searchParams.get("limit"));
    const cursor = parsed.searchParams.get("cursor");
    const hits = names.filter((name) => name.toLowerCase().includes(search)).sort();
    const start = cursor ? hits.indexOf(cursor) + 1 : 0;
    const page = hits.slice(start, start + limit);
    const next = start + limit < hits.length ? page[page.length - 1] : undefined;
    return new Response(
      JSON.stringify({ servers: page.map((name) => ITEMS.get(name)), metadata: { count: page.length, nextCursor: next } }),
      { status: 200 },
    );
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

function payload(outcome) {
  const text = outcome.result.content[0].text;
  assert.equal(outcome.result.isError, false, text);
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

// The release every server on a page must equal: what toRelease and
// labelOfficial build, written out independently here.
function expectedRelease(name) {
  const { server, _meta } = ITEMS.get(name);
  const meta = _meta[OFFICIAL_META];
  const namespace = name.slice(0, name.indexOf("/"));
  const official =
    OFFICIAL_NAMESPACES.get("google").includes(namespace) && !/(^|[^a-z0-9])(test|sample|demo|example|template)([^a-z0-9]|$)/i.test(name);
  return {
    name,
    version: server.version,
    title: server.title,
    description: capText(server.description),
    status: meta.status,
    isLatest: true,
    packages: server.packages.map((p) => ({
      registryType: p.registryType,
      identifier: p.identifier,
      version: p.version,
      transport: { type: p.transport.type },
    })),
    remotes: server.remotes ? server.remotes.map((r) => ({ type: r.type, url: r.url })) : null,
    repository: { url: server.repository.url, source: server.repository.source },
    publishedAt: meta.publishedAt,
    publisher: namespace.startsWith("io.github.")
      ? `github.com/${namespace.slice("io.github.".length)}`
      : namespace.split(".").reverse().join("."),
    official,
    officialStatus: official ? "official" : "checked_not_official",
    officialVendors: official ? ["google", "googlecloud"] : [],
    health: null,
    // This mock has no status data, and half the entries list no remotes.
    healthUnavailable: server.remotes
      ? { reason: "status_unavailable", message: UNAVAILABLE.status_unavailable.message }
      : { reason: "no_remote_endpoint", message: UNAVAILABLE.no_remote_endpoint.message },
    trust: {
      endpoint_matches_publisher_domain: false,
      registry_entry_updated_at: meta.publishedAt,
      official_vendor_domain_match: false,
      repo_last_updated: meta.publishedAt,
    },
  };
}

test("paging a broad search returns every server once, fully built, official first then by match and name", async () => {
  const calls = [];
  await withMockFetch(registry(NAMES, calls), async () => {
    const seen = [];
    const windowServers = [];
    const laterPages = [];
    let cursor;
    let pages = 0;
    do {
      const page = payload(await executeToolCall("search_servers", { query: "google", limit: 7, cursor }));
      for (const server of page.servers) assert.deepEqual(server, expectedRelease(server.name), server.name);
      seen.push(...page.servers);
      // Pages with a total come from the ranked window (the first plain pages
      // plus the namespace fetches); later pages are plain registry pages.
      if (page.total !== null) windowServers.push(...page.servers);
      else laterPages.push(page.servers);
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 100);

    const names = seen.map((server) => server.name);
    assert.equal(new Set(names).size, names.length, "no repeats");
    assert.ok(laterPages.length > 0, "the search pages past the ranked window");
    // Within each official flag: names after the slash that are "google", then
    // ones that hold "google" as a whole word, then the rest (com.googleapis.evil/mcp).
    const words = (name) => name.slice(name.indexOf("/") + 1).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const tier = (name) => (words(name).join("") === "google" ? 0 : words(name).includes("google") ? 1 : 2);
    const order = (servers) => [...servers].sort((a, b) => {
      if (a.official !== b.official) return a.official ? -1 : 1;
      if (tier(a.name) !== tier(b.name)) return tier(a.name) - tier(b.name);
      const x = a.name.toLowerCase();
      const y = b.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    }).map((server) => server.name);
    assert.deepEqual(windowServers.map((server) => server.name), order(windowServers), "window: official first, then by match, then by name");
    for (const page of laterPages) assert.deepEqual(page.map((server) => server.name), order(page), "each later page in the same order");
    for (const page of laterPages) for (const server of page) assert.equal(server.official, false, server.name);
    // Every Google-namespace server is found, and only exact namespaces are official.
    assert.ok(names.includes("com.googleapis.run/mcp"));
    assert.equal(seen.find((s) => s.name === "io.github.google/gemini-mcp").official, true);
    assert.equal(seen.find((s) => s.name === "io.github.google/a-google-demo").official, false);
    assert.equal(seen.find((s) => s.name === "com.googleapis.evil/mcp").official, false);
    assert.equal(seen.find((s) => s.name === "io.github.Google/not-exact").official, false);
    const longOne = seen.find((s) => s.description !== null && s.description.endsWith("…"));
    assert.equal(Array.from(longOne.description).length, 500);
  });
});

test("a search builds the full release only for the servers on the returned page", async () => {
  // Registry bodies come from a cache here, so their objects can count reads:
  // the full release reads server.packages, the ranking does not.
  let packageReads = 0;
  const counted = (name, i) => {
    const base = item(name, i);
    const packages = base.server.packages;
    Object.defineProperty(base.server, "packages", {
      get() {
        packageReads++;
        return packages;
      },
    });
    return base;
  };
  const bodies = new Map();
  const cache = {
    async get(key) {
      const url = new URL(key);
      if (!bodies.has(key)) {
        const search = url.searchParams.get("search").toLowerCase();
        const hits = NAMES.filter((name) => name.toLowerCase().includes(search)).sort().slice(0, 100);
        bodies.set(key, { servers: hits.map(counted), metadata: { count: hits.length } });
      }
      return bodies.get(key);
    },
    put() {},
  };
  await withMockFetch(
    async () => {
      throw new Error("no network: every body comes from the cache");
    },
    async () => {
      const page = payload(await executeToolCall("search_servers", { query: "google", limit: 5 }, { cache }));
      assert.equal(page.servers.length, 5);
      assert.ok(page.total >= 100, `ranked ${page.total} servers`);
      assert.equal(packageReads, 5, "only the 5 returned servers were fully built");
    },
  );
});

test("the memory cache returns the same pages as fetching every time", async () => {
  const calls = [];
  await withMockFetch(registry(NAMES, calls), async () => {
    const plain = payload(await executeToolCall("search_servers", { query: "google", limit: 30 }));
    const cache = createRegistryCache({ edgeCache: null });
    const cold = payload(await executeToolCall("search_servers", { query: "google", limit: 30 }, { cache: cache.forRequest() }));
    const warm = payload(await executeToolCall("search_servers", { query: "google", limit: 30 }, { cache: cache.forRequest() }));
    assert.deepEqual(cold, plain);
    assert.deepEqual(warm, plain);
    const next = payload(
      await executeToolCall("search_servers", { query: "google", limit: 30, cursor: plain.nextCursor }, { cache: cache.forRequest() }),
    );
    const nextPlain = payload(await executeToolCall("search_servers", { query: "google", limit: 30, cursor: plain.nextCursor }));
    assert.deepEqual(next, nextPlain);
  });
});

test("short strings skip the code point count and long ones are still capped by code points", () => {
  assert.equal(capText("é".repeat(500)), "é".repeat(500));
  // 300 emoji: 600 UTF-16 units but only 300 code points, so not capped.
  const emoji = "👍".repeat(300);
  assert.equal(capText(emoji), emoji);
  const many = "👍".repeat(501);
  assert.equal(capText(many), `${"👍".repeat(499)}…`);
});

test("a registry body split inside multi-byte characters decodes the same", async () => {
  const body = JSON.stringify({ ...item("io.github.google/gemini-mcp", 3), server: { ...item("io.github.google/gemini-mcp", 3).server, title: "Ünïcødé 👍 title" } });
  const bytes = new TextEncoder().encode(body);
  await withMockFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            // One byte per chunk, so every multi-byte character is split.
            for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
            controller.close();
          },
        }),
        { status: 200 },
      ),
    async () => {
      const outcome = await executeToolCall("get_server", { name: "io.github.google/gemini-mcp" });
      const server = payload(outcome);
      assert.equal(server.title, "Ünïcødé 👍 title");
      assert.equal(server.description, capText(LONG));
    },
  );
});
