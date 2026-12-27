
// Shift-left coverage for Codex P2s on PR #67: a mismatched repository owner
// must not leave a server in tier 1, neither after a daily metadata sync of an
// already tracked server nor when seed SQL is generated from a stale tracked
// entry that still says tier 1.
import assert from "node:assert/strict";
import test from "node:test";
import { syncRegistry } from "../status/src/daily.mjs";
import { buildSeedSql } from "../scripts/seed-tracked.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

const mismatchedName = "io.github.nodewright-llc/mcp-registry";
const matchingName = "io.github.stripe-labs/agent-toolkit";

function registryItem(name, repositoryUrl, updatedAt = "2026-12-11T00:00:00Z") {
  return {
    server: {
      name, title: "T", description: "D", version: "2.0.0",
      repository: { url: repositoryUrl, source: "github" },
      remotes: [{ type: "streamable-http", url: `https://${name.replace(/[^a-z0-9]+/gi, "-")}.example.com/mcp` }],
    },
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, updatedAt } },
  };
}

function insertTier1(d, name, slug, repositoryUrl) {
  d.raw.prepare(
    `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, added_at, meta_updated_at)
     VALUES (?, ?, 'Old', 'Old', ?, 1, ',x,', '1.0.0', ?, ?, 1, ?, ?)`,
  ).run(name, slug, name.split("/")[0], repositoryUrl, iso(T0 - 48 * 3600_000), iso(T0 - 72 * 3600_000), iso(T0 - 72 * 3600_000));
  d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)")
    .run(name, `https://${name.replace(/[^a-z0-9]+/gi, "-")}.example.com/mcp`, "example.com", iso(T0));
}

test("daily sync demotes an existing tier 1 server whose repository owner no longer matches", { skip }, async () => {
  const d = createFakeD1(sqlite);
  insertTier1(d, mismatchedName, "nw--mcp-registry", "https://github.com/nodewright-llc/mcp-registry");
  insertTier1(d, matchingName, "stripe-labs--agent-toolkit", "https://github.com/stripe-labs/agent-toolkit");
  const page = async () => ({
    servers: [
      registryItem(mismatchedName, "https://github.com/zorp/mcp-registry"),
      registryItem(matchingName, "https://github.com/stripe-labs/agent-toolkit"),
    ],
    metadata: {},
  });
  const out = await syncRegistry(d, T0, { fetchPage: page });
  await d.batch(out.statements);
  const bad = d.raw.prepare("SELECT official, vendor_keys, tier FROM servers WHERE name = ?").get(mismatchedName);
  assert.equal(bad.official, 0);
  assert.equal(bad.vendor_keys, "");
  assert.notEqual(bad.tier, 1, "mismatched server must not keep tier 1");
  assert.ok(bad.tier === 2 || bad.tier === 3);
  const good = d.raw.prepare("SELECT official, tier FROM servers WHERE name = ?").get(matchingName);
  assert.equal(good.tier, 1, "matching tier 1 server keeps tier 1");
});

test("daily sync demotes a tier 1 server already stored as mismatched and unofficial", { skip }, async () => {
  const d = createFakeD1(sqlite);
  insertTier1(d, mismatchedName, "nw--mcp-registry", "https://github.com/zorp/mcp-registry");
  d.raw.prepare("UPDATE servers SET official = 0, vendor_keys = '' WHERE name = ?").run(mismatchedName);
  const page = async () => ({ servers: [registryItem(mismatchedName, "https://github.com/zorp/mcp-registry")], metadata: {} });
  const out = await syncRegistry(d, T0, { fetchPage: page });
  await d.batch(out.statements);
  assert.notEqual(d.raw.prepare("SELECT tier FROM servers WHERE name = ?").get(mismatchedName).tier, 1);
});

test("seed SQL demotes a stale tier 1 tracked entry whose repository owner mismatches", () => {
  const stale = {
    name: mismatchedName, tier: 1, reason: "official namespace", title: "MCP Registry", description: "Search",
    version: "1.0.0", repositoryUrl: "https://github.com/zorp/mcp-registry", updatedAt: "2026-12-11T00:00:00Z",
    remotes: [{ url: "https://nw.example.com/mcp", transport: "streamable-http" }],
  };
  const flaggedStale = { ...stale, name: "io.github.acme/tools", repoOwnerMatch: false, repositoryUrl: null };
  const fine = { ...stale, name: matchingName, repositoryUrl: "https://github.com/stripe-labs/agent-toolkit" };
  const sql = buildSeedSql({ servers: [stale, flaggedStale, fine] }, "2026-12-12T00:00:00.000Z");
  const tierOf = (name) => {
    const stmt = sql.split(/\n(?=INSERT INTO servers)/).find((s) => s.includes(`'${name}'`));
    assert.ok(stmt, name);
    const values = /VALUES \((.*)\)\n/.exec(stmt)[1];
    // tier is the 11th column.
    return values.split(", ").map((v) => v.trim())[10];
  };
  assert.notEqual(tierOf(mismatchedName), "1", "stale mismatched tier 1 must be demoted");
  assert.notEqual(tierOf("io.github.acme/tools"), "1", "flagged stale tier 1 must be demoted");
  assert.equal(tierOf(matchingName), "1", "matching tier 1 stays tier 1");
});

test("daily job reclassifies stored mismatches even when the registry sync returns no updates", { skip }, async () => {
  const { runDaily } = await import("../status/src/daily.mjs");
  const d = createFakeD1(sqlite);
  insertTier1(d, mismatchedName, "nw--mcp-registry", "https://github.com/zorp/mcp-registry");
  insertTier1(d, matchingName, "stripe-labs--agent-toolkit", "https://github.com/stripe-labs/agent-toolkit");
  // Stored before this check existed: still marked official, tier 1.
  d.raw.prepare("UPDATE servers SET vendor_keys = ',nodewright,' WHERE name = ?").run(mismatchedName);
  await runDaily(d, { now: () => T0, fetchPage: async () => ({ servers: [], metadata: {} }) });
  const bad = d.raw.prepare("SELECT official, vendor_keys, tier FROM servers WHERE name = ?").get(mismatchedName);
  assert.equal(bad.official, 0, "stored mismatch loses official");
  assert.equal(bad.vendor_keys, "");
  assert.notEqual(bad.tier, 1, "stored mismatch loses tier 1");
  const good = d.raw.prepare("SELECT official, tier FROM servers WHERE name = ?").get(matchingName);
  assert.equal(good.official, 1);
  assert.equal(good.tier, 1);
});

test("git+ssh GitHub repository URLs are checked for owner mismatch", async () => {
  const { toListRelease } = await import("../lib/core.mjs");
  const rel = toListRelease({ server: { name: mismatchedName, version: "1.0.0", repository: { url: "git+ssh://git@github.com/zorp/mcp-registry.git" } } });
  assert.equal(rel.repoOwnerMatch, false);
  const same = toListRelease({ server: { name: mismatchedName, version: "1.0.0", repository: { url: "git+ssh://git@github.com/nodewright-llc/mcp-registry.git" } } });
  assert.equal("repoOwnerMatch" in same, false);
});

test("daily sync restores tier 1 when a mismatched server's repository owner matches again", { skip }, async () => {
  const d = createFakeD1(sqlite);
  insertTier1(d, mismatchedName, "nw--mcp-registry", "https://github.com/zorp/mcp-registry");
  d.raw.prepare("UPDATE servers SET official = 0, vendor_keys = '', tier = 2 WHERE name = ?").run(mismatchedName);
  const page = async () => ({ servers: [registryItem(mismatchedName, "https://github.com/nodewright-llc/mcp-registry")], metadata: {} });
  const out = await syncRegistry(d, T0, { fetchPage: page });
  await d.batch(out.statements);
  const row = d.raw.prepare("SELECT official, tier FROM servers WHERE name = ?").get(mismatchedName);
  assert.equal(row.official, 1);
  assert.equal(row.tier, 1, "corrected official server regains tier 1 eligibility");
});

test("daily sync does not promote a tier 2 server that was never mismatched", { skip }, async () => {
  const d = createFakeD1(sqlite);
  insertTier1(d, matchingName, "stripe-labs--agent-toolkit", "https://github.com/stripe-labs/agent-toolkit");
  d.raw.prepare("UPDATE servers SET tier = 2 WHERE name = ?").run(matchingName);
  const page = async () => ({ servers: [registryItem(matchingName, "https://github.com/stripe-labs/agent-toolkit")], metadata: {} });
  const out = await syncRegistry(d, T0, { fetchPage: page });
  await d.batch(out.statements);
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = ?").get(matchingName).tier, 2);
});
