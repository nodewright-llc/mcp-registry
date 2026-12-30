import test from "node:test";
import assert from "node:assert/strict";
import { discoverServers } from "../status/src/daily.mjs";
import { watchRemotes } from "../status/src/tool-watch.mjs";
import { classify, applyOutcome } from "../status/src/state.mjs";
import { renderServerPage } from "../status/src/pages.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const nowMs = Date.parse("2027-01-12T12:00:00Z");
const url = "https://mcp.stripe.com";
const server = { name: "com.stripe/mcp", remotes: [{ type: "streamable-http", url }] };

test("production discovery tracks Stripe once even when the own lookup fails", { skip: !sqlite }, async (t) => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  let lookups = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/servers")) return Response.json({ servers: [], metadata: {} });
    if (path.endsWith("/servers/com.stripe%2Fmcp/versions/latest")) {
      lookups++;
      return Response.json({ server, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } } });
    }
    return new Response(null, { status: 404 });
  });
  for (const at of [nowMs, nowMs + 15 * 60_000]) {
    await discoverServers(db, at);
    const rows = db.raw.prepare(`SELECT slug, url, next_check_at FROM servers
      JOIN remotes ON servers.name = remotes.server_name WHERE name = ?`).all(server.name);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].slug, "com-stripe--mcp");
    assert.equal(rows[0].url, url);
    assert.equal(rows[0].next_check_at, new Date(nowMs).toISOString());
    assert.equal(lookups, 1);
  }
});

test("Stripe OAuth challenge after January 11 is reachable with sign-in required", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: nowMs });
  const metadata = url + "/.well-known/oauth-protected-resource";
  const headers = { "strict-transport-security": "max-age=63072000; includeSubDomains; preload" };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (String(input) === url && init.method === "POST") {
      return Response.json({
        error: "Unauthorized. See https://docs.stripe.com/mcp for usage instructions.",
        error_code: "missing_api_key", error_description: "No valid API key provided.",
      }, { status: 401, headers: { ...headers, "www-authenticate": `Bearer resource_metadata="${metadata}"` } });
    }
    if (String(input) === metadata) {
      return Response.json({ resource: url, scopes_supported: ["mcp"], authorization_servers: ["https://access.stripe.com/mcp"] }, { headers });
    }
    // Synthetic authorization server metadata for the follow-up GET.
    if (String(input) === "https://access.stripe.com/.well-known/oauth-authorization-server/mcp") {
      const issuer = "https://access.stripe.com/mcp";
      return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token" }, { headers });
    }
    throw new Error("Unexpected request");
  });
  const [result] = (await watchRemotes(server.remotes, { now: () => nowMs })).results;
  assert.equal(result.httpStatus, 401);
  assert.equal(result.authHint, "oauth");
  assert.equal(classify(result), "ok");
  const { update } = applyOutcome({ state: "unknown", tier: 1 }, result, { now: nowMs, rng: () => 0.5 });
  assert.equal(update.state, "up");
  const { html } = renderServerPage({
    server: { ...server, tier: 1, slug: "com-stripe--mcp" },
    remotes: [{ ...update, url, transport: "streamable-http", effective: update.state }],
    state: update.state, stats: new Map(), nowMs,
  });
  assert.ok(html.includes("Reachable (sign-in required)"));
});
