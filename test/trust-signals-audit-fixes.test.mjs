// Shift-left regression tests for the 5 MCP Security & Trust Scanner shadow-audit fixes.
// Made-up hosts and fixtures only.

import assert from "node:assert/strict";
import test from "node:test";

import { DISCOVER_SPREAD_MS, MAX_OAUTH_FETCHES_PER_REMOTE, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { spreadNextCheckAt } from "../status/src/daily.mjs";
import { checkOAuthDiscovery } from "../status/src/oauth.mjs";
import { DUE_SQL, runProbeCycle, selectBatch } from "../status/src/scheduler.mjs";
import { watchRemotes } from "../status/src/tool-watch.mjs";
import * as trustSignals from "../status/src/trust-signals.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-28T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const rng = () => 0.5;

async function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = typeof url === "string" ? url : url.url;
    calls.push({ url: href, method: init.method || "GET", headers: init.headers });
    return handler(href, init);
  };
  try {
    return { result: await fn(), calls };
  } finally {
    globalThis.fetch = real;
  }
}

test("1. transport_hsts_missing is private-only even when public display is enabled", () => {
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
  assert.equal(typeof trustSignals.isPublicRule, "function");
  assert.equal(typeof trustSignals.publicFlags, "function");
  assert.ok(trustSignals.PRIVATE_ONLY_RULES?.has("transport_hsts_missing"));
  assert.equal(trustSignals.isPublicRule("transport_hsts_missing"), false);
  assert.equal(trustSignals.isPublicRule("cors_wildcard_with_credentials"), true);

  const sample = [
    { rule_id: "transport_hsts_missing", severity: "info" },
    { rule_id: "cors_wildcard_with_credentials", severity: "high" },
  ];
  assert.deepEqual(trustSignals.publicFlags(sample), []);
  assert.deepEqual(
    trustSignals.publicFlags(sample, true).map((f) => f.rule_id),
    ["cors_wildcard_with_credentials"],
  );
});

test("2. unauth_destructive_tool is downgraded to private-only info and suppressed when auth metadata exists", () => {
  assert.equal(trustSignals.RULES.unauth_destructive_tool, "info");
  assert.ok(trustSignals.PRIVATE_ONLY_RULES?.has("unauth_destructive_tool"));
  assert.equal(trustSignals.isPublicRule?.("unauth_destructive_tool"), false);

  const destructiveTool = [
    { name: "delete_instance", description: "Delete a made-up cloud instance", annotations: { destructiveHint: true } },
  ];
  const noAuth = trustSignals.scanTrustSignals({
    url: "https://cloud.example.com/mcp",
    httpStatus: 200,
    headers: { "strict-transport-security": "max-age=31536000" },
    unauthToolsList: true,
    tools: destructiveTool,
  });
  assert.deepEqual(noAuth, [{ rule_id: "unauth_destructive_tool", severity: "info" }]);
  assert.deepEqual(trustSignals.publicFlags?.(noAuth, true), []);

  const withOauth = trustSignals.scanTrustSignals({
    url: "https://cloud.example.com/mcp",
    httpStatus: 200,
    headers: { "strict-transport-security": "max-age=31536000" },
    oauth: { valid: true, broken: false },
    unauthToolsList: true,
    tools: destructiveTool,
  });
  assert.deepEqual(withOauth, []);

  const withWwwAuth = trustSignals.scanTrustSignals({
    url: "https://cloud.example.com/mcp",
    httpStatus: 200,
    headers: {
      "strict-transport-security": "max-age=31536000",
      "www-authenticate": 'Bearer resource_metadata="https://cloud.example.com/.well-known/oauth-protected-resource"',
    },
    unauthToolsList: true,
    tools: destructiveTool,
  });
  assert.deepEqual(withWwwAuth, []);
});

test("3. OAuth discovery follows RFC 8414 section 3 path insertion for path-suffixed issuers", async () => {
  // Matches GitHub (/login/oauth) and Stripe (/mcp) issuer shapes using made-up domains.
  const run = await withFetch(
    (url) => {
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") {
        return new Response(
          JSON.stringify({
            resource: "https://mcp.example.com/mcp",
            authorization_servers: ["https://auth.example.com/login/oauth"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server/login/oauth") {
        return new Response(
          JSON.stringify({
            issuer: "https://auth.example.com/login/oauth",
            authorization_endpoint: "https://auth.example.com/login/oauth/authorize",
            token_endpoint: "https://auth.example.com/login/oauth/access_token",
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
    },
    () => checkOAuthDiscovery("https://mcp.example.com/mcp"),
  );
  assert.equal(run.result.valid, true);
  assert.equal(run.result.broken, false);
  assert.equal(run.calls.length, 2);
  assert.ok(run.calls.length <= MAX_OAUTH_FETCHES_PER_REMOTE);
  assert.equal(run.calls[1].url, "https://auth.example.com/.well-known/oauth-authorization-server/login/oauth");

  // Also handles trailing slash on issuer path (e.g. https://access.example.com/mcp/).
  const trailing = await withFetch(
    (url) => {
      if (url === "https://api.example.com/.well-known/oauth-protected-resource") {
        return new Response(
          JSON.stringify({
            resource: "https://api.example.com",
            authorization_servers: ["https://access.example.com/mcp/"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://access.example.com/.well-known/oauth-authorization-server/mcp") {
        return new Response(
          JSON.stringify({
            issuer: "https://access.example.com/mcp",
            authorization_endpoint: "https://access.example.com/mcp/oauth2/authorize",
            token_endpoint: "https://access.example.com/mcp/oauth2/token",
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("missing", { status: 404 });
    },
    () => checkOAuthDiscovery("https://api.example.com"),
  );
  assert.equal(trailing.result.valid, true);
  assert.equal(trailing.result.broken, false);
});

test("4. security_events debounce flapping across timeouts and transient clean probes", { skip }, async () => {
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
       VALUES ('com.example/flap', 'com-example--flap', 'Flap', 'An example MCP server with a long enough description.', 'example.com', 0, '', '1.0.0', 'https://github.com/x/y', ?, 1, 0, ?)`,
    )
    .run(iso(T0), iso(T0));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('com.example/flap', 'https://flap.example.com/mcp', 'streamable-http', 'flap.example.com', ?)")
    .run(iso(T0 - 60_000));

  const runWith = async (mode, at) => {
    d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(at - 60_000));
    await withFetch(
      (url, init) => {
        if (mode === "timeout") {
          return Promise.reject(new DOMException("timeout", "TimeoutError"));
        }
        const headers = mode === "hsts" ? { "strict-transport-security": "max-age=31536000" } : {};
        if (url === "https://flap.example.com/mcp" && init.method === "POST") {
          const body = JSON.parse(init.body);
          if (body.method === "server/discover") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
              }),
              { status: 200, headers: { "content-type": "application/json", ...headers } },
            );
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", description: "Ping" }] } }), {
            status: 200,
            headers: { "content-type": "application/json", ...headers },
          });
        }
        return new Response("missing", { status: 404 });
      },
      () => runProbeCycle(d, { now: () => at, rng, probe: watchRemotes }),
    );
  };

  const eventCount = () => d.raw.prepare("SELECT COUNT(*) n FROM security_events WHERE rule_id = 'transport_hsts_missing'").get().n;
  const currentFlags = () => JSON.parse(d.raw.prepare("SELECT security_flags_json FROM remotes").get().security_flags_json || "[]");

  // 1. Initial probe without HSTS -> 1 event.
  await runWith("no_hsts", T0);
  assert.equal(eventCount(), 1);

  // 2. Transient timeout -> must NOT clear existing flags.
  await runWith("timeout", T0 + 600_000);
  assert.ok(currentFlags().some((f) => f.rule_id === "transport_hsts_missing"));

  // 3. Back to normal without HSTS -> still 1 event (no flap!).
  await runWith("no_hsts", T0 + 1_200_000);
  assert.equal(eventCount(), 1);

  // 4. One transient clean probe with HSTS -> kept pending clear (misses: 1).
  await runWith("hsts", T0 + 1_800_000);
  assert.ok(currentFlags().some((f) => f.rule_id === "transport_hsts_missing"));

  // 5. Missing HSTS again -> resets misses, still 1 event (no flap!).
  await runWith("no_hsts", T0 + 2_400_000);
  assert.equal(eventCount(), 1);

  // 6-8. Three consecutive clean probes with HSTS -> genuinely cleared.
  await runWith("hsts", T0 + 3_000_000);
  await runWith("hsts", T0 + 3_600_000);
  await runWith("hsts", T0 + 4_200_000);
  assert.equal(currentFlags().some((f) => f.rule_id === "transport_hsts_missing"), false);

  // 9. Regresses after being cleanly cleared -> emits 1 new event (total 2).
  await runWith("no_hsts", T0 + 4_800_000);
  assert.equal(eventCount(), 2);
});

test("5. newly discovered remotes spread within 1 hour and never-checked remotes are not starved behind tier 2", { skip }, async () => {
  assert.ok(DISCOVER_SPREAD_MS <= 3600_000, `expected DISCOVER_SPREAD_MS <= 1h, got ${DISCOVER_SPREAD_MS}`);
  const lastSpread = Date.parse(spreadNextCheckAt(T0, 999, 1000)) - T0;
  assert.ok(lastSpread < 3600_000);

  const d = createFakeD1(sqlite);
  const insertServer = d.raw.prepare(
    `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at)
     VALUES (?, ?, ?, 'An example MCP server with a long enough description.', 'example.com', ?, '', '1.0.0', 'https://github.com/x/y', ?, ?, 0, ?)`,
  );
  const insertRemote = d.raw.prepare(
    "INSERT INTO remotes (server_name, url, transport, host, last_checked_at, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?, ?)",
  );

  // Tier 1 official server (already checked).
  insertServer.run("com.official/t1", "com-official--t1", "T1", 1, iso(T0), 1, iso(T0));
  insertRemote.run("com.official/t1", "https://t1.example.com/mcp", "t1.example.com", iso(T0 - 600_000), iso(T0 - 1_000));

  // Shared host with 3 already-checked Tier 2 remotes AND 1 never-checked Tier 3 remote.
  for (let i = 1; i <= 3; i++) {
    insertServer.run(`com.shared/t2-${i}`, `com-shared--t2-${i}`, `T2-${i}`, 0, iso(T0), 2, iso(T0));
    insertRemote.run(`com.shared/t2-${i}`, `https://shared.example.com/t2-${i}`, "shared.example.com", iso(T0 - 3600_000), iso(T0 - 10_000 + i * 1000));
  }
  insertServer.run("com.shared/t3-new", "com-shared--t3-new", "T3 New", 0, iso(T0), 3, iso(T0));
  insertRemote.run("com.shared/t3-new", "https://shared.example.com/t3-new", "shared.example.com", null, iso(T0 - 500));

  const { results } = await d.prepare(DUE_SQL).bind(iso(T0), 100).all();
  // Tier 1 stays first, then never-checked Tier 3 ahead of already-checked Tier 2!
  assert.equal(results[0].server_name, "com.official/t1");
  assert.equal(results[1].server_name, "com.shared/t3-new");

  // With perHost = 2, the never-checked Tier 3 remote is selected instead of starved by Tier 2!
  const { batch } = selectBatch(results, { budget: 10, perHost: 2 });
  assert.ok(batch.some((r) => r.server_name === "com.shared/t3-new"));
});

test("6. watchRemotes preserves WWW-Authenticate header so unauth_destructive_tool stays suppressed", async () => {
  const run = await withFetch(
    (url, init) => {
      if (url === "https://auth-tools.example.com/mcp" && init.method === "POST") {
        const body = JSON.parse(init.body);
        const headers = {
          "content-type": "application/json",
          "strict-transport-security": "max-age=31536000",
          "www-authenticate": 'Bearer resource_metadata="https://auth-tools.example.com/.well-known/oauth-protected-resource"',
        };
        if (body.method === "server/discover") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
            }),
            { status: 200, headers },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "destroy", description: "Destroy resource", annotations: { destructiveHint: true } }] },
          }),
          { status: 200, headers },
        );
      }
      return new Response("missing", { status: 404 });
    },
    () => watchRemotes([{ url: "https://auth-tools.example.com/mcp", type: "streamable-http" }]),
  );
  assert.deepEqual(run.result.results[0].trustFlags, []);
});

test("7. reconcileTrustFlags does not clear oauth or tool flags when those secondary checks did not complete", () => {
  const prev = [
    { rule_id: "oauth_metadata_invalid", severity: "medium" },
    { rule_id: "tool_desc_override_directive", severity: "high" },
    { rule_id: "transport_hsts_missing", severity: "info" },
  ];
  let state = prev;
  for (let i = 0; i < 4; i++) {
    state = trustSignals.reconcileTrustFlags(state, [], {
      answered: true,
      oauthChecked: false,
      toolsChecked: false,
    }).flags;
  }
  const remaining = state.map((f) => f.rule_id);
  assert.deepEqual(remaining, ["oauth_metadata_invalid", "tool_desc_override_directive"]);
});
