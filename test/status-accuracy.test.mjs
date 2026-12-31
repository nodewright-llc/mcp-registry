// Status accuracy: which endpoint decides a server's headline, the planned
// 24 hour wait after repeated 403s, and sample sizes behind uptime. The JS rule
// (server page) and the SQL rule (summary.json, counters) are compared directly.

import assert from "node:assert/strict";
import test from "node:test";

import { FORBIDDEN_BACKOFF_MS } from "../status/src/config.mjs";
import { listSummaryPage, summaryCounts, summaryHealth } from "../status/src/db.mjs";
import { isLegacyEndpoint } from "../status/src/endpoints.mjs";
import { renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { applyOutcome, checkIntervalLabel, effectiveState, serverStateOf } from "../status/src/state.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite unavailable (needs Node 22.13+)";

const MAIN = "https://mcp.example.com/mcp";
const SSE = "https://mcp.example.com/sse";
const endpoint = (url, effective, transport = "streamable-http") => ({ url, transport, effective });

function addServer(d, slug, remotes, { tier = 1, vendorKeys = "" } = {}) {
  const name = `com.example/${slug}`;
  d.raw
    .prepare("INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, tier, opted_out, added_at) VALUES (?, ?, ?, 'An example MCP server.', 'example.com', 1, ?, ?, 0, ?)")
    .run(name, slug, slug, vendorKeys, tier, iso(NOW - 72 * HOUR));
  return remotes.map((r) => {
    const { lastInsertRowid } = d.raw
      .prepare(
        `INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_latency_ms, last_checked_at, first_checked_at, backoff_until)
         VALUES (?, ?, ?, 'mcp.example.com', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(name, r.url, r.transport ?? "streamable-http", iso(r.next ?? NOW + 5 * MIN), r.state, r.hint ?? "open", r.http ?? 200, r.latency ?? 50,
        r.checked === null ? null : iso(r.checked ?? NOW - 5 * MIN), iso(r.first ?? NOW - 48 * HOUR), r.backoff ? iso(r.backoff) : null);
    return Number(lastInsertRowid);
  });
}

const addChecks = (d, id, count, ok) => {
  for (let i = 0; i < count; i++) {
    d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'open', 200, 50, ?)").run(id, iso(NOW - (i + 1) * MIN), ok);
  }
};

async function get(d, path, options = {}) {
  const res = await handleStatusRequest(new Request(`https://mcp.nodewright.com${path}`), { STATUS_DB: d }, null, { now: () => NOW, cache: null, ...options });
  assert.equal(res.status, 200, path);
  return res.text();
}

test("legacy endpoints are the SSE transport or a path ending in /sse", () => {
  for (const url of [SSE, `${SSE}/`, `${SSE}?a=/mcp`, "https://mcp.example.com/v1/SSE"]) assert.equal(isLegacyEndpoint({ url }), true, url);
  for (const url of [MAIN, `${MAIN}?next=/sse`, "https://mcp.example.com/assess", "https://sse.example.com/"]) assert.equal(isLegacyEndpoint({ url }), false, url);
  assert.equal(isLegacyEndpoint({ url: "https://mcp.example.com/events", transport: "sse" }), true);
});

test("a legacy endpoint does not degrade a working server, or hide a main endpoint that is down", () => {
  for (const legacy of ["up", "degraded", "down", "unknown", "blocked"]) {
    assert.equal(serverStateOf([endpoint(MAIN, "up"), endpoint(SSE, legacy)]), "up", legacy);
    assert.equal(serverStateOf([endpoint(SSE, legacy), endpoint(MAIN, "degraded")]), "degraded", legacy);
  }
  assert.equal(serverStateOf([endpoint(MAIN, "down"), endpoint(SSE, "up")]), "degraded");
  assert.equal(serverStateOf([endpoint(MAIN, "down"), endpoint(SSE, "unknown")]), "down");
  assert.equal(serverStateOf([endpoint(SSE, "down")]), "down", "an SSE-only server is judged by its SSE endpoint");
  assert.equal(serverStateOf([endpoint(MAIN, "up"), endpoint("https://eu.example.com/mcp", "down")]), "degraded", "two main endpoints count equally");
  assert.equal(serverStateOf([]), "unknown");
});

test("the SQL rollup gives the same state as the JS rollup for every combination", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const states = ["up", "degraded", "down", "unknown", "blocked"];
  const urls = [
    [MAIN, SSE],
    [MAIN, "https://eu.example.com/mcp"],
    [`${SSE}/?a=b`, "https://mcp.example.com/v2/SSE"],
    [MAIN, "https://eu.example.com/mcp", SSE],
    [MAIN, `${MAIN}?next=/sse`],
  ];
  const expected = new Map();
  const add = (set, combo) => {
    const slug = `s${expected.size}`;
    addServer(d, slug, set.map((url, i) => ({ url, state: combo[i] })));
    expected.set(slug, serverStateOf(set.map((url, i) => endpoint(url, combo[i]))));
  };
  for (const set of urls) {
    for (const a of states) for (const b of states) {
      if (set.length === 2) add(set, [a, b]);
      else for (const c of states) add(set, [a, b, c]);
    }
  }
  const rows = await listSummaryPage(d, NOW, { pageSize: 1000 });
  assert.equal(rows.length, 4 * 25 + 125);
  for (const row of rows) assert.equal(row.state, expected.get(row.slug), row.slug);
});

test("a redirecting /sse leaves the server reachable everywhere, with main-endpoint uptime", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const [main, sse] = addServer(d, "lantern", [
    { url: MAIN, state: "up", hint: "oauth", http: 401 },
    { url: SSE, state: "down", hint: "timeout", http: null, latency: 4000 },
  ]);
  addChecks(d, main, 4, 1);
  addChecks(d, sse, 6, 0);
  const { overview } = await summaryCounts(d, NOW);
  assert.deepEqual(overview, { up: 0, upAuth: 1, degraded: 0, down: 0, unknown: 0 });
  const [row] = JSON.parse(await get(d, "/status/api/summary.json")).servers;
  assert.deepEqual([row.state, row.uptime_7d, row.checks_7d, row.failure_reason, row.latency_ms], ["up", 100, 4, null, 50]);
  const one = JSON.parse(await get(d, "/status/api/lantern.json"));
  assert.deepEqual([one.state, one.failure_reason, one.remotes[1].state], ["up", null, "down"]);
  // Provenance reads the live registry record, so the test supplies one.
  const registryLookup = async (name) => ({ server: { name, remotes: [{ type: "streamable-http", url: MAIN }, { type: "streamable-http", url: SSE }] } });
  const provenance = JSON.parse(await get(d, "/status/api/provenance.json?server=com.example/lantern", { registryLookup }));
  assert.deepEqual([provenance.server.status, provenance.server.remotes.length], ["up", 2]);
  const page = await get(d, "/status/lantern");
  assert.match(page, /<p><span class="s s-up">Reachable \(sign-in required\)<\/span>/);
  assert.doesNotMatch(page, /Failure reason: Timeout/);
});

test("repeated 403s keep their state until the planned recheck is overdue, in JS and SQL", { skip }, async () => {
  const forbidden = { authHint: "auth_required", httpStatus: 403, latencyMs: 80 };
  const at = NOW - 23 * HOUR;
  let row = { id: 1, tier: 1, state: "unknown", recent_latencies: "[]" };
  row = { ...row, ...applyOutcome(row, forbidden, { now: at - 10 * MIN, rng: () => 0.5 }).update };
  assert.equal(effectiveState(row, 1, at + 3 * HOUR), "unknown", "one 403 has no long wait planned");
  row = { ...row, ...applyOutcome(row, forbidden, { now: at, rng: () => 0.5 }).update };
  assert.equal(effectiveState(row, 1, NOW), "up");
  assert.equal(effectiveState(row, 1, at + FORBIDDEN_BACKOFF_MS + 30 * MIN), "up");
  assert.equal(effectiveState(row, 1, at + FORBIDDEN_BACKOFF_MS + 31 * MIN), "unknown", "overdue recheck is stale");
  assert.equal(effectiveState({ ...row, next_check_at: iso(at + 30 * HOUR) }, 1, at + 26 * HOUR), "unknown", "claims cannot extend the wait");

  const d = createFakeD1(sqlite);
  const cases = [
    { checked: at, next: at + FORBIDDEN_BACKOFF_MS, hint: "auth_required", http: 403 },
    { checked: NOW - 24.4 * HOUR, next: NOW - 0.4 * HOUR, hint: "auth_required", http: 403 },
    { checked: NOW - 24.6 * HOUR, next: NOW - 0.6 * HOUR, hint: "auth_required", http: 403 },
    { checked: NOW - 30 * HOUR, next: NOW + 5 * MIN, hint: "auth_required", http: 403 },
    { checked: at, next: at + 10 * MIN, hint: "auth_required", http: 403 },
    { checked: at, next: NOW + HOUR, hint: "auth_required", http: 401 },
    { checked: at, next: NOW + HOUR, hint: "oauth", http: 403 },
    { checked: at, next: NOW + HOUR, hint: null, http: null },
    { checked: at, next: NOW + HOUR, hint: "http_error", http: 429, backoff: NOW + HOUR },
  ];
  const expected = new Map();
  for (const tier of [1, 2, 3]) {
    cases.forEach((c, i) => {
      const slug = `t${tier}-${i}`;
      const [id] = addServer(d, slug, [{ url: MAIN, state: "up", ...c }], { tier });
      d.raw.prepare("UPDATE remotes SET last_auth_hint = ?, last_http_status = ? WHERE id = ?").run(c.hint, c.http, id);
      expected.set(slug, effectiveState({ ...d.raw.prepare("SELECT * FROM remotes WHERE id = ?").get(id) }, tier, NOW));
    });
  }
  for (const r of await listSummaryPage(d, NOW)) assert.equal(r.state, expected.get(r.slug), r.slug);
  assert.deepEqual(cases.map((_, i) => expected.get(`t1-${i}`)), ["up", "up", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "up"]);
  assert.deepEqual(cases.map((_, i) => expected.get(`t3-${i}`)), ["up", "up", "unknown", "unknown", "unknown", "up", "up", "up", "up"]);

  const page = await get(d, "/status/t1-0");
  assert.match(page, /Last checked 23 h ago from Cloudflare's network\. Checked every 24 hours\./);
  assert.doesNotMatch(page, /Status unknown/);
  assert.equal(JSON.parse(await get(d, "/status/api/t1-0.json")).checkInterval, "24 hours");
  assert.match(await get(d, "/status/t1-5"), /Checked every 10 minutes\./);
  assert.equal(checkIntervalLabel([], 2), "60 minutes");
});

test("uptime carries its check counts and first check in JSON and on pages", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const [id] = addServer(d, "tiny", [{ url: MAIN, state: "degraded", first: NOW - 3 * HOUR }]);
  addChecks(d, id, 1, 1);
  const first = iso(NOW - 3 * HOUR);
  const health = (await summaryHealth(d, ["com.example/tiny"], NOW)).get("com.example/tiny");
  assert.deepEqual([health.uptime_7d, health.checks_7d, health.checks_30d, health.first_checked_at], [100, 1, 1, first]);
  const [row] = JSON.parse(await get(d, "/status/api/summary.json")).servers;
  assert.deepEqual([row.uptime_30d, row.checks_7d, row.checks_30d, row.first_checked_at], [100, 1, 1, first]);
  const [remote] = JSON.parse(await get(d, "/status/api/tiny.json")).remotes;
  assert.deepEqual([remote.checks_24h, remote.checks_7d, remote.checks_30d, remote.first_checked_at], [1, 1, 1, first]);
  assert.equal(JSON.parse(await get(d, "/status/api/map/slice.json?state=degraded")).servers[0].checks_7d, 1);
  const page = await get(d, "/status/tiny");
  assert.equal(page.split("<td>100% (1)</td>").length - 1, 3);
  assert.match(page, /First checked 3 h ago\. Uptime covers only checks since then/);
  assert.match(await get(d, "/status"), /<td>100% \(1\)<td>100% \(1\)</);
});

test("the vendor table counts sign-in servers apart from plain reachable ones", () => {
  const server = (slug, state, authHint) => ({ name: `com.example/${slug}`, slug, title: slug, vendor_keys: ",lantern,", state, authHint, remotes: [] });
  const { html } = renderOverview({
    servers: [server("a", "up", "oauth"), server("b", "up", "auth_required"), server("c", "up", "open"), server("d", "down", null)],
    nowMs: NOW,
  });
  assert.match(html, /<a href="\/status\/vendor\/lantern">Lantern<\/a><td>4<td>1<td>2</);
});

test("metrics and vendor counts use the first reachable main endpoint for sign-in", { skip }, async () => {
  for (const [first, second, signIn] of [["open", "oauth", 0], ["oauth", "open", 1]]) {
    const d = createFakeD1(sqlite);
    addServer(d, "lamp", [
      { url: MAIN, state: "up", hint: first },
      { url: MAIN + "/second", state: "up", hint: second },
    ], { vendorKeys: ",lantern," });
    const { overview } = await summaryCounts(d, NOW);
    assert.deepEqual([overview.up, overview.upAuth], [1 - signIn, signIn]);
    assert.ok((await get(d, "/status")).includes(`Lantern</a><td>1<td>${1 - signIn}<td>${signIn}<`));
  }
});

test("First checked uses the same endpoints as uptime", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const legacy = { url: SSE, state: "up", first: NOW - 10 * HOUR };
  addServer(d, "both", [legacy, { url: MAIN, state: "up", first: NOW - HOUR }]);
  addServer(d, "single", [legacy]);
  assert.match(await get(d, "/status/both"), /First checked 1 h ago/);
  assert.match(await get(d, "/status/single"), /First checked 10 h ago/);
});

test("Recently changed includes SSE changes only when they count toward the headline", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const legacy = { url: SSE, state: "up" };
  addServer(d, "both", [legacy, { url: MAIN, state: "up" }]);
  addServer(d, "single", [legacy]);
  d.raw.prepare("UPDATE remotes SET last_state_change_at = ? WHERE url = ?").run(iso(NOW - MIN), SSE);
  const recent = (await get(d, "/status")).split("<h2>Recently changed</h2>")[1].split("</table>")[0];
  assert.ok(recent.includes("/status/single"));
  assert.ok(!recent.includes("/status/both"));
});

test("only the two uptime tables right-align columns four and five", () => {
  const servers = [{ name: "com.example/lamp", slug: "lamp", vendor_keys: ",lantern,", state: "down", lastChange: iso(NOW), remotes: [] }];
  const { html } = renderOverview({ servers, nowMs: NOW });
  assert.ok(html.includes(".uptime tr>:is(:nth-child(4),:nth-child(5)){text-align:right}"));
  assert.equal(html.split('<table class="uptime">').length - 1, 2);
  assert.ok(html.includes("<table><thead><tr><th>Vendor</th>"));
});
