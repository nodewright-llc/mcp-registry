// scripts/seed-tracked.mjs: the tier rules of spec §4.2, the 1,000-remote cap,
// and the generated seed SQL (escaping, idempotent re-apply against the real
// migrations). The committed status/tracked.json must also be valid.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildSeedSql, capTracked, sqlString, tierFor, trackedEntry } from "../scripts/seed-tracked.mjs";
import { registryStatus, tierFor as classifyTierFor } from "../status/src/classify.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
import { isValidSlug } from "../status/src/slug.mjs";

const NOW = Date.parse("2026-12-12T00:00:00Z");
const sqlite = await loadSqlite();

function item(name, { remotes = [{ type: "streamable-http", url: "https://x.example.com/mcp" }], repo = "https://github.com/o/r", title = "T", description = "D", updatedAt = "2026-11-01T00:00:00Z", status = "active" } = {}) {
  return {
    server: { name, title, description, version: "1.0.0", repository: repo ? { url: repo, source: "github" } : undefined, remotes },
    _meta: { "io.modelcontextprotocol.registry/official": { status, updatedAt } },
  };
}

test("tierFor still behaves after the move into status/src/classify.mjs", () => {
  assert.equal(tierFor, classifyTierFor);
  assert.equal(registryStatus(item("com.stripe/mcp", { status: "deprecated" })), "deprecated");
  assert.equal(registryStatus(item("com.stripe/mcp", { status: "deleted" })), "deleted");
});

test("tier 1 = exact official namespace with remotes", () => {
  assert.equal(tierFor(item("com.stripe/mcp"), NOW), 1);
  assert.equal(tierFor(item("com.stripe.evil/mcp"), NOW), 2, "look-alike namespace is not tier 1");
  assert.equal(tierFor(item("com.stripe/mcp", { remotes: [] }), NOW), null, "no remotes, nothing to check");
  assert.equal(tierFor(item("com.stripe/mcp", { status: "deleted" }), NOW), null);
});

test("template, http, private and duplicate remote URLs are never tracked", () => {
  const remotes = [
    { type: "streamable-http", url: "https://{region}.stripe.com/mcp" },
    { type: "streamable-http", url: "http://mcp.stripe.com" },
    { type: "streamable-http", url: "https://10.0.0.1/mcp" },
    { type: "streamable-http", url: "https://mcp.stripe.com/mcp" },
    { type: "sse", url: "https://mcp.stripe.com/mcp" },
  ];
  assert.deepEqual(trackedEntry(item("com.stripe/mcp", { remotes }), 1, "x").remotes, [{ url: "https://mcp.stripe.com/mcp", transport: "streamable-http" }]);
  assert.equal(tierFor(item("com.stripe/mcp", { remotes: remotes.slice(0, 3) }), NOW), null, "nothing checkable");
});

test("tier 2 = active, documented, repository, updated within 180 days, not a test name", () => {
  assert.equal(tierFor(item("io.github.a/tool"), NOW), 2);
  assert.equal(tierFor(item("io.github.a/tool", { repo: null }), NOW), 3, "no repository is long-tail");
  assert.equal(tierFor(item("io.github.a/tool", { title: null, description: null }), NOW), 3, "no title or description is long-tail");
  assert.equal(tierFor(item("io.github.a/tool", { updatedAt: "2026-01-01T00:00:00Z" }), NOW), 3, "stale is long-tail");
  for (const word of ["test", "sample", "demo", "example", "template"]) {
    assert.equal(tierFor(item(`io.github.a/my-${word}-server`), NOW), null, word);
  }
});

test("the remote cap keeps tier 1 first, then the newest tier 2", () => {
  const e = (name, tier, n, updatedAt) => ({ name, tier, updatedAt, remotes: Array.from({ length: n }, (_, i) => ({ url: `https://${name}.example.com/${i}`, transport: "sse" })) });
  const kept = capTracked([e("old2", 2, 3, "2026-01-01"), e("new2", 2, 3, "2026-12-01"), e("t1", 1, 4, "2025-01-01")], 7);
  assert.deepEqual(kept.map((x) => x.name), ["t1", "new2"]);
});

test("SQL literals escape quotes and drop control characters", () => {
  assert.equal(sqlString("it's"), "'it''s'");
  assert.equal(sqlString(null), "NULL");
  assert.equal(sqlString(3), "3");
  assert.equal(sqlString("a\u0000b"), "'ab'");
});

test("seed SQL loads into the real schema, survives hostile text, and re-applies cleanly", { skip: sqlite ? false : "node:sqlite unavailable" }, () => {
  const evil = "x'); DROP TABLE servers; --";
  const tracked = {
    servers: [
      trackedEntry(item("com.stripe/mcp", { title: evil, description: evil }), 1, "official"),
      trackedEntry(item("io.github.Foo/bar", { remotes: [{ type: "sse", url: "https://foo.example.com/sse" }] }), 2, "rule"),
      trackedEntry(item("io.github.foo/bar"), 2, "rule"),
    ],
  };
  const d = createFakeD1(sqlite);
  const sql = buildSeedSql(tracked, "2026-12-12T00:00:00.000Z");
  d.raw.exec(sql);
  d.raw.exec(sql); // idempotent
  const servers = d.raw.prepare("SELECT name, slug, title, official, vendor_keys, tier FROM servers ORDER BY name").all().map((r) => ({ ...r }));
  assert.equal(servers.length, 3);
  assert.equal(servers.find((s) => s.name === "com.stripe/mcp").title, evil);
  assert.equal(servers.find((s) => s.name === "com.stripe/mcp").vendor_keys, ",stripe,");
  assert.deepEqual(servers.map((s) => s.slug).sort(), ["com-stripe--mcp", "io-github-foo--bar", "io-github-foo--bar-2"]);
  assert.ok(servers.every((s) => isValidSlug(s.slug)));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, 3);
  // A re-seed keeps check history.
  d.raw.exec("UPDATE remotes SET state = 'up', consecutive_successes = 5");
  d.raw.exec(sql);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE state = 'up'").get().n, 3);
});

test("the committed status/tracked.json is valid", () => {
  const tracked = JSON.parse(readFileSync(new URL("../status/tracked.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(tracked.servers));
  const names = new Set();
  let remotes = 0;
  for (const s of tracked.servers) {
    assert.equal(typeof s.name, "string");
    assert.ok(!names.has(s.name), `duplicate ${s.name}`);
    names.add(s.name);
    assert.ok([1, 2, 3].includes(s.tier), s.name);
    assert.ok(Array.isArray(s.remotes) && s.remotes.length > 0, s.name);
    for (const r of s.remotes) assert.match(r.url, /^https:\/\//, s.name);
    remotes += s.remotes.length;
  }
  assert.ok(remotes <= 1000, `${remotes} remotes`);
});
