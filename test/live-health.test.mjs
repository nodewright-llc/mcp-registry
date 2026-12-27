// Live health and trust signals on search_servers and get_server.
// Status data comes from the public summary API. Failures must not break
// registry results. Example names and hosts are made up.

import assert from "node:assert/strict";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";
import {
  PAGE_SIZE,
  healthFor,
  healthSummary,
  loadStatusIndex,
  parseSummaryPage,
  resetStatusIndexCache,
} from "../lib/status-index.mjs";
import {
  hostMatchesDomain,
  officialVendorDomainMatch,
  vendorDomainOf,
} from "../lib/trust.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";
const STATUS_ORIGIN = "https://mcp.nodewright.com";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function registryItem(name, extra = {}) {
  return {
    server: {
      name,
      version: extra.version ?? "1.0.0",
      title: extra.title ?? name,
      description: extra.description ?? `${name} server`,
      packages: [],
      remotes: extra.remotes ?? [{ type: "streamable-http", url: extra.url ?? "https://mcp.example.test/mcp" }],
      repository: { url: "https://example.test/repo", source: "github" },
    },
    _meta: {
      [OFFICIAL_META]: {
        status: "active",
        isLatest: true,
        publishedAt: extra.publishedAt ?? "2026-01-02T00:00:00Z",
        updatedAt: extra.updatedAt,
      },
    },
  };
}

function statusRow(name, extra = {}) {
  return {
    name,
    state: extra.state ?? "up",
    lastCheckedAt: extra.lastCheckedAt ?? "2026-12-27T02:00:00.000Z",
    uptime_7d: extra.uptime_7d ?? 99.5,
    uptime_30d: extra.uptime_30d ?? 98,
    latency_ms: extra.latency_ms ?? 12,
    failure_reason: extra.failure_reason ?? null,
    breaking_change: extra.breaking_change ?? false,
    official: extra.official ?? false,
    url: `https://mcp.nodewright.com/status/${name.replace("/", "--")}`,
  };
}

function payload(outcome) {
  const text = outcome.result.content[0].text;
  assert.equal(outcome.result.isError, false, text);
  assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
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

function mockWorld({ items, statusPages, statusHandler }) {
  const byName = new Map(items.map((item) => [item.server.name, item]));
  const statusCalls = [];
  const mock = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.origin === STATUS_ORIGIN) {
      statusCalls.push(parsed.href);
      if (statusHandler) return statusHandler(parsed, statusCalls.length);
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const pageSize = Number(parsed.searchParams.get("pageSize") ?? String(PAGE_SIZE));
      assert.equal(pageSize, PAGE_SIZE);
      const body = statusPages[page - 1];
      assert.ok(body, `missing status page ${page}`);
      return jsonResponse(body);
    }
    assert.equal(parsed.origin, REGISTRY_ORIGIN);
    if (parsed.pathname.includes("/versions/")) {
      const name = decodeURIComponent(parsed.pathname.split("/servers/")[1].split("/versions/")[0]);
      const item = byName.get(name);
      if (!item) return jsonResponse({ detail: "not found" }, 404);
      return jsonResponse(item);
    }
    const search = (parsed.searchParams.get("search") ?? "").toLowerCase();
    const hits = items.filter((item) => item.server.name.toLowerCase().includes(search));
    return jsonResponse({ servers: hits, metadata: { count: hits.length } });
  };
  return { mock, statusCalls };
}

function pageOf(rows, { page, total, nextPage }) {
  return {
    page,
    pageSize: PAGE_SIZE,
    total,
    nextPage,
    servers: rows,
  };
}

test.beforeEach(() => {
  resetStatusIndexCache();
});

test("search_servers and get_server use statusFetch instead of global fetch when it is provided", async () => {
  const items = [
    registryItem("com.stripe/mcp", {
      url: "https://mcp.stripe.com/mcp",
      updatedAt: "2026-03-04T05:06:07Z",
    }),
    registryItem("io.github.example/flaky-pay", {
      url: "https://pay.example.test/mcp",
    }),
  ];
  const { mock } = mockWorld({
    items,
    statusPages: [
      pageOf(
        [
          statusRow("com.stripe/mcp", { state: "up", latency_ms: 9 }),
          statusRow("io.github.example/flaky-pay", {
            state: "down",
            failure_reason: "HTTP 5xx",
            uptime_7d: 12,
            breaking_change: true,
          }),
        ],
        { page: 1, total: 2, nextPage: null },
      ),
    ],
  });
  const bindingCalls = [];
  const statusFetch = async (input, init) => {
    const href = String(input);
    const parsed = new URL(href);
    assert.equal(parsed.origin, STATUS_ORIGIN);
    assert.equal(parsed.pathname, "/status/api/summary.json");
    bindingCalls.push(href);
    return mock(input, init);
  };

  await withMockFetch(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.origin === STATUS_ORIGIN) {
      throw new Error("global fetch must not read the status summary when statusFetch is provided");
    }
    return mock(url);
  }, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "pay" }, { statusFetch }));
    const flaky = search.servers.find((server) => server.name === "io.github.example/flaky-pay");
    assert.ok(flaky, "search must still return the matching registry server");
    assert.deepEqual(flaky.health, {
      status: "down",
      uptime_7d: 12,
      uptime_30d: 98,
      latency_ms: 12,
      last_checked: "2026-12-27T02:00:00.000Z",
      failure_reason: "HTTP 5xx",
      breaking_change: true,
    });
    assert.match(search.healthSummary, /down/i);

    const one = payload(await executeToolCall("get_server", { name: "com.stripe/mcp" }, { statusFetch }));
    assert.equal(one.health.status, "up");
    assert.equal(one.health.uptime_7d, 99.5);
    assert.equal(one.health.uptime_30d, 98);
    assert.equal(one.health.latency_ms, 9);
    assert.equal(one.health.last_checked, "2026-12-27T02:00:00.000Z");
    assert.equal(one.health.failure_reason, null);
    assert.equal(one.health.breaking_change, false);
  });
  assert.ok(bindingCalls.length >= 1, "statusFetch must read the summary API");
});

test("search_servers and get_server attach live health, trust, and a health summary", async () => {
  const items = [
    registryItem("com.stripe/mcp", {
      url: "https://mcp.stripe.com/mcp",
      updatedAt: "2026-03-04T05:06:07Z",
    }),
    registryItem("io.github.example/flaky-pay", {
      url: "https://pay.example.test/mcp",
    }),
  ];
  const { mock } = mockWorld({
    items,
    statusPages: [
      pageOf(
        [
          statusRow("com.stripe/mcp", { state: "up", latency_ms: 9 }),
          statusRow("io.github.example/flaky-pay", {
            state: "down",
            failure_reason: "HTTP 5xx",
            uptime_7d: 12,
            breaking_change: true,
          }),
        ],
        { page: 1, total: 2, nextPage: null },
      ),
    ],
  });

  await withMockFetch(mock, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "pay" }));
    const flaky = search.servers.find((server) => server.name === "io.github.example/flaky-pay");
    assert.ok(flaky, "search must still return the matching registry server");
    assert.equal(flaky.status, "active");
    assert.deepEqual(flaky.health, {
      status: "down",
      uptime_7d: 12,
      uptime_30d: 98,
      latency_ms: 12,
      last_checked: "2026-12-27T02:00:00.000Z",
      failure_reason: "HTTP 5xx",
      breaking_change: true,
    });
    assert.equal(flaky.trust.official_vendor_domain_match, false);
    assert.equal(flaky.trust.repo_last_updated, "2026-01-02T00:00:00Z");
    assert.match(search.healthSummary, /down/i);
    assert.match(search.healthSummary, /HTTP 5xx/);
    assert.match(search.healthSummary, /io.github.example\/flaky-pay/);

    const stripeSearch = payload(await executeToolCall("search_servers", { query: "stripe" }));
    const stripe = stripeSearch.servers.find((server) => server.name === "com.stripe/mcp");
    assert.equal(stripe.health.status, "up");
    assert.equal(stripe.health.latency_ms, 9);
    assert.equal(stripe.trust.official_vendor_domain_match, true);
    assert.equal(stripe.trust.repo_last_updated, "2026-03-04T05:06:07Z");

    const one = payload(await executeToolCall("get_server", { name: "io.github.example/flaky-pay" }));
    assert.equal(one.health.status, "down");
    assert.equal(one.health.failure_reason, "HTTP 5xx");
    assert.equal(one.trust.repo_last_updated, "2026-01-02T00:00:00Z");
    assert.match(one.healthSummary, /down/);
    assert.match(one.healthSummary, /HTTP 5xx/);
  });
});

test("status summary pagination covers more than 500 tracked servers", async () => {
  const rows = Array.from({ length: 501 }, (_, i) =>
    statusRow(`io.github.example/tool-${String(i).padStart(3, "0")}`, {
      state: i === 500 ? "degraded" : "up",
      latency_ms: i,
    }),
  );
  const { mock, statusCalls } = mockWorld({
    items: [registryItem("io.github.example/tool-500")],
    statusPages: [
      pageOf(rows.slice(0, 500), { page: 1, total: 501, nextPage: 2 }),
      pageOf(rows.slice(500), { page: 2, total: 501, nextPage: null }),
    ],
  });

  await withMockFetch(mock, async () => {
    const one = payload(await executeToolCall("get_server", { name: "io.github.example/tool-500" }));
    assert.equal(one.health.status, "degraded");
    assert.equal(one.health.latency_ms, 500);
    assert.equal(statusCalls.length, 2);
    assert.match(statusCalls[0], /page=1/);
    assert.match(statusCalls[1], /page=2/);
  });
});

test("status index cache hits within TTL and refetches after expiry", async () => {
  let now = 1_000_000;
  let fetches = 0;
  const mock = async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, STATUS_ORIGIN);
    fetches += 1;
    return jsonResponse(pageOf([statusRow("com.example/cached")], { page: 1, total: 1, nextPage: null }));
  };

  await withMockFetch(mock, async () => {
    const first = await loadStatusIndex({ now: () => now, ttlMs: 90_000 });
    assert.equal(healthFor(first, "com.example/cached").status, "up");
    assert.equal(fetches, 1);

    now += 30_000;
    const hit = await loadStatusIndex({ now: () => now, ttlMs: 90_000 });
    assert.equal(healthFor(hit, "com.example/cached").status, "up");
    assert.equal(fetches, 1, "a hit inside the TTL must not refetch");

    now += 90_000;
    const expired = await loadStatusIndex({ now: () => now, ttlMs: 90_000 });
    assert.equal(healthFor(expired, "com.example/cached").status, "up");
    assert.equal(fetches, 2, "expiry must refetch the status index");
  });
});

test("HTTP 429, HTTP 502, malformed JSON, hanging body, and partial payloads do not fail search or get", async () => {
  const items = [registryItem("com.example/widget", { url: "https://mcp.example.test/widget" })];

  async function assertDegraded(statusHandler) {
    resetStatusIndexCache();
    const { mock } = mockWorld({ items, statusHandler });
    await withMockFetch(mock, async () => {
      const search = payload(await executeToolCall("search_servers", { query: "widget" }));
      assert.equal(search.servers.length, 1);
      assert.equal(search.servers[0].name, "com.example/widget");
      assert.equal(search.servers[0].health, null);
      assert.equal(search.healthSummary, "Live status unavailable.");
      const one = payload(await executeToolCall("get_server", { name: "com.example/widget" }));
      assert.equal(one.name, "com.example/widget");
      assert.equal(one.health, null);
      assert.equal(one.healthSummary, "Live status unavailable.");
    });
  }

  await assertDegraded(() => jsonResponse({ error: "slow down" }, 429));
  await assertDegraded(() => jsonResponse({ error: "bad gateway" }, 502));
  await assertDegraded(() => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } }));

  resetStatusIndexCache();
  const hanging = mockWorld({
    items,
    statusHandler: () =>
      new Response(
        new ReadableStream({
          start() {
            // Never enqueue or close: the body read must hit the timeout.
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const started = Date.now();
  await withMockFetch(hanging.mock, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "widget" }));
    assert.equal(search.servers[0].health, null);
    const one = payload(await executeToolCall("get_server", { name: "com.example/widget" }));
    assert.equal(one.health, null);
  });
  assert.ok(Date.now() - started < 8000, "a hanging status body must time out instead of stalling the tool");

  resetStatusIndexCache();
  const partial = mockWorld({
    items: [
      registryItem("com.example/widget"),
      registryItem("com.example/partial"),
    ],
    statusPages: [
      pageOf(
        [
          { name: "com.example/partial" },
          statusRow("com.example/widget", { state: "degraded", failure_reason: "Timeout" }),
          "not-a-row",
          { state: "down" },
        ],
        { page: 1, total: 4, nextPage: null },
      ),
    ],
  });
  await withMockFetch(partial.mock, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "example" }));
    const widget = search.servers.find((server) => server.name === "com.example/widget");
    const missing = search.servers.find((server) => server.name === "com.example/partial");
    assert.equal(widget.health.status, "degraded");
    assert.equal(widget.health.failure_reason, "Timeout");
    assert.equal(missing.health, null);
    const one = payload(await executeToolCall("get_server", { name: "com.example/widget" }));
    assert.equal(one.health.status, "degraded");
  });
});

test("vendor domain match accepts the domain and subdomains and rejects lookalikes", () => {
  assert.equal(vendorDomainOf("com.stripe/mcp"), "stripe.com");
  assert.equal(vendorDomainOf("io.github.alice/foo"), "alice.github.io");
  assert.equal(hostMatchesDomain("stripe.com", "stripe.com"), true);
  assert.equal(hostMatchesDomain("mcp.stripe.com", "stripe.com"), true);
  assert.equal(hostMatchesDomain("evil-stripe.com", "stripe.com"), false);
  assert.equal(hostMatchesDomain("stripe.com.evil.test", "stripe.com"), false);
  assert.equal(hostMatchesDomain("notstripe.com", "stripe.com"), false);

  assert.equal(
    officialVendorDomainMatch("com.stripe/mcp", [{ url: "https://mcp.stripe.com/v1" }]),
    true,
  );
  assert.equal(
    officialVendorDomainMatch("com.stripe/mcp", [{ url: "https://stripe.com/mcp" }]),
    true,
  );
  assert.equal(
    officialVendorDomainMatch("com.stripe/mcp", [{ url: "https://evil-stripe.com/mcp" }]),
    false,
  );
  assert.equal(
    officialVendorDomainMatch("com.stripe/mcp", [{ url: "https://stripe.com.evil.test/mcp" }]),
    false,
  );
});

test("public-suffix, malformed reverse-DNS, and http remotes do not match as vendor domains", () => {
  assert.equal(vendorDomainOf("io.github/foo"), null);
  assert.equal(vendorDomainOf("uk.co/foo"), null);
  assert.equal(vendorDomainOf("dev.workers/foo"), null);
  assert.equal(vendorDomainOf("app.vercel/foo"), null);
  assert.equal(vendorDomainOf("com..example/srv"), null);
  assert.equal(officialVendorDomainMatch("io.github/foo", [{ url: "https://bar.github.io/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("uk.co/foo", [{ url: "https://anything.co.uk/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("dev.workers/foo", [{ url: "https://evil.workers.dev/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("app.vercel/foo", [{ url: "https://evil.vercel.app/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("com..example/srv", [{ url: "https://example.com/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("com.example/mcp", [{ url: "http://example.com/mcp" }]), false);
  assert.equal(officialVendorDomainMatch("io.github.alice/foo", [{ url: "https://alice.github.io/mcp" }]), true);
  assert.equal(officialVendorDomainMatch("io.github.alice/foo", [{ url: "https://api.alice.github.io/mcp" }]), true);
  assert.equal(officialVendorDomainMatch("io.github.alice/foo", [{ url: "https://bar.github.io/mcp" }]), false);
});

test("bare ccTLD registry suffixes need a tenant label before they match", () => {
  assert.equal(vendorDomainOf("mx.com/widget"), null);
  assert.equal(officialVendorDomainMatch("mx.com/widget", [{ url: "https://unrelated.com.mx/mcp" }]), false);
  assert.equal(vendorDomainOf("mx.com.acme/widget"), "acme.com.mx");
  assert.equal(officialVendorDomainMatch("mx.com.acme/widget", [{ url: "https://acme.com.mx/mcp" }]), true);
  assert.equal(officialVendorDomainMatch("mx.com.acme/widget", [{ url: "https://unrelated.com.mx/mcp" }]), false);
});

test("caller abort returns null and does not poison the negative status cache", async () => {
  let fetches = 0;
  const mock = async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, STATUS_ORIGIN);
    fetches += 1;
    return jsonResponse(pageOf([statusRow("com.example/cached")], { page: 1, total: 1, nextPage: null }));
  };

  await withMockFetch(mock, async () => {
    const aborted = new AbortController();
    aborted.abort();
    const first = await loadStatusIndex({ signal: aborted.signal });
    assert.equal(first, null);
    assert.equal(fetches, 0, "a pre-aborted call must not fetch");

    const second = await loadStatusIndex();
    assert.equal(healthFor(second, "com.example/cached").status, "up");
    assert.equal(fetches, 1, "a normal call after abort must fetch");
  });

  resetStatusIndexCache();
  fetches = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const delayed = async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, STATUS_ORIGIN);
    fetches += 1;
    await gate;
    return jsonResponse(pageOf([statusRow("com.example/cached")], { page: 1, total: 1, nextPage: null }));
  };
  await withMockFetch(delayed, async () => {
    const controller = new AbortController();
    const pending = loadStatusIndex({ signal: controller.signal });
    controller.abort();
    assert.equal(await pending, null);
    release();
    const next = await loadStatusIndex();
    assert.equal(healthFor(next, "com.example/cached").status, "up");
    assert.ok(fetches >= 1, "status fetch still ran or retried after the aborted waiter");
  });
});

test("a repeated or non-advancing nextPage fails open instead of caching a partial index", async () => {
  const mock = async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, STATUS_ORIGIN);
    return jsonResponse(pageOf([statusRow("com.example/partial")], { page: 1, total: 2, nextPage: 1 }));
  };
  await withMockFetch(mock, async () => {
    const index = await loadStatusIndex();
    assert.equal(index, null);
  });
});

test("a non-integer nextPage fails open and does not cache a partial index", async () => {
  const mock = async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, STATUS_ORIGIN);
    return jsonResponse({
      page: 1,
      pageSize: PAGE_SIZE,
      total: 501,
      nextPage: "2",
      servers: [statusRow("com.example/partial")],
    });
  };
  await withMockFetch(mock, async () => {
    const first = await loadStatusIndex();
    assert.equal(first, null);
    const second = await loadStatusIndex();
    assert.equal(second, null, "a malformed nextPage must not cache a partial map as complete");
    assert.equal(healthFor(second, "com.example/partial"), null);
  });
});

test("a successful status body whose reader cancel never settles still returns promptly", async () => {
  const payloadText = JSON.stringify(pageOf([statusRow("com.example/cached")], { page: 1, total: 1, nextPage: null }));
  const bytes = new TextEncoder().encode(payloadText);
  const mock = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          cancel() {
            return new Promise(() => {});
          },
        };
      },
    },
  });
  await withMockFetch(mock, async () => {
    const started = Date.now();
    const index = await loadStatusIndex({ timeoutMs: 200 });
    assert.equal(healthFor(index, "com.example/cached").status, "up");
    assert.ok(Date.now() - started < 200, "a hanging reader cancel must not stall past the timeout");
  });
});

test("a 502 whose body cancel never settles still fails open promptly", async () => {
  const mock = async () => ({
    ok: false,
    status: 502,
    headers: new Headers(),
    body: {
      cancel() {
        return new Promise(() => {});
      },
    },
  });
  await withMockFetch(mock, async () => {
    const started = Date.now();
    const index = await loadStatusIndex({ timeoutMs: 10 });
    assert.equal(index, null);
    assert.ok(Date.now() - started < 200, "unread 502 cancel must not stall past the timeout");
  });
});

test("healthSummary does not claim 0 down when shown servers have no live health", () => {
  const summary = healthSummary(
    [{ name: "com.example/widget", health: null }],
    new Map(),
  );
  assert.equal(summary, "Live health data unavailable for the servers shown.");
  assert.doesNotMatch(summary, /0 down/);
});

test("parseSummaryPage keeps valid rows and drops incomplete ones", () => {
  const parsed = parseSummaryPage({
    servers: [statusRow("com.example/ok"), { name: "com.example/skip" }, null],
    nextPage: 2,
    total: 3,
  });
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].health.status, "up");
  assert.equal(parsed.nextPage, 2);
  assert.equal(parseSummaryPage({ nope: true }), null);
});
