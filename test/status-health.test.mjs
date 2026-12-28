// Live Health Oracle PR 1: tiered cadence bounds, OAuth discovery, failure
// reasons, 7d/30d rollups, and breaking vs non-breaking tool-list diffs.
// Made-up hosts only. No network and no live D1.

import assert from "node:assert/strict";
import test from "node:test";

import {
  HOURLY_PROBE_BUDGET,
  MAX_FETCHES_PER_RUN,
  MAX_OAUTH_FETCHES_PER_REMOTE,
  MAX_PER_HOST_PER_RUN,
  MAX_PROBES_PER_RUN,
  PROBE_CONCURRENCY,
  TIER1_REMOTE_CAP,
  TIER2_REMOTE_CAP,
  TIER_INTERVAL_MS,
} from "../status/src/config.mjs";
import { tierFor } from "../status/src/classify.mjs";
import { failureReason, uptimePercent } from "../status/src/failure.mjs";
import { checkOAuthDiscovery, validateAuthServer, validateProtectedResource } from "../status/src/oauth.mjs";
import { selectBatch } from "../status/src/scheduler.mjs";
import { classify } from "../status/src/state.mjs";
import { diffToolLists, hashToolList, planToolWrite, transportHint, watchRemotes } from "../status/src/tool-watch.mjs";
import { demoteExcessTiers, discoverServers } from "../status/src/daily.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
import { getRemoteStats, summaryHealth } from "../status/src/db.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

async function withFetch(handler, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, method: init.method });
    if (init.signal?.aborted) throw new DOMException("timeout", "TimeoutError");
    const pending = Promise.resolve(handler(String(url), init));
    if (!init.signal) return pending;
    return Promise.race([
      pending,
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")), { once: true });
      }),
    ]);
  };
  try {
    return { result: await fn(), calls };
  } finally {
    globalThis.fetch = original;
  }
}

test("tiered cadence and fan-out stay inside Workers Paid bounds", () => {
  assert.equal(TIER_INTERVAL_MS[1], 10 * MIN);
  assert.ok(TIER_INTERVAL_MS[1] >= 5 * MIN && TIER_INTERVAL_MS[1] <= 10 * MIN);
  assert.equal(TIER_INTERVAL_MS[2], 60 * MIN);
  assert.equal(TIER_INTERVAL_MS[3], 24 * HOUR);
  assert.equal(PROBE_CONCURRENCY, 12);
  assert.equal(MAX_PROBES_PER_RUN, 100);
  assert.equal(MAX_PER_HOST_PER_RUN, 2);
  assert.equal(MAX_OAUTH_FETCHES_PER_REMOTE, 2);
  assert.ok(MAX_FETCHES_PER_RUN <= 800);
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    url: `https://fanout.example.com/mcp/${i}`,
    host: "fanout.example.com",
    transport: "streamable-http",
  }));
  const { batch, deferred } = selectBatch(rows);
  assert.equal(batch.length, 2);
  assert.equal(deferred.length, 38);
});

test("OAuth metadata validators accept HTTPS endpoints and reject broken documents", () => {
  assert.equal(
    validateProtectedResource({
      resource: "https://mcp.example.com/mcp",
      authorization_servers: ["https://auth.example.com"],
    }).ok,
    true,
  );
  assert.equal(validateProtectedResource({ resource: "http://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }).ok, false);
  assert.equal(validateProtectedResource({ resource: "https://mcp.example.com/mcp", authorization_servers: ["http://auth.example.com"] }).ok, false);
  assert.equal(validateProtectedResource("not-json").ok, false);
  assert.equal(
    validateAuthServer({
      issuer: "https://auth.example.com",
      authorization_endpoint: "https://auth.example.com/authorize",
      token_endpoint: "https://auth.example.com/token",
    }),
    true,
  );
  assert.equal(
    validateAuthServer({
      issuer: "https://auth.example.com",
      authorization_endpoint: "http://auth.example.com/authorize",
      token_endpoint: "https://auth.example.com/token",
    }),
    false,
  );
});

test("OAuth discovery: valid metadata is accepted; invalid JSON or URLs are broken", async () => {
  const valid = await withFetch((url) => {
    if (url.includes("oauth-protected-resource")) {
      return new Response(JSON.stringify({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        issuer: "https://auth.example.com",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }, () => checkOAuthDiscovery("https://mcp.example.com/mcp"));
  assert.equal(valid.result.valid, true);
  assert.equal(valid.result.broken, false);
  assert.ok(valid.calls.length <= MAX_OAUTH_FETCHES_PER_REMOTE);

  const badJson = await withFetch(() => new Response("nope", { status: 200, headers: { "content-type": "application/json" } }), () =>
    checkOAuthDiscovery("https://mcp.example.com/mcp"),
  );
  assert.equal(badJson.result.broken, true);

  const badUrl = await withFetch(
    () =>
      new Response(JSON.stringify({ resource: "https://mcp.example.com/mcp", authorization_servers: ["http://auth.example.com"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    () => checkOAuthDiscovery("https://mcp.example.com/mcp"),
  );
  assert.equal(badUrl.result.broken, true);
});

test("every plain failure reason maps from stored probe columns", () => {
  assert.equal(failureReason({ last_auth_hint: "ssl_expired" }, "down"), "SSL expired");
  assert.equal(failureReason({ last_auth_hint: "ssl_error" }, "down"), "TLS / SSL error");
  assert.equal(failureReason({ last_auth_hint: "http_error", last_http_status: 503 }, "down"), "HTTP 5xx");
  assert.equal(failureReason({ last_auth_hint: "oauth_broken", last_http_status: 401 }, "up"), "Broken OAuth config");
  assert.equal(failureReason({ last_auth_hint: "mcp_error", last_http_status: 200 }, "degraded"), "MCP handshake error");
  assert.equal(failureReason({ last_auth_hint: "timeout" }, "down"), "Timeout");
  assert.equal(failureReason({ last_auth_hint: "dns_error" }, "down"), "DNS / dead domain");
  assert.equal(failureReason({ last_auth_hint: "unreachable" }, "down"), "Connection failed");
  assert.equal(failureReason({ last_auth_hint: "oauth", last_http_status: 401 }, "up"), null);
  assert.equal(failureReason({ last_auth_hint: "open", last_http_status: 200 }, "up"), null);
  assert.equal(classify({ authHint: "ssl_error" }), "fail");
  assert.equal(transportHint(new Error("certificate has expired"), null), "ssl_expired");
  assert.equal(transportHint(new Error("tls handshake failed"), null), "ssl_error");
  assert.equal(transportHint(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }), null), "dns_error");
  assert.equal(uptimePercent(9, 10), 90);
  assert.equal(uptimePercent(0, 0), null);
});

test("tool-list diffs classify breaking vs non-breaking changes", () => {
  const base = hashToolList([
    { name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
  ]);
  const added = hashToolList([
    { name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
    { name: "gamma", description: "g", inputSchema: { type: "object" } },
  ]);
  const addedEvents = diffToolLists(base.tools, added.tools);
  assert.equal(addedEvents.find((e) => e.toolName === "gamma").impact, "non-breaking");

  const removed = hashToolList([{ name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }]);
  assert.equal(diffToolLists(base.tools, removed.tools).find((e) => e.changeType === "removed").impact, "breaking");

  const renamed = hashToolList([
    { name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
    { name: "beta2", description: "b", inputSchema: { type: "object" } },
  ]);
  const renamedEvents = diffToolLists(base.tools, renamed.tools);
  assert.ok(renamedEvents.some((e) => e.impact === "breaking" && e.impactReason === "renamed"));

  const required = hashToolList([
    {
      name: "alpha",
      description: "a",
      inputSchema: { type: "object", properties: { q: { type: "string" }, extra: { type: "string" } }, required: ["q", "extra"] },
    },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
  ]);
  assert.equal(diffToolLists(base.tools, required.tools).find((e) => e.toolName === "alpha").impact, "breaking");

  const optional = hashToolList([
    {
      name: "alpha",
      description: "a",
      inputSchema: { type: "object", properties: { q: { type: "string" }, extra: { type: "string" } }, required: ["q"] },
    },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
  ]);
  assert.equal(diffToolLists(base.tools, optional.tools).find((e) => e.toolName === "alpha").impact, "non-breaking");

  const described = hashToolList([
    { name: "alpha", description: "changed", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
    { name: "beta", description: "b", inputSchema: { type: "object" } },
  ]);
  assert.equal(diffToolLists(base.tools, described.tools).find((e) => e.toolName === "alpha").impact, "non-breaking");
});

test("7d/30d uptime and latency roll up from checks and daily without a new table", { skip }, async () => {
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
       VALUES ('com.example/mcp', 'com-example--mcp', 'Example', 'An example MCP server with a long enough description for indexing.', 'example.com', 0, '', '1.0.0', 'https://github.com/example/mcp', ?, 1, 0, ?)`,
    )
    .run(new Date(T0).toISOString(), new Date(T0 - 48 * HOUR).toISOString());
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_latency_ms, last_checked_at, first_checked_at) VALUES (?, ?, 'streamable-http', ?, ?, 'up', 'open', 200, 120, ?, ?)")
    .run("com.example/mcp", "https://rollup.example.com/mcp", "rollup.example.com", new Date(T0).toISOString(), new Date(T0 - 5 * MIN).toISOString(), new Date(T0 - 40 * 24 * HOUR).toISOString());
  const remoteId = d.raw.prepare("SELECT id FROM remotes").get().id;
  const insert = d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'open', 200, 120, ?)");
  for (let i = 0; i < 10; i++) insert.run(remoteId, new Date(T0 - i * 12 * HOUR).toISOString(), i === 9 ? 0 : 1);
  d.raw.prepare("INSERT INTO daily (remote_id, day, checks, ok, p50_latency_ms) VALUES (?, ?, 10, 8, 110)").run(remoteId, "2026-11-20");
  const stats = await getRemoteStats(d, [remoteId], T0);
  const s = stats.get(remoteId);
  assert.equal(s.checks7, 10);
  assert.equal(s.ok7, 9);
  assert.ok(s.checks30 >= 10);
  const health = await summaryHealth(d, ["com.example/mcp"], T0);
  const row = health.get("com.example/mcp");
  assert.equal(row.uptime_7d, 90);
  assert.ok(row.uptime_30d !== null);
  assert.equal(row.latency_ms, 120);
  assert.equal(row.failure_reason, null);

  const summary = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/api/summary.json"), { STATUS_DB: d }, null, { now: () => T0 });
  const body = JSON.parse(await summary.text());
  assert.equal(body.page, 1);
  assert.equal(body.servers[0].uptime_7d, 90);
  assert.equal(body.servers[0].latency_ms, 120);
  assert.equal(body.servers[0].failure_reason, null);
  assert.equal(body.servers[0].slug, "com-example--mcp");
});

function registryItem(name, extra = {}) {
  return {
    server: {
      name,
      title: extra.title === undefined ? "T" : extra.title,
      description: extra.description === undefined ? "D" : extra.description,
      version: "1.0.0",
      repository: extra.repo === null ? undefined : { url: extra.repo ?? "https://github.com/o/r", source: "github" },
      remotes: extra.remotes ?? [{ type: "streamable-http", url: "https://tier.example.com/mcp" }],
    },
    _meta: { "io.modelcontextprotocol.registry/official": { status: extra.status ?? "active", updatedAt: extra.updatedAt ?? "2026-11-01T00:00:00Z" } },
  };
}

test("tier assignment routes verified, active, and long-tail remotes and fits the hourly budget", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  assert.equal(tierFor(registryItem("com.stripe/mcp"), now), 1);
  assert.equal(tierFor(registryItem("io.github.a/tool"), now), 2);
  assert.equal(tierFor(registryItem("io.github.a/old", { updatedAt: "2026-01-01T00:00:00Z" }), now), 3);
  assert.equal(tierFor(registryItem("io.github.a/bare", { repo: null }), now), 3);
  assert.equal(TIER1_REMOTE_CAP, 150);
  assert.equal(TIER2_REMOTE_CAP, 1500);
  const tier1Hour = TIER1_REMOTE_CAP * (60 / 10);
  const tier2Hour = TIER2_REMOTE_CAP;
  const tier3Hour = (40000 - TIER1_REMOTE_CAP - TIER2_REMOTE_CAP) / 24;
  const total = tier1Hour + tier2Hour + tier3Hour;
  assert.equal(HOURLY_PROBE_BUDGET, 5500);
  assert.ok(total <= 4400, `${total} hourly probes`);
  assert.ok(HOURLY_PROBE_BUDGET - total > 400, "headroom remains above 400 checks/hour");
});

test("legacy baselines backfill required names and treat a newly required input as breaking", () => {
  const first = hashToolList([{ name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }]);
  const legacy = first.tools.map(({ required, ...tool }) => tool);
  const optional = hashToolList([
    { name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" }, extra: { type: "string" } }, required: ["q"] } },
  ]);
  const optionalEvents = diffToolLists(legacy, optional.tools);
  assert.equal(optionalEvents.find((e) => e.toolName === "alpha").impact, "non-breaking");
  assert.notEqual(optionalEvents.find((e) => e.toolName === "alpha").impactReason, "required_param");
  const backfill = planToolWrite(
    { id: 1, server_name: "com.example/mcp", list_hash: optional.listHash, tools_json: JSON.stringify(legacy) },
    { specVersion: "2026-07-28", ...optional },
    "2026-12-17T00:00:00.000Z",
  );
  assert.ok(backfill);
  assert.deepEqual(JSON.parse(backfill.state.tools_json)[0].required, ["q"]);
  const stored = JSON.parse(backfill.state.tools_json);
  const addedRequired = hashToolList([
    {
      name: "alpha",
      description: "a",
      inputSchema: { type: "object", properties: { q: { type: "string" }, extra: { type: "string" }, r: { type: "string" } }, required: ["q", "r"] },
    },
  ]);
  const requiredEvents = diffToolLists(stored, addedRequired.tools);
  assert.equal(requiredEvents.find((e) => e.toolName === "alpha").impact, "breaking");
  assert.equal(requiredEvents.find((e) => e.toolName === "alpha").impactReason, "required_param");
});

test("removing one tool and adding unrelated tools is not labeled renamed", () => {
  const base = hashToolList([
    { name: "alpha", description: "a", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
  ]);
  const next = hashToolList([
    { name: "gamma", description: "g", inputSchema: { type: "object", properties: { z: { type: "number" } } } },
    { name: "delta", description: "d", inputSchema: { type: "object", properties: { n: { type: "boolean" } } } },
  ]);
  const events = diffToolLists(base.tools, next.tools);
  assert.equal(events.find((e) => e.toolName === "alpha").impactReason, "removed");
  assert.equal(events.find((e) => e.toolName === "alpha").impact, "breaking");
  assert.equal(events.find((e) => e.toolName === "gamma").impactReason, "added");
  assert.equal(events.find((e) => e.toolName === "gamma").impact, "non-breaking");
  assert.equal(events.find((e) => e.toolName === "delta").impactReason, "added");
  assert.equal(events.find((e) => e.toolName === "delta").impact, "non-breaking");
});

test("OAuth discovery treats hanging bodies, 429, 502, non-JSON, and missing advertised AS metadata as broken", async () => {
  const hanging = await withFetch(
    () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } }),
    () => checkOAuthDiscovery("https://mcp.example.com/mcp", { timeoutMs: 40 }),
  );
  assert.equal(hanging.result.broken, false);
  assert.equal(hanging.result.timedOut, true);

  for (const status of [429, 502]) {
    const failed = await withFetch(() => new Response("no", { status }), () => checkOAuthDiscovery("https://mcp.example.com/mcp"));
    assert.equal(failed.result.broken, true, String(status));
  }

  const nonJson = await withFetch(() => new Response("<html>nope</html>", { status: 200 }), () => checkOAuthDiscovery("https://mcp.example.com/mcp"));
  assert.equal(nonJson.result.broken, true);

  const missingAs = await withFetch((url) => {
    if (url.includes("oauth-protected-resource")) {
      return new Response(JSON.stringify({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("missing", { status: 404 });
  }, () => checkOAuthDiscovery("https://mcp.example.com/mcp"));
  assert.equal(missingAs.result.broken, true);
  assert.equal(missingAs.result.valid, false);
});

test("opted-out remotes never leak health extras into summary.json or the server page", { skip }, async () => {
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
       VALUES ('com.example/mix', 'com-example--mix', 'Mix', 'An example MCP server with a long enough description for indexing.', 'example.com', 0, '', '1.0.0', 'https://github.com/example/mcp', ?, 1, 0, ?)`,
    )
    .run(new Date(T0).toISOString(), new Date(T0 - 48 * HOUR).toISOString());
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_latency_ms, last_checked_at, first_checked_at) VALUES (?, ?, 'streamable-http', ?, ?, 'down', 'timeout', NULL, 999, ?, ?)")
    .run("com.example/mix", "https://api.my_host.example/mcp", "api.my_host.example", new Date(T0).toISOString(), new Date(T0 - 5 * MIN).toISOString(), new Date(T0 - 48 * HOUR).toISOString());
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_latency_ms, last_checked_at, first_checked_at) VALUES (?, ?, 'streamable-http', ?, ?, 'up', 'open', 200, 80, ?, ?)")
    .run("com.example/mix", "https://ok.example.com/mcp", "ok.example.com", new Date(T0).toISOString(), new Date(T0 - 5 * MIN).toISOString(), new Date(T0 - 48 * HOUR).toISOString());
  d.raw.prepare("INSERT INTO optouts (host, added_at, note) VALUES ('my_host.example', ?, 'test')").run(new Date(T0).toISOString());
  const opted = d.raw.prepare("SELECT id FROM remotes WHERE host = 'api.my_host.example'").get().id;
  const kept = d.raw.prepare("SELECT id FROM remotes WHERE host = 'ok.example.com'").get().id;
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'timeout', NULL, 999, 0)").run(opted, new Date(T0 - 5 * MIN).toISOString());
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'open', 200, 80, 1)").run(kept, new Date(T0 - 5 * MIN).toISOString());
  d.raw
    .prepare(
      `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, list_hash, fields_json)
       VALUES (?, 'com.example/mix', ?, '2026-07-28', 'removed', 'alpha', ?, ?)`,
    )
    .run(opted, new Date(T0 - 5 * MIN).toISOString(), "a".repeat(64), JSON.stringify({ impact: "breaking" }));

  const summaryRes = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/api/summary.json"), { STATUS_DB: d }, null, { now: () => T0 });
  const summary = JSON.parse(await summaryRes.text());
  const row = summary.servers.find((s) => s.slug === "com-example--mix");
  assert.equal(row.latency_ms, 80);
  assert.equal(row.failure_reason, null);
  assert.equal(row.uptime_7d, 100);
  assert.equal(row.breaking_change, false);

  const page = await (await handleStatusRequest(new Request("https://mcp.nodewright.com/status/com-example--mix"), { STATUS_DB: d }, null, { now: () => T0 })).text();
  assert.doesNotMatch(page, /api\.my_host\.example/);
  assert.doesNotMatch(page, /999 ms/);
  assert.match(page, /80 ms/);
});

test("30-day uptime includes yesterday's checks before the 03:17 UTC rollup", { skip }, async () => {
  const nowMs = Date.parse("2026-12-26T02:00:00Z");
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
       VALUES ('com.example/roll', 'com-example--roll', 'Roll', 'An example MCP server with a long enough description for indexing.', 'example.com', 0, '', '1.0.0', 'https://github.com/example/mcp', ?, 1, 0, ?)`,
    )
    .run(new Date(nowMs).toISOString(), new Date(nowMs - 48 * HOUR).toISOString());
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_latency_ms, last_checked_at, first_checked_at) VALUES (?, ?, 'streamable-http', ?, ?, 'degraded', 'timeout', NULL, 40, ?, ?)")
    .run("com.example/roll", "https://roll.example.com/mcp", "roll.example.com", new Date(nowMs).toISOString(), new Date(nowMs - 5 * MIN).toISOString(), new Date(nowMs - 10 * 24 * HOUR).toISOString());
  const id = d.raw.prepare("SELECT id FROM remotes").get().id;
  d.raw.prepare("INSERT INTO daily (remote_id, day, checks, ok, p50_latency_ms) VALUES (?, '2026-12-24', 10, 10, 40)").run(id);
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, '2026-12-25T12:00:00.000Z', 'timeout', NULL, 40, 0)").run(id);
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, '2026-12-25T18:00:00.000Z', 'timeout', NULL, 40, 0)").run(id);
  const stats = await getRemoteStats(d, [id], nowMs);
  assert.equal(stats.get(id).checks30, 12);
  assert.equal(stats.get(id).ok30, 10);
  const health = await summaryHealth(d, ["com.example/roll"], nowMs);
  assert.equal(health.get("com.example/roll").uptime_30d, 83.3);
});

test("watchRemotes does not fetch an opted-out OAuth metadata host", async () => {
  const { calls } = await withFetch((url) => {
    if (String(url).includes("/mcp")) {
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="https://api.my_host.example/meta"' },
      });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }, () =>
    watchRemotes([{ url: "https://mcp.example.com/mcp", type: "streamable-http" }], {
      timeoutMs: 1000,
      optouts: ["my_host.example"],
    }),
  );
  assert.equal(calls.some((call) => call.url.includes("api.my_host.example")), false);
});

test("HTTP 401 with an OAuth metadata timeout stays reachable sign-in required", async () => {
  let metadataTimeouts = 0;
  const { result } = await withFetch((url) => {
    if (String(url) === "https://mcp.example.com/mcp") {
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer realm=\"mcp\"" } });
    }
    if (String(url).includes("/.well-known/")) metadataTimeouts++;
    throw new DOMException("timeout", "TimeoutError");
  }, () => watchRemotes([{ url: "https://mcp.example.com/mcp", type: "streamable-http" }], { timeoutMs: 1000 }));
  const remote = result.results[0];
  assert.ok(metadataTimeouts >= 1);
  assert.equal(remote.httpStatus, 401);
  assert.notEqual(remote.authHint, "timeout");
  assert.ok(remote.authHint === "oauth" || remote.authHint === "auth_required");
  assert.equal(classify(remote), "ok");
});

test("discovery demotes a multi-remote tier 1 server that would exceed the remote cap", { skip }, async () => {
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
       VALUES ('com.stripe/held', 'com-stripe--held', 'Held', 'Held official server with a long enough description.', 'stripe.com', 1, ',stripe,', '1.0.0', 'https://github.com/o/r', ?, 1, 0, ?)`,
    )
    .run(new Date(T0).toISOString(), new Date(T0).toISOString());
  const insert = d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('com.stripe/held', ?, 'streamable-http', 'held.example.com', ?)");
  for (let i = 0; i < 149; i++) insert.run(`https://held.example.com/mcp/${i}`, new Date(T0).toISOString());
  await discoverServers(d, T0, {
    fetchPage: async () => ({
      servers: [
        {
          server: {
            name: "com.stripe/wide",
            title: "Wide",
            description: "Official server with two remotes and a long enough description.",
            version: "1.0.0",
            repository: { url: "https://github.com/o/r" },
            remotes: [
              { type: "streamable-http", url: "https://wide-a.example.com/mcp" },
              { type: "streamable-http", url: "https://wide-b.example.com/mcp" },
            ],
          },
          _meta: { "io.modelcontextprotocol.registry/official": { status: "active", updatedAt: "2026-11-01T00:00:00Z" } },
        },
      ],
      metadata: {},
    }),
  });
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'com.stripe/wide'").get().tier, 2);
});

test("daily maintenance demotes excess tier 1 and tier 2 rows", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const add = (name, slug, tier, n) => {
    d.raw
      .prepare(
        `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
         VALUES (?, ?, ?, 'An example MCP server with a long enough description for indexing.', 'example.com', 0, '', '1.0.0', 'https://github.com/example/mcp', ?, ?, 0, ?)`,
      )
      .run(name, slug, name, new Date(T0).toISOString(), tier, new Date(T0).toISOString());
    const insert = d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)");
    for (let i = 0; i < n; i++) insert.run(name, `https://${slug}.example.com/mcp/${i}`, `${slug}.example.com`, new Date(T0).toISOString());
  };
  add("com.example/t1a", "t1a", 1, 150);
  add("com.example/t1b", "t1b", 1, 1);
  add("io.github.example/t2a", "t2a", 2, 1500);
  add("io.github.example/t2b", "t2b", 2, 1);
  await demoteExcessTiers(d);
  const tier1 = d.raw.prepare("SELECT COUNT(*) n FROM remotes r JOIN servers s ON s.name = r.server_name WHERE s.tier = 1").get().n;
  const tier2 = d.raw.prepare("SELECT COUNT(*) n FROM remotes r JOIN servers s ON s.name = r.server_name WHERE s.tier = 2").get().n;
  assert.ok(tier1 <= 150, `${tier1} tier 1 remotes`);
  assert.ok(tier2 <= 1500, `${tier2} tier 2 remotes`);
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'com.example/t1b'").get().tier, 2);
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'io.github.example/t2a'").get().tier, 3);
});
