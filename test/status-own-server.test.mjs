// Shift-left regression: NodeWright's own server must resolve in the provenance
// API and be tracked by discovery even when D1 does not contain it yet.
import test from "node:test";
import assert from "node:assert/strict";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { discoverServers } from "../status/src/daily.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-28T12:00:00.000Z");
const OWN = "io.github.nodewright-llc/mcp-registry";
const OWN_URL = "https://mcp.nodewright.com/mcp";

const ownEntry = {
  server: {
    name: OWN,
    title: "NodeWright Registry",
    version: "0.4.0",
    repository: { url: "https://github.com/nodewright-llc/mcp-registry", source: "github" },
    remotes: [{ type: "streamable-http", url: OWN_URL }],
  },
  _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
};

async function ownLookup(name) {
  return name === OWN ? ownEntry : null;
}

async function get(db, query) {
  const res = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/api/provenance.json?" + query),
    { STATUS_DB: db },
    null,
    { now: () => T0, registryLookup: ownLookup },
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}

test("provenance resolves NodeWright's own server by name, slug, url, and batch when D1 lacks it", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  for (const q of ["server=" + encodeURIComponent(OWN), "server=io-github-nodewright-llc--mcp-registry", "url=" + encodeURIComponent(OWN_URL)]) {
    const r = await get(db, q);
    assert.equal(r.status, 200, q);
    assert.equal(r.body.server.name, OWN, q);
    assert.equal(r.body.server.remote_url, OWN_URL, q);
  }
  const batch = await get(db, "servers=" + encodeURIComponent(OWN + ",com.example/missing"));
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.servers.map((s) => s.name), [OWN]);
  assert.deepEqual(batch.body.not_found, ["com.example/missing"]);

  const other = await get(db, "server=com.example%2Fmissing");
  assert.equal(other.status, 404);
  const otherUrl = await get(db, "url=" + encodeURIComponent("https://missing.example.com/mcp"));
  assert.equal(otherUrl.status, 404);
});

test("provenance keeps 404 for NodeWright's own server when the registry no longer lists its remote", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  const res = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/api/provenance.json?server=" + encodeURIComponent(OWN)),
    { STATUS_DB: db },
    null,
    { now: () => T0, registryLookup: async () => null },
  );
  assert.equal(res.status, 404);
});

test("discovery tracks NodeWright's own server when it is missing, and leaves it alone once tracked", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  const emptyPage = async () => ({ servers: [], metadata: {} });
  let lookups = 0;
  const lookup = async () => {
    lookups++;
    return ownEntry;
  };
  await discoverServers(db, T0, { fetchPage: emptyPage, ownServerLookup: lookup });
  const servers = db.raw.prepare("SELECT name, slug, tier FROM servers WHERE name = ?").all(OWN).map((r) => ({ ...r }));
  assert.equal(servers.length, 1);
  assert.equal(servers[0].slug, "io-github-nodewright-llc--mcp-registry");
  const remotes = db.raw.prepare("SELECT url FROM remotes WHERE server_name = ?").all(OWN).map((r) => r.url);
  assert.deepEqual(remotes, [OWN_URL]);

  await discoverServers(db, T0 + 15 * 60_000, { fetchPage: emptyPage, ownServerLookup: lookup });
  assert.equal(lookups, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM remotes WHERE server_name = ?").get(OWN).n, 1);
});

test("url fallback does not bypass a stored opted-out NodeWright server row", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  db.raw.prepare("INSERT INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, 1, ?)").run(OWN, "io-github-nodewright-llc--mcp-registry", new Date(T0).toISOString());
  const r = await get(db, "url=" + encodeURIComponent(OWN_URL));
  assert.equal(r.status, 404);
});

test("name, slug, and batch fallbacks do not resurrect a stored removed NodeWright server row", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  db.raw.prepare("INSERT INTO servers (name, slug, tier, opted_out, removed_at, added_at) VALUES (?, ?, 1, 1, ?, ?)").run(OWN, "io-github-nodewright-llc--mcp-registry", new Date(T0).toISOString(), new Date(T0).toISOString());
  for (const q of ["server=" + encodeURIComponent(OWN), "server=io-github-nodewright-llc--mcp-registry"]) {
    const r = await get(db, q);
    assert.equal(r.status, 404, q);
  }
  const batch = await get(db, "servers=" + encodeURIComponent(OWN));
  assert.equal(batch.body.servers.length, 0);
  assert.deepEqual(batch.body.not_found, [OWN]);
});
