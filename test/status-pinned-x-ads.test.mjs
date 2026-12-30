import test from "node:test";
import assert from "node:assert/strict";
import { discoverServers } from "../status/src/daily.mjs";
import { DUE_SQL, runProbeCycle } from "../status/src/scheduler.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { renderAbout, renderOverview } from "../status/src/pages.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-28T12:00:00.000Z");
const NAME = "x-ads-mcp-pinned";
const URL_X = "https://ads-api.x.com/mcp";
const LABEL = "Uptime only. Not in the official MCP Registry. Tool changes not tracked because sign-in is required.";
const empty = async () => ({ servers: [], metadata: {} });
const fresh = () => {
  const d = createFakeD1(sqlite);
  return d.db ?? d;
};
const run = (db, at = T0, fetchPage = empty) =>
  discoverServers(db, at, { fetchPage, pinnedXAds: true, ownServerLookup: async () => null });
const rows = (db, sql, ...args) => db.raw.prepare(sql).all(...args).map((r) => ({ ...r }));

test("pinned X Ads MCP is inserted once, due now, and reused by later registry discovery", { skip }, async () => {
  const db = fresh();
  await run(db);
  const servers = rows(db, "SELECT name, slug, title, official, vendor_keys, tier FROM servers");
  assert.deepEqual(servers, [{ name: NAME, slug: NAME, title: "X Ads MCP", official: 0, vendor_keys: "", tier: 3 }]);
  assert.deepEqual(rows(db, "SELECT server_name, url, transport, host, next_check_at FROM remotes"), [
    { server_name: NAME, url: URL_X, transport: "streamable-http", host: "ads-api.x.com", next_check_at: new Date(T0).toISOString() },
  ]);
  assert.equal(rows(db, DUE_SQL, new Date(T0).toISOString(), 100).length, 1);

  const later = new Date(T0 + 3600_000).toISOString();
  db.raw.prepare("UPDATE remotes SET next_check_at = ?").run(later);
  let served = false;
  const registered = async () => {
    if (served) return { servers: [], metadata: {} };
    served = true;
    return {
      servers: [{
        server: {
          name: "com.example/x-ads",
          title: "Example registered server",
          version: "1.0.0",
          remotes: [{ type: "streamable-http", url: URL_X + "/" }],
        },
        _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, updatedAt: later } },
      }],
      metadata: {},
    };
  };
  await run(db, T0 + 15 * 60_000, registered);
  await run(db, T0 + 30 * 60_000);
  assert.deepEqual(rows(db, "SELECT name FROM servers"), [{ name: NAME }]);
  assert.deepEqual(rows(db, "SELECT server_name, next_check_at FROM remotes"), [{ server_name: NAME, next_check_at: later }]);
});

test("pinned X Ads MCP is inserted even when the daily discovery limit is reached", { skip }, async () => {
  const db = fresh();
  db.raw.prepare("INSERT INTO meta (key, value) VALUES ('discover_day', '2026-12-28'), ('discover_day_count', '1000')").run();
  await run(db);
  assert.equal(rows(db, "SELECT name FROM servers WHERE name = ?", NAME).length, 1);
});

test("pinned X Ads MCP reuses an existing server that already tracks the same URL", { skip }, async () => {
  const db = fresh();
  const now = new Date(T0).toISOString();
  db.raw.prepare("INSERT INTO servers (name, slug, tier, added_at) VALUES ('com.example/existing', 'com-example--existing', 3, ?)").run(now);
  db.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('com.example/existing', ?, 'streamable-http', 'ads-api.x.com', ?)").run(URL_X, now);
  await run(db);
  // Baseline has no pinned server either; prove the feature exists in production discovery.
  const production = fresh();
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ servers: [], metadata: {} }), { headers: { "Content-Type": "application/json" } });
  try {
    await discoverServers(production, T0, { ownServerLookup: async () => null });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(rows(production, "SELECT name FROM servers WHERE name = ?", NAME).length, 1);
  assert.deepEqual(rows(db, "SELECT server_name FROM remotes"), [{ server_name: "com.example/existing" }]);
  assert.deepEqual(rows(db, "SELECT name FROM servers"), [{ name: "com.example/existing" }]);
});

test("pinned X Ads MCP shows its uptime-only label on detail and overview rows", { skip }, async () => {
  const db = fresh();
  await run(db);
  const res = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/" + NAME), { STATUS_DB: db }, null, { now: () => T0 });
  assert.equal(res.status, 200);
  const detail = await res.text();
  assert.match(detail, /X Ads MCP/);
  assert.ok(detail.includes(LABEL));
  assert.doesNotMatch(detail, /Publisher-supplied text from the official MCP Registry/);
  assert.ok(detail.includes("Added by NodeWright from X public documentation."));
  assert.ok(!detail.includes("check_server_health " + NAME));

  const pinned = { name: NAME, slug: NAME, title: "X Ads MCP", state: "down", lastChange: new Date(T0).toISOString(), breakingChange: true };
  const normal = { name: "com.example/mcp", slug: "com-example--mcp", title: "Example", state: "down", lastChange: new Date(T0).toISOString() };
  const html = renderOverview({ servers: [pinned, normal], nowMs: T0 }).html;
  const rendered = html.split("<tr>").slice(1).map((r) => r.split("</tbody>")[0]);
  const pinnedRows = rendered.filter((r) => r.includes('/status/' + NAME + '"'));
  assert.equal(pinnedRows.length, 3);
  for (const r of pinnedRows) assert.ok(r.includes(LABEL), r);
  for (const r of rendered.filter((r) => r.includes("/status/com-example--mcp"))) assert.ok(!r.includes(LABEL));
});

for (const responseStatus of [200, 401]) {
  test(`pinned X Ads MCP probe is uptime only and sends no credentials (HTTP ${responseStatus})`, { skip }, async () => {
    const db = fresh();
    await run(db);
    const { watchRemotes } = await import("../status/src/tool-watch.mjs");
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (input, init = {}) => {
      calls.push({ url: String(input), headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null });
      if (responseStatus === 401) return new Response("", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: "discover-1", result: { supportedVersions: ["2026-07-28"], tools: [] } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      await runProbeCycle(db, { now: () => T0, canaries: [], probe: watchRemotes });
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.equal(c.headers.has("authorization"), false);
      assert.equal(c.headers.has("cookie"), false);
      assert.notEqual(c.body?.method, "tools/list");
    }
    const remote = rows(db, "SELECT state, last_http_status, list_hash FROM remotes")[0];
    assert.equal(remote.last_http_status, responseStatus);
    assert.equal(remote.list_hash, null);
  });
}

function largestPinnedServers() {
  const servers = Array.from({ length: 1000 }, (_, i) => ({
    name: "com.v" + i + "/mcp",
    slug: "com-v" + i + "--mcp",
    title: "Vendor " + i,
    vendor_keys: i % 3 ? "" : ",stripe,",
    state: i % 7 ? "up" : "down",
    authHint: "oauth",
    lastChange: new Date(T0 - (i % 50) * 3600_000).toISOString(),
    indexable: true,
    remotes: [],
  }));
  Object.assign(servers[0], { name: NAME, slug: NAME, title: "X Ads MCP", state: "down", lastChange: new Date(T0).toISOString() });
  return servers;
}

test("pinned X Ads MCP keeps the largest overview within its existing size budget", () => {
  const html = renderOverview({ servers: largestPinnedServers(), nowMs: T0, breakingUnavailable: true }).html;
  assert.equal(html.split(LABEL).length - 1, 2);
  assert.ok(html.includes('<b data-count="breaking-7d">unavailable</b>'), "budget measures the unavailable counter");
  // The pinned labels, unavailable counter, status key, and compact groups fit within 37,500 bytes, with room for small additions.
  assert.ok(Buffer.byteLength(html) < 37_500, "overview " + Buffer.byteLength(html) + " bytes");
});


test("overview with 25 breaking servers, including the pinned server, stays within its size budget", () => {
  const servers = largestPinnedServers();
  for (const s of servers) s.breakingChange = true;
  const html = renderOverview({ servers, nowMs: T0, breakingUnavailable: true }).html;
  const start = html.indexOf("<h2>Breaking tool-list changes</h2>");
  assert.ok(start >= 0, "Breaking tool-list changes table is rendered");
  const section = html.slice(start, html.indexOf("</div>", start));
  const tables = section.split("<table>").slice(1);
  assert.equal(tables.length, 3);
  for (const table of tables) {
    assert.ok(table.startsWith("<thead><tr><th>Server</th><th>Status</th></tr></thead><tbody>"));
    assert.ok(table.endsWith("</tbody></table>"));
  }
  const rows = tables.flatMap((table) => table.split("<tbody>")[1].split("<tr>").slice(1));
  assert.deepEqual(rows.map((row) => row.match(/href="\/status\/([^"]+)"/)[1]), servers.slice(0, 25).map((s) => s.slug));
  assert.ok(rows[0].includes("/status/" + NAME + '"'), "pinned server is in the breaking table");
  assert.ok(html.includes('<b data-count="breaking-7d">unavailable</b>'), "budget measures the unavailable counter");
  const bytes = Buffer.byteLength(html);
  // The breaking-changes table shows up to 25 rows in three groups. With the status key, this fixture has a separate 40,500-byte limit.
  assert.ok(bytes < 40_500, "overview with 25 breaking servers: " + bytes + " bytes");
});

test("overview and About page distinguish the pinned server from registry entries", () => {
  const html = renderOverview({ servers: [{ name: NAME, slug: NAME, title: "X Ads MCP", state: "up" }], nowMs: T0 }).html;
  assert.match(html, /from the official MCP Registry and pinned entries/);
  const normal = renderOverview({ servers: [], nowMs: T0 }).html;
  assert.match(normal, /from the official MCP Registry, checked/);
  assert.match(renderAbout().html, /plus X Ads MCP, which NodeWright pinned from X public documentation for uptime checks only/);
});

async function probeMocked(db, respond) {
  const { watchRemotes } = await import("../status/src/tool-watch.mjs");
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    calls.push({
      url: String(input instanceof Request ? input.url : input),
      headers,
      credentials: init.credentials,
      body: init.body ? JSON.parse(init.body) : null,
    });
    return respond(init.body ? JSON.parse(init.body) : null);
  };
  try {
    await runProbeCycle(db, { now: () => T0, canaries: [], probe: watchRemotes });
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

function assertNoCredentialsOrTools(calls) {
  assert.ok(calls.length > 0);
  for (const c of calls) {
    assert.equal(new URL(c.url).hostname, "ads-api.x.com");
    assert.equal(new URL(c.url).username, "");
    assert.equal(new URL(c.url).password, "");
    for (const key of c.headers.keys()) {
      assert.doesNotMatch(key, /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token)$/i);
    }
    assert.equal(c.credentials, undefined);
    assert.notEqual(c.body?.method, "tools/list");
    assert.notEqual(c.headers.get("mcp-method"), "tools/list");
  }
}

function openMcpResponse(body) {
  const result = body?.method === "tools/list"
    ? { resultType: "complete", tools: [{ name: "example_tool", inputSchema: { type: "object" } }], ttlMs: 1000, cacheScope: "public" }
    : { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body?.id, result }), {
    headers: { "Content-Type": "application/json" },
  });
}

function seedOwner(db, name, url) {
  const now = new Date(T0).toISOString();
  db.raw.prepare("INSERT INTO servers (name, slug, tier, added_at) VALUES (?, ?, 3, ?)").run(name, name.replace(/W+/g, "-"), now);
  db.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)").run(name, url, new URL(url.trim()).hostname, now);
}

for (const url of [URL_X, URL_X + "/", "HTTPS://ADS-API.X.COM:443/mcp/", "https://ads-api.x.com/mcp#fragment"]) {
  test("reused owner of pinned X Ads URL is uptime only: " + url, { skip }, async () => {
    const db = fresh();
    seedOwner(db, "com.example/existing", url);
    await run(db);
    assert.deepEqual(rows(db, "SELECT server_name FROM remotes"), [{ server_name: "com.example/existing" }]);
    const calls = await probeMocked(db, openMcpResponse);
    assert.deepEqual(rows(db, "SELECT server_name, list_hash, tools_checked_at FROM remotes"), [
      { server_name: "com.example/existing", list_hash: null, tools_checked_at: null },
    ]);
    assertNoCredentialsOrTools(calls);
    const checks = rows(db, "SELECT list_hash FROM checks");
    assert.ok(checks.length > 0);
    for (const check of checks) assert.equal(check.list_hash, null);
  });
}

test("a different endpoint on the same host still tracks tools", { skip }, async () => {
  const db = fresh();
  seedOwner(db, "com.example/other", "https://ads-api.x.com/other");
  const calls = await probeMocked(db, openMcpResponse);
  assert.ok(calls.some((c) => c.body?.method === "tools/list"));
  assert.ok(rows(db, "SELECT list_hash FROM remotes")[0].list_hash);
});

const pinnedOutcomes = [
  { name: "HTTP 429", expected: "unknown", respond: () => new Response("", { status: 429 }) },
  { name: "HTTP 502", expected: "degraded", respond: () => new Response("", { status: 502 }) },
  { name: "timeout", expected: "degraded", respond: () => { throw new DOMException("The operation timed out", "TimeoutError"); } },
  { name: "HTTP 200 with ok false", expected: "unknown", respond: () => new Response(JSON.stringify({ ok: false }), { status: 200, headers: { "Content-Type": "application/json" } }) },
  { name: "HTTP 200 with non-JSON", expected: "unknown", respond: () => new Response("not json", { status: 200, headers: { "Content-Type": "text/plain" } }) },
];

for (const outcome of pinnedOutcomes) {
  test("pinned X Ads MCP maps " + outcome.name + " to " + outcome.expected + " without credentials or tools/list", { skip }, async () => {
    const db = fresh();
    await run(db);
    const calls = await probeMocked(db, outcome.respond);
    assertNoCredentialsOrTools(calls);
    assert.deepEqual(rows(db, "SELECT state, list_hash FROM remotes"), [{ state: outcome.expected, list_hash: null }]);
  });
}
