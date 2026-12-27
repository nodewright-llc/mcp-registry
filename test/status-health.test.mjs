// Live Health Oracle PR 1: tiered cadence bounds, OAuth discovery, failure
// reasons, 7d/30d rollups, and breaking vs non-breaking tool-list diffs.
// Made-up hosts only. No network and no live D1.

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_FETCHES_PER_RUN,
  MAX_OAUTH_FETCHES_PER_REMOTE,
  MAX_PER_HOST_PER_RUN,
  MAX_PROBES_PER_RUN,
  PROBE_CONCURRENCY,
  TIER_INTERVAL_MS,
} from "../status/src/config.mjs";
import { failureReason, uptimePercent } from "../status/src/failure.mjs";
import { checkOAuthDiscovery, validateAuthServer, validateProtectedResource } from "../status/src/oauth.mjs";
import { selectBatch } from "../status/src/scheduler.mjs";
import { classify } from "../status/src/state.mjs";
import { diffToolLists, hashToolList, transportHint } from "../status/src/tool-watch.mjs";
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
    return handler(String(url), init);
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
  assert.equal(MAX_PROBES_PER_RUN, 80);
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
  assert.equal(failureReason({ last_auth_hint: "ssl_error" }, "down"), "SSL expired");
  assert.equal(failureReason({ last_auth_hint: "http_error", last_http_status: 503 }, "down"), "HTTP 5xx");
  assert.equal(failureReason({ last_auth_hint: "oauth_broken", last_http_status: 401 }, "up"), "Broken OAuth config");
  assert.equal(failureReason({ last_auth_hint: "mcp_error", last_http_status: 200 }, "degraded"), "MCP handshake error");
  assert.equal(failureReason({ last_auth_hint: "timeout" }, "down"), "Timeout");
  assert.equal(failureReason({ last_auth_hint: "dns_error" }, "down"), "DNS / dead domain");
  assert.equal(failureReason({ last_auth_hint: "unreachable" }, "down"), "DNS / dead domain");
  assert.equal(failureReason({ last_auth_hint: "oauth", last_http_status: 401 }, "up"), null);
  assert.equal(failureReason({ last_auth_hint: "open", last_http_status: 200 }, "up"), null);
  assert.equal(classify({ authHint: "ssl_error" }), "fail");
  assert.equal(transportHint(new Error("certificate has expired"), null), "ssl_error");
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
