import test from "node:test";
import assert from "node:assert/strict";
import { SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { parseProvenanceQuery, provenanceCacheSuffix, normalizeRemoteUrl } from "../status/src/provenance.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const T0 = Date.parse("2026-12-27T18:00:00.000Z");

// Current registry remotes for the seeded fixtures. Provenance only exposes
// remotes the registry still lists, so tests stub the lookup and stay offline.
const FIXTURE_REGISTRY_REMOTES = {
  "com.stripe/mcp": [{ url: "https://mcp.stripe.com" }],
  "io.github.alice/spoof": [{ url: "https://spoof.example.com/mcp" }],
  "io.github.bob/opted-out": [{ url: "https://bob.example.com/mcp" }],
  "io.github.carol/partial-oo": [
    { url: "https://api.blocked.example.com/mcp" },
    { url: "https://visible.carol.example.com/mcp" },
  ],
};
async function fixtureRegistryLookup(name) {
  const remotes = FIXTURE_REGISTRY_REMOTES[name];
  if (!remotes) return null;
  const repos = {
    "com.stripe/mcp": "https://github.com/stripe/agent-toolkit",
    "io.github.alice/spoof": "https://github.com/mallory/spoof",
    "io.github.bob/opted-out": "https://github.com/bob/opted-out",
    "io.github.carol/partial-oo": "https://github.com/carol/partial-oo",
  };
  return { server: { remotes, ...(repos[name] ? { repository: { url: repos[name] } } : {}) } };
}

async function req(db, path, { method = "GET", cache = null, registryLookup = fixtureRegistryLookup } = {}) {
  const res = await handleStatusRequest(
    new Request(`https://mcp.nodewright.com${path}`, { method }),
    { STATUS_DB: db },
    null,
    { now: () => T0, cache, registryLookup },
  );
  return { status: res.status, headers: res.headers, body: await res.text() };
}

test("parseProvenanceQuery and provenanceCacheSuffix validate, reject credentials, and canonicalize queries", () => {
  assert.equal(normalizeRemoteUrl("HTTPS://MCP.Stripe.COM/v1/"), "https://mcp.stripe.com/v1/");
  assert.equal(normalizeRemoteUrl("javascript:alert(1)"), null);
  assert.equal(normalizeRemoteUrl("ftp://example.com"), null);
  // Shift-left regression: reject URLs with embedded credentials or query strings
  assert.equal(normalizeRemoteUrl("https://user:secret@mcp.stripe.com/v1"), null);
  assert.equal(normalizeRemoteUrl("https://token@mcp.stripe.com/v1"), null);
  assert.equal(normalizeRemoteUrl("https://mcp.stripe.com/v1?api_key=secret"), null);

  const missing = parseProvenanceQuery(new URL("https://mcp.nodewright.com/status/api/provenance.json"));
  assert.equal(missing.error, "missing_query");
  assert.equal(missing.status, 400);

  const ambiguous = parseProvenanceQuery(new URL("https://mcp.nodewright.com/status/api/provenance.json?server=a&url=https://a.test"));
  assert.equal(ambiguous.error, "ambiguous_query");
  assert.equal(ambiguous.status, 400);

  const tooMany = Array.from({ length: 51 }, (_, i) => `s-${i}`).join(",");
  const cap = parseProvenanceQuery(new URL(`https://mcp.nodewright.com/status/api/provenance.json?servers=${tooMany}`));
  assert.equal(cap.error, "too_many_servers");
  assert.equal(cap.status, 400);

  assert.equal(
    provenanceCacheSuffix(new URL("https://mcp.nodewright.com/status/api/provenance.json?server=Com.Stripe/MCP&utm=1")),
    "?server=Com.Stripe%2FMCP",
  );
  assert.equal(
    provenanceCacheSuffix(new URL("https://mcp.nodewright.com/status/api/provenance.json?servers=b,a,b")),
    "?servers=a%2Cb",
  );
});

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite requires Node >= 22.13";

function seedFixture(d) {
  const now = new Date(T0).toISOString();
  const recent = new Date(T0 - 60_000).toISOString();

  d.raw.exec(`
    INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, tier, opted_out, added_at)
    VALUES
      ('com.stripe/mcp', 'com-stripe--mcp', 'Stripe MCP', 'Official Stripe MCP server', 'stripe.com', 1, ',stripe,', '1.2.0', 'https://github.com/stripe/agent-toolkit', 1, 0, '${now}'),
      ('io.github.alice/spoof', 'io-github-alice--spoof', 'Spoofed Server', 'Mismatched repo owner', 'github.com/alice', 1, '', '0.1.0', 'https://github.com/mallory/spoof', 3, 0, '${now}'),
      ('io.github.bob/opted-out', 'io-github-bob--opted-out', 'Opted Out', 'Opted out server', 'github.com/bob', 0, '', '0.1.0', 'https://github.com/bob/opted-out', 3, 1, '${now}'),
      ('io.github.carol/partial-oo', 'io-github-carol--partial-oo', 'Partial Opted Out', 'One host opted out, one visible', 'github.com/carol', 0, '', '0.1.0', 'https://github.com/carol/partial-oo', 3, 0, '${now}');

    INSERT INTO slug_aliases (old_slug, name) VALUES ('stripe-legacy', 'com.stripe/mcp');
    INSERT INTO optouts (host, added_at, note) VALUES ('blocked.example.com', '${now}', 'owner request');

    INSERT INTO remotes (id, server_name, url, transport, host, state, last_checked_at, last_ok_at, last_state_change_at, last_http_status, last_latency_ms, last_auth_hint, next_check_at, spec_version, tool_count, list_hash, tools_checked_at, security_flags_json, security_checked_at)
    VALUES
      (1, 'com.stripe/mcp', 'https://mcp.stripe.com', 'streamable-http', 'mcp.stripe.com', 'up', '${recent}', '${recent}', '${recent}', 200, 120, 'oauth', '${now}', '2025-03-26', 24, 'sha256:abc123', '${recent}', '[{"rule_id":"secret_pattern","severity":"high"}]', '${recent}'),
      (2, 'io.github.alice/spoof', 'https://spoof.example.com/mcp', 'streamable-http', 'spoof.example.com', 'up', '${recent}', '${recent}', '${recent}', 200, 95, 'none', '${now}', '2025-03-26', 3, 'sha256:def456', '${recent}', '[{"rule_id":"prompt_injection","severity":"high"}]', '${recent}'),
      (3, 'io.github.bob/opted-out', 'https://bob.example.com/mcp', 'streamable-http', 'bob.example.com', 'up', '${recent}', '${recent}', '${recent}', 200, 50, 'none', '${now}', '2025-03-26', 1, 'sha256:bob111', '${recent}', NULL, NULL),
      (4, 'io.github.carol/partial-oo', 'https://api.blocked.example.com/mcp', 'streamable-http', 'api.blocked.example.com', 'up', '${recent}', '${recent}', '${recent}', 200, 50, 'none', '${now}', '2025-03-26', 2, 'sha256:carol1', '${recent}', NULL, NULL),
      (5, 'io.github.carol/partial-oo', 'https://visible.carol.example.com/mcp', 'streamable-http', 'visible.carol.example.com', 'up', '${recent}', '${recent}', '${recent}', 200, 50, 'none', '${now}', '2025-03-26', 2, 'sha256:carol2', '${recent}', NULL, NULL);

    INSERT INTO tool_changes (id, remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, previous_hash, list_hash, previous_list_hash, tool_count, fields_json)
    VALUES
      (10, 1, 'com.stripe/mcp', '${recent}', '2025-03-26', 'changed', 'create_invoice', 'h2', 'h1', 'sha256:abc123', 'sha256:old000', 24, '["inputSchema"]');

    INSERT INTO security_events (remote_id, server_name, seen_at, rule_id, severity, list_hash)
    VALUES
      (1, 'com.stripe/mcp', '${recent}', 'secret_pattern', 'high', 'sha256:abc123'),
      (2, 'io.github.alice/spoof', '${recent}', 'prompt_injection', 'high', 'sha256:def456');
  `);
}

test("GET /status/api/provenance.json supports server, slug, alias, url, and batch lookups without leaking security signals", { skip }, async () => {
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
  const d = createFakeD1(sqlite);
  seedFixture(d);

  const byName = await req(d, "/status/api/provenance.json?server=com.stripe/mcp");
  assert.equal(byName.status, 200);
  assert.equal(byName.headers.get("access-control-allow-origin"), "*");
  const data = JSON.parse(byName.body);
  assert.equal(data.server.id, "com.stripe/mcp");
  assert.equal(data.server.slug, "com-stripe--mcp");
  assert.equal(data.server.remote_url, "https://mcp.stripe.com");
  assert.equal(data.server.repo_url, "https://github.com/stripe/agent-toolkit");
  assert.equal(data.server.official, true);
  assert.equal(data.server.repo_owner_mismatch, false);
  assert.equal(data.server.tier, 1);
  assert.equal(data.server.status, "up");
  assert.equal(data.server.auth_mode, "oauth");
  assert.equal(data.server.tool_count, 24);
  assert.equal(data.server.schema_hash, "sha256:abc123");
  assert.equal(data.server.recent_changes.length, 1);
  assert.equal(data.server.recent_changes[0].tool_name, "create_invoice");
  assert.ok(data.server.observed_at);

  // Guardrail: zero private security-signal leakage anywhere in JSON body
  assert.doesNotMatch(byName.body, /security_flags|security_checked_at|security_events|secret_pattern|prompt_injection/i);

  // Lookup by slug and legacy alias
  assert.equal(JSON.parse((await req(d, "/status/api/provenance.json?server=com-stripe--mcp")).body).server.id, "com.stripe/mcp");
  assert.equal(JSON.parse((await req(d, "/status/api/provenance.json?server=stripe-legacy")).body).server.id, "com.stripe/mcp");

  // Lookup by remote URL (trailing slash + uppercase host normalized)
  const byUrl = await req(d, "/status/api/provenance.json?url=HTTPS://MCP.STRIPE.COM/");
  assert.equal(byUrl.status, 200);
  assert.equal(JSON.parse(byUrl.body).server.id, "com.stripe/mcp");

  // Shift-left regression: partial host opt-out on ?url= returns opted_out instead of falling back to another remote
  const partialOo = await req(d, "/status/api/provenance.json?url=https://api.blocked.example.com/mcp");
  assert.equal(partialOo.status, 200);
  assert.equal(JSON.parse(partialOo.body).server.opted_out, true);
  assert.equal("remote_url" in JSON.parse(partialOo.body).server, false);

  // Repo-owner mismatch server: repo_owner_mismatch=true and official=false even if DB official=1
  const spoof = await req(d, "/status/api/provenance.json?server=io.github.alice/spoof");
  assert.equal(spoof.status, 200);
  const spoofData = JSON.parse(spoof.body);
  assert.equal(spoofData.server.repo_owner_mismatch, true);
  assert.equal(spoofData.server.official, false);
  assert.doesNotMatch(spoof.body, /security_flags|prompt_injection/i);

  // Batch lookup with missing item and opted-out server
  const batch = await req(d, "/status/api/provenance.json?servers=com.stripe/mcp,io.github.bob/opted-out,missing/server");
  assert.equal(batch.status, 200);
  const batchData = JSON.parse(batch.body);
  assert.equal(batchData.servers.length, 2);
  assert.deepEqual(batchData.not_found, ["missing/server"]);
  const bob = batchData.servers.find((s) => s.id === "io.github.bob/opted-out");
  assert.equal(bob.opted_out, true);
  assert.equal("schema_hash" in bob, false);

  // Shift-left regression: 404 never echoes raw query/URL and URL 404 is no-store; credentials in ?url= return 400
  const credUrl = await req(d, "/status/api/provenance.json?url=https://user:topsecret@mcp.stripe.com");
  assert.equal(credUrl.status, 400);
  assert.doesNotMatch(credUrl.body, /topsecret/);

  const missUrl = await req(d, "/status/api/provenance.json?url=https://unknown.example.com/secret-path");
  assert.equal(missUrl.status, 404);
  assert.equal(missUrl.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(missUrl.body, /secret-path/);

  assert.equal((await req(d, "/status/api/provenance.json")).status, 400);
  assert.equal((await req(d, "/status/api/provenance.json?url=javascript:alert(1)")).status, 400);
  assert.equal((await req(d, "/status/api/provenance.json?server=' OR '1'='1")).status, 404);
  const preflight = await req(d, "/status/api/provenance.json", { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
});

test("handleStatusRequest isolates cache entries per provenance query", { skip }, async () => {
  const d = createFakeD1(sqlite);
  seedFixture(d);
  const store = new Map();
  const cache = {
    async match(request) {
      return store.get(request.url)?.clone();
    },
    async put(request, response) {
      store.set(request.url, response.clone());
    },
  };

  const r1 = await req(d, "/status/api/provenance.json?server=com.stripe/mcp", { cache });
  const r2 = await req(d, "/status/api/provenance.json?server=io.github.alice/spoof", { cache });
  const r3 = await req(d, "/status/api/provenance.json?server=com.stripe/mcp&utm=ignored", { cache });

  assert.equal(JSON.parse(r1.body).server.id, "com.stripe/mcp");
  assert.equal(JSON.parse(r2.body).server.id, "io.github.alice/spoof");
  assert.equal(JSON.parse(r3.body).server.id, "com.stripe/mcp");
  assert.equal(store.size, 2);
});

// ---- Round 2 shift-left regressions ----

test("provenance omits retired remotes that the registry no longer lists", { skip }, async () => {
  const d = createFakeD1(sqlite);
  seedFixture(d);
  const recent = new Date(T0 - 60_000).toISOString();
  const now = new Date(T0).toISOString();
  d.raw.exec(`
    INSERT INTO remotes (id, server_name, url, transport, host, state, last_checked_at, last_ok_at, last_state_change_at, last_http_status, last_latency_ms, last_auth_hint, next_check_at, spec_version, tool_count, list_hash, tools_checked_at)
    VALUES (6, 'com.stripe/mcp', 'https://mcp.stripe.com/v2', 'streamable-http', 'mcp.stripe.com', 'up', '${recent}', '${recent}', '${recent}', 200, 100, 'oauth', '${now}', '2025-03-26', 30, 'sha256:new999', '${recent}');
  `);
  const registryLookup = async (name) => {
    if (name === "com.stripe/mcp") return { server: { remotes: [{ url: "https://mcp.stripe.com/v2" }], repository: { url: "https://github.com/stripe/agent-toolkit" } } };
    return { remotes: [] };
  };
  const res = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/api/provenance.json?server=com.stripe/mcp"),
    { STATUS_DB: d },
    null,
    { now: () => T0, cache: null, registryLookup },
  );
  assert.equal(res.status, 200);
  const body = JSON.parse(await res.text());
  const urls = body.server.remotes.map((r) => r.url);
  assert.deepEqual(urls, ["https://mcp.stripe.com/v2"], "retired remote must not be exposed as live");
  assert.equal(body.server.remote_url, "https://mcp.stripe.com/v2");
  assert.equal(body.server.schema_hash, "sha256:new999");

  const byOldUrl = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/api/provenance.json?url=https://mcp.stripe.com"),
    { STATUS_DB: d },
    null,
    { now: () => T0, cache: null, registryLookup },
  );
  assert.equal(byOldUrl.status, 404, "a retired endpoint URL must not resolve as live");
});

test("provenance rethrows unexpected tool_changes errors but tolerates a missing table", { skip }, async () => {
  const d = createFakeD1(sqlite);
  seedFixture(d);
  const registryLookup = async () => ({ server: { remotes: [{ url: "https://mcp.stripe.com" }], repository: { url: "https://github.com/stripe/agent-toolkit" } } });
  const broken = {
    prepare(sql) {
      if (/FROM tool_changes/.test(sql)) {
        return {
          bind() {
            return this;
          },
          async all() {
            throw new Error("D1_ERROR: database is locked");
          },
        };
      }
      return d.prepare(sql);
    },
    batch: (...a) => d.batch?.(...a),
    exec: (...a) => d.exec?.(...a),
  };
  await assert.rejects(
    handleStatusRequest(
      new Request("https://mcp.nodewright.com/status/api/provenance.json?server=com.stripe/mcp"),
      { STATUS_DB: broken },
      null,
      { now: () => T0, cache: null, registryLookup },
    ).then(async (res) => {
      if (res.status === 500) throw new Error("propagated as 500");
      return res;
    }),
    /propagated|locked/,
  );
});
