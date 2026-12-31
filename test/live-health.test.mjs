// Live health, trust, and official fields on search_servers and get_server.
// Health comes from the public per-server status JSON, only for the servers in
// the answer. Failures must not break registry results, and every missing
// health says why. Example names and hosts are made up, except com.stripe.

import assert from "node:assert/strict";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";
import {
  CONCURRENCY,
  MAX_LOOKUPS,
  MAX_REQUESTS,
  STALE_OK_MS,
  healthFields,
  healthSummary,
  loadHealth,
  parseServerStatus,
  resetStatusCache,
  statusSlugOf,
} from "../lib/status-index.mjs";
import {
  endpointMatchesPublisherDomain,
  hostMatchesDomain,
  vendorDomainOf,
} from "../lib/trust.mjs";
import { slugify } from "../status/src/slug.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";
const STATUS_ORIGIN = "https://mcp.nodewright.com";
const CHECKED_AT = "2026-12-27T02:00:00.000Z";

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

function endpoint(extra = {}) {
  return {
    url: "https://mcp.example.test/mcp",
    transport: "streamable-http",
    state: "up",
    authHint: "open",
    httpStatus: 200,
    latencyMs: 12,
    lastCheckedAt: CHECKED_AT,
    failure_reason: null,
    latency_ms: 12,
    uptime_7d: 99.5,
    uptime_30d: 98,
    ...extra,
  };
}

// The shape of /status/api/<slug>.json (status/src/routes.mjs).
function serverJson(name, { state = "up", failure_reason = null, remotes = [endpoint()] } = {}) {
  return { notice: "x", name, slug: slugify(name), state, failure_reason, remotes, url: `${STATUS_ORIGIN}/status/${slugify(name)}` };
}

const notFound = () => jsonResponse({ error: "not_found" }, 404);
const release = (name) => ({ name, remotes: [{ type: "sse", url: "https://mcp.example.test/sse" }] });
const names = (n) => Array.from({ length: n }, (_, i) => `com.example/tool-${String(i).padStart(3, "0")}`);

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

// status: slug -> body, or a handler (url, init) => Response.
function mockWorld({ items = [], status = {} }) {
  const byName = new Map(items.map((item) => [item.server.name, item]));
  const statusCalls = [];
  const mock = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.origin === STATUS_ORIGIN) {
      statusCalls.push(parsed.pathname);
      assert.equal(init.redirect, "manual");
      if (typeof status === "function") return status(parsed, init);
      const body = status[/^\/status\/api\/(.+)\.json$/.exec(parsed.pathname)[1]];
      return body ? jsonResponse(body) : notFound();
    }
    assert.equal(parsed.origin, REGISTRY_ORIGIN);
    if (parsed.pathname.includes("/versions/")) {
      const item = byName.get(decodeURIComponent(parsed.pathname.split("/servers/")[1].split("/versions/")[0]));
      return item ? jsonResponse(item) : jsonResponse({ detail: "not found" }, 404);
    }
    const search = (parsed.searchParams.get("search") ?? "").toLowerCase();
    const hits = items.filter((item) => item.server.name.toLowerCase().includes(search));
    return jsonResponse({ servers: hits, metadata: { count: hits.length } });
  };
  return { mock, statusCalls };
}

const reasonOf = (results, name) => results.get(name).reason;

test.beforeEach(() => {
  resetStatusCache();
});

test("search_servers and get_server look up only the servers in the answer, through statusFetch when given", async () => {
  const items = [
    registryItem("com.stripe/mcp", { url: "https://mcp.stripe.com/mcp", updatedAt: "2026-03-04T05:06:07Z" }),
    registryItem("io.github.example/flaky-pay", { url: "https://pay.example.test/mcp" }),
    registryItem("com.example/unrelated"),
  ];
  const { mock, statusCalls } = mockWorld({
    items,
    status: {
      "com-stripe--mcp": serverJson("com.stripe/mcp", { remotes: [endpoint({ latency_ms: 9, authHint: "oauth" })] }),
      "io-github-example--flaky-pay": serverJson("io.github.example/flaky-pay", {
        state: "down",
        failure_reason: "HTTP 5xx",
        remotes: [endpoint({ state: "down", failure_reason: "HTTP 5xx", uptime_7d: 12 })],
      }),
    },
  });
  await withMockFetch(async (url, init) => {
    assert.notEqual(new URL(String(url)).origin, STATUS_ORIGIN, "global fetch must not read status when statusFetch is given");
    return mock(url, init);
  }, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "pay" }, { statusFetch: mock }));
    assert.deepEqual(statusCalls, ["/status/api/io-github-example--flaky-pay.json"]);
    assert.deepEqual(search.servers[0].health, {
      status: "down",
      uptime_7d: 12,
      uptime_30d: 98,
      latency_ms: 12,
      last_checked: CHECKED_AT,
      failure_reason: "HTTP 5xx",
      breaking_change: null,
      auth_hint: "open",
      endpoint_count: 1,
    });
    assert.equal("healthUnavailable" in search.servers[0], false);
    assert.match(search.healthSummary, /1 down, 0 degraded, 1 of 1.*io\.github\.example\/flaky-pay: down, HTTP 5xx/);

    const one = payload(await executeToolCall("get_server", { name: "com.stripe/mcp" }, { statusFetch: mock }));
    assert.equal(one.health.status, "up");
    assert.equal(one.health.latency_ms, 9);
    assert.equal(one.health.auth_hint, "oauth");
  });
  await withMockFetch(mock, async () => {
    resetStatusCache();
    const one = payload(await executeToolCall("get_server", { name: "com.stripe/mcp" }));
    assert.equal(one.health.status, "up", "without statusFetch, global fetch is used");
  });
});

test("one slow or failing lookup does not drop the health of the others", async () => {
  const items = ["good", "slow", "broken", "absent"].map((n) => registryItem(`com.example/widget-${n}`));
  items.push(registryItem("com.example/widget-local", { remotes: [] }));
  const { mock, statusCalls } = mockWorld({
    items,
    status: (url) => {
      if (url.pathname.includes("slow")) return new Promise(() => {});
      if (url.pathname.includes("broken")) return jsonResponse({ error: "x" }, 502);
      if (url.pathname.includes("absent")) return notFound();
      return jsonResponse(serverJson("com.example/widget-good"));
    },
  });
  await withMockFetch(mock, async () => {
    const started = Date.now();
    const search = payload(await executeToolCall("search_servers", { query: "widget" }));
    assert.ok(Date.now() - started < 4000, "a hanging lookup must time out");
    const by = Object.fromEntries(search.servers.map((s) => [s.name.split("widget-")[1], s]));
    assert.equal(by.good.health.status, "up");
    for (const [key, reason] of [["slow", "timed_out"], ["broken", "status_unavailable"], ["absent", "not_tracked"], ["local", "no_remote_endpoint"]]) {
      assert.equal(by[key].health, null, key);
      assert.equal(by[key].healthUnavailable.reason, reason);
      assert.ok(by[key].healthUnavailable.message.length > 20);
    }
    assert.equal(statusCalls.length, 4, "a server with no remotes is not looked up");
    assert.match(search.healthSummary, /1 of 5 shown.*1 not tracked/);
  });
});

test("bad status answers fail open with a reason", async () => {
  const name = "com.example/widget";
  const big = "x".repeat(300_000);
  const cases = {
    "HTTP 429": () => jsonResponse({ error: "rate_limited" }, 429),
    "malformed JSON": () => new Response("{nope"),
    "wrong shape": () => jsonResponse({ servers: [] }),
    "no state": () => jsonResponse({ name }),
    "404 from something else": () => new Response("<html>", { status: 404 }),
    "too large": () => jsonResponse({ ...serverJson(name), big }),
    "network error": () => Promise.reject(new TypeError("fetch failed")),
    "redirect off origin": () => new Response(null, { status: 301, headers: { location: "https://evil.example.test/status/api/x.json" } }),
    "redirect off path": () => new Response(null, { status: 301, headers: { location: "/status/alerts" } }),
    "redirect with a query": () => new Response(null, { status: 301, headers: { location: "/status/api/x.json?y=1" } }),
    "redirect loop": () => new Response(null, { status: 301, headers: { location: "/status/api/com-example--widget.json" } }),
  };
  for (const [label, handler] of Object.entries(cases)) {
    resetStatusCache();
    const calls = [];
    const results = await loadHealth([release(name)], {
      statusFetch: async (url) => {
        calls.push(new URL(url).href);
        return handler();
      },
    });
    assert.equal(reasonOf(results, name), "status_unavailable", label);
    assert.ok(calls.every((href) => href.startsWith(`${STATUS_ORIGIN}/status/api/`)), label);
    assert.ok(calls.length <= 2, label);
  }
});

test("a renamed slug is followed once, and another server's page is never used", async () => {
  const { mock } = mockWorld({
    status: (url) => {
      const slug = url.pathname.slice("/status/api/".length, -".json".length);
      if (slug === "com-example--old") return new Response(null, { status: 301, headers: { location: "/status/api/com-example--new.json" } });
      if (slug === "com-example--new") return jsonResponse(serverJson("com.example/old"));
      if (slug === "com-example--same") return jsonResponse(serverJson("com-example/same"));
      if (slug === "com-example--same-2") return jsonResponse(serverJson("com.example/same", { state: "degraded" }));
      if (slug === "com-example--taken") return jsonResponse(serverJson("com-example/taken"));
      if (slug === "com-example--quiet") return jsonResponse({ name: "com.example/quiet", optedOut: true });
      return notFound();
    },
  });
  const results = await loadHealth(["old", "same", "taken", "quiet"].map((n) => release(`com.example/${n}`)), { statusFetch: mock });
  assert.equal(results.get("com.example/old").health.status, "up");
  assert.equal(results.get("com.example/same").health.status, "degraded", "the -2 slug holds the second of two names");
  assert.equal(reasonOf(results, "com.example/taken"), "name_mismatch");
  assert.equal(reasonOf(results, "com.example/quiet"), "opted_out");
});

test("lookups per answer, requests, and concurrency are bounded", async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const all = names(60);
  const statusFetch = async (url) => {
    calls += 1;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    return jsonResponse(serverJson(all.find((name) => new URL(url).pathname.includes(slugify(name)))));
  };
  const first = await loadHealth(all.map(release), { statusFetch });
  assert.equal(calls, MAX_LOOKUPS);
  assert.ok(peak <= CONCURRENCY, `peak ${peak}`);
  assert.equal([...first.values()].filter((r) => r.health).length, MAX_LOOKUPS);
  assert.equal(reasonOf(first, all[59]), "lookup_limit");
  await loadHealth(all.map(release), { statusFetch });
  assert.equal(calls, MAX_LOOKUPS * 2, "cached servers do not use up the next answer's lookups");

  resetStatusCache();
  calls = 0;
  await loadHealth(all.map(release), {
    statusFetch: async () => {
      calls += 1;
      return jsonResponse(serverJson("com.example/other"));
    },
  });
  assert.equal(calls, MAX_REQUESTS, "second tries share one request budget");
});

test("the shared deadline keeps finished lookups and does not cache the cut-off ones as failures", async () => {
  const all = names(CONCURRENCY + 2);
  let hang = true;
  const statusFetch = async (url) => {
    const name = all.find((n) => new URL(url).pathname.includes(slugify(n)));
    if (hang && name !== all[0]) return new Promise(() => {});
    return jsonResponse(serverJson(name));
  };
  const first = await loadHealth(all.map(release), { statusFetch, deadlineMs: 60 });
  assert.equal(first.get(all[0]).health.status, "up");
  for (const name of all.slice(1)) assert.equal(reasonOf(first, name), "timed_out");
  hang = false;
  const second = await loadHealth(all.map(release), { statusFetch });
  for (const name of all) assert.equal(second.get(name).health?.status, "up", name);
});

test("results are cached, and a failed refresh keeps recent good data", async () => {
  const name = "com.example/cached";
  let now = 1_000_000;
  let calls = 0;
  let broken = false;
  const load = async () => (await loadHealth([release(name)], {
    now: () => now,
    statusFetch: async () => {
      calls += 1;
      return broken ? jsonResponse({}, 503) : jsonResponse(serverJson(name));
    },
  })).get(name);
  assert.equal((await load()).health.status, "up");
  now += 60_000;
  await load();
  assert.equal(calls, 1, "a hit inside the TTL must not refetch");
  broken = true;
  now += 40_000;
  assert.equal((await load()).health.status, "up", "a failure must not replace good data");
  assert.equal(calls, 2);
  await load();
  assert.equal(calls, 2, "the failure is remembered briefly");
  now += STALE_OK_MS;
  assert.equal((await load()).reason, "status_unavailable", "old data is not shown forever");
  broken = false;
  now += 31_000;
  assert.equal((await load()).health.status, "up", "it recovers after the failure TTL");
});

test("a caller abort stops lookups and is not cached", async () => {
  const name = "com.example/cached";
  let calls = 0;
  const statusFetch = async () => {
    calls += 1;
    return jsonResponse(serverJson(name));
  };
  const aborted = AbortSignal.abort();
  assert.equal(reasonOf(await loadHealth([release(name)], { signal: aborted, statusFetch }), name), "cancelled");
  assert.equal(calls, 0);
  const controller = new AbortController();
  const pending = loadHealth([release(name)], { signal: controller.signal, statusFetch: () => new Promise(() => {}) });
  controller.abort();
  assert.equal(reasonOf(await pending, name), "cancelled");
  assert.equal((await loadHealth([release(name)], { statusFetch })).get(name).health.status, "up");
});

test("hanging bodies and cancels cannot stall a lookup", async () => {
  const name = "com.example/cached";
  const never = () => new Promise(() => {});
  const bytes = new TextEncoder().encode(JSON.stringify(serverJson(name)));
  const headers = new Headers();
  const cases = [
    ["timed_out", { ok: true, status: 200, headers, body: { getReader: () => ({ read: never, cancel: never }) } }],
    ["status_unavailable", { ok: false, status: 502, headers, body: { cancel: never } }],
    [undefined, { ok: true, status: 200, headers, body: { getReader() {
      const chunks = [{ done: false, value: bytes }, { done: true }];
      return { read: async () => chunks.shift(), cancel: never };
    } } }],
  ];
  for (const [reason, response] of cases) {
    resetStatusCache();
    const started = Date.now();
    const results = await loadHealth([release(name)], { timeoutMs: 100, statusFetch: async () => response });
    assert.equal(reasonOf(results, name), reason);
    assert.ok(Date.now() - started < 1000);
  }
});

test("several endpoints are listed, so one bad endpoint does not hide a working one", () => {
  const good = endpoint({ url: "https://a.example.test/mcp" });
  const bad = endpoint({ url: "https://a.example.test/sse", state: "down", failure_reason: "Timeout", uptime_7d: 3, latency_ms: null });
  const { result } = parseServerStatus(serverJson("com.example/two", { state: "degraded", remotes: [good, bad] }));
  assert.equal(result.health.status, "degraded");
  assert.equal(result.health.failure_reason, "Timeout");
  assert.equal(result.health.uptime_7d, 3, "all top-level numbers describe one endpoint");
  assert.equal(result.health.endpoint_count, 2);
  assert.deepEqual(result.health.endpoints.map((e) => [e.url, e.status]), [[good.url, "up"], [bad.url, "down"]]);
  assert.equal(parseServerStatus({ name: "com.example/x" }), null);
  assert.equal(parseServerStatus(serverJson("com.example/x", { state: "novel" })).result.health.status, "unknown");
});

test("the slug rule matches the status service", () => {
  for (const name of ["com.stripe/mcp", "io.github.Some_One/My.Tool", "a/b/c", "-x-/-y-", "", "Ünï/çode", `com.example/${"long-".repeat(60)}`]) {
    assert.equal(statusSlugOf(name), slugify(name), name);
  }
});

test("healthSummary does not claim 0 down when no shown server has live health", () => {
  const server = { name: "com.example/widget", ...healthFields(new Map([["com.example/widget", { reason: "timed_out" }]]), "com.example/widget") };
  const summary = healthSummary([server]);
  assert.equal(summary, "No live status for the servers shown: 1 status lookup timed out.");
  assert.doesNotMatch(summary, /0 down/);
});

test("trust fields say what they compare, and the old names stay as deprecated aliases", async () => {
  const items = [
    registryItem("app.wrapperhub/stripe", { url: "https://stripe.wrapperhub.app/mcp" }),
    registryItem("com.stripe/mcp", { url: "https://mcp.stripe.com/mcp", updatedAt: "2026-03-04T05:06:07Z" }),
  ];
  const { mock } = mockWorld({ items });
  await withMockFetch(mock, async () => {
    const search = payload(await executeToolCall("search_servers", { query: "stripe" }));
    const wrapper = search.servers.find((s) => s.name === "app.wrapperhub/stripe");
    assert.deepEqual(wrapper.trust, {
      endpoint_matches_publisher_domain: true,
      registry_entry_updated_at: "2026-01-02T00:00:00Z",
      official_vendor_domain_match: true,
      repo_last_updated: "2026-01-02T00:00:00Z",
    });
    assert.equal(wrapper.official, false);
    assert.equal(wrapper.officialStatus, "checked_not_official");
    assert.equal(search.servers[0].trust.registry_entry_updated_at, "2026-03-04T05:06:07Z");
    const one = payload(await executeToolCall("get_server", { name: "app.wrapperhub/stripe" }));
    for (const notes of [search.fieldNotes, one.fieldNotes]) {
      assert.match(notes.official_vendor_domain_match, /Deprecated alias.*does NOT mean official vendor/);
      assert.match(notes.repo_last_updated, /Deprecated alias.*no repository was read/);
      assert.match(notes.endpoint_matches_publisher_domain, /does not mean the publisher is the official vendor/);
    }
  });
});

test("official fields separate checked-and-not-official from not-listed", async () => {
  const items = [
    registryItem("com.stripe/mcp"),
    registryItem("com.stripe/demo"),
    registryItem("app.wrapperhub/stripe"),
    registryItem("com.starkit/starkit"),
  ];
  const { mock } = mockWorld({ items });
  await withMockFetch(mock, async () => {
    const statuses = (result) => Object.fromEntries(result.servers.map((s) => [s.name, s.officialStatus]));
    const listed = payload(await executeToolCall("search_servers", { query: "stripe" }));
    assert.equal(listed.officialFor, "stripe");
    assert.equal(listed.vendorListed, true);
    assert.deepEqual(statuses(listed), {
      "com.stripe/mcp": "official",
      "com.stripe/demo": "checked_not_official",
      "app.wrapperhub/stripe": "checked_not_official",
    });
    const unlisted = payload(await executeToolCall("search_servers", { query: "star kit" }));
    assert.equal(unlisted.officialFor, null, "an unlisted query is not a vendor");
    assert.equal(unlisted.vendorListed, false);
    assert.deepEqual(statuses(unlisted), { "com.starkit/starkit": "vendor_not_listed" });
    const other = payload(await executeToolCall("search_servers", { query: "com.stripe/mcp" }));
    assert.equal(other.servers[0].officialStatus, "vendor_not_listed");
    assert.deepEqual(other.servers[0].officialVendors, ["stripe"]);
    const browse = payload(await executeToolCall("search_servers", {}));
    assert.equal(browse.vendorListed, null);
    assert.equal(browse.servers[0].officialStatus, "not_checked");

    for (const [name, official, status, vendors] of [
      ["com.stripe/mcp", true, "official", ["stripe"]],
      ["com.stripe/demo", false, "checked_not_official", []],
      ["com.starkit/starkit", false, "namespace_not_listed", []],
    ]) {
      const one = payload(await executeToolCall("get_server", { name }));
      assert.deepEqual([one.official, one.officialStatus, one.officialVendors], [official, status, vendors], name);
      assert.ok(one.publisher);
    }
  });
});

test("an empty search says it matches names only and suggests one keyword", async () => {
  const { mock } = mockWorld({ items: [registryItem("com.example/widget")] });
  await withMockFetch(mock, async () => {
    const many = payload(await executeToolCall("search_servers", { query: "paint blue fences" }));
    assert.equal(many.count, 0);
    assert.match(many.hint, /server names only.*one keyword/);
    const single = payload(await executeToolCall("search_servers", { query: "moonbridge" }));
    assert.match(single.hint, /server names only/);
    assert.doesNotMatch(single.hint, /one keyword/);
    assert.equal("hint" in payload(await executeToolCall("search_servers", { query: "widget" })), false);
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
    endpointMatchesPublisherDomain("com.stripe/mcp", [{ url: "https://mcp.stripe.com/v1" }]),
    true,
  );
  assert.equal(
    endpointMatchesPublisherDomain("com.stripe/mcp", [{ url: "https://stripe.com/mcp" }]),
    true,
  );
  assert.equal(
    endpointMatchesPublisherDomain("com.stripe/mcp", [{ url: "https://evil-stripe.com/mcp" }]),
    false,
  );
  assert.equal(
    endpointMatchesPublisherDomain("com.stripe/mcp", [{ url: "https://stripe.com.evil.test/mcp" }]),
    false,
  );
});

test("public-suffix, malformed reverse-DNS, and http remotes do not match as vendor domains", () => {
  assert.equal(vendorDomainOf("io.github/foo"), null);
  assert.equal(vendorDomainOf("uk.co/foo"), null);
  assert.equal(vendorDomainOf("dev.workers/foo"), null);
  assert.equal(vendorDomainOf("app.vercel/foo"), null);
  assert.equal(vendorDomainOf("com..example/srv"), null);
  assert.equal(endpointMatchesPublisherDomain("io.github/foo", [{ url: "https://bar.github.io/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("uk.co/foo", [{ url: "https://anything.co.uk/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("dev.workers/foo", [{ url: "https://evil.workers.dev/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("app.vercel/foo", [{ url: "https://evil.vercel.app/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("com..example/srv", [{ url: "https://example.com/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("com.example/mcp", [{ url: "http://example.com/mcp" }]), false);
  assert.equal(endpointMatchesPublisherDomain("io.github.alice/foo", [{ url: "https://alice.github.io/mcp" }]), true);
  assert.equal(endpointMatchesPublisherDomain("io.github.alice/foo", [{ url: "https://api.alice.github.io/mcp" }]), true);
  assert.equal(endpointMatchesPublisherDomain("io.github.alice/foo", [{ url: "https://bar.github.io/mcp" }]), false);
});

test("bare ccTLD registry suffixes need a tenant label before they match", () => {
  assert.equal(vendorDomainOf("mx.com/widget"), null);
  assert.equal(endpointMatchesPublisherDomain("mx.com/widget", [{ url: "https://unrelated.com.mx/mcp" }]), false);
  assert.equal(vendorDomainOf("mx.com.acme/widget"), "acme.com.mx");
  assert.equal(endpointMatchesPublisherDomain("mx.com.acme/widget", [{ url: "https://acme.com.mx/mcp" }]), true);
  assert.equal(endpointMatchesPublisherDomain("mx.com.acme/widget", [{ url: "https://unrelated.com.mx/mcp" }]), false);
});
