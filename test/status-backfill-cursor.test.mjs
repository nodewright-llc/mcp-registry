import assert from "node:assert/strict";
import test from "node:test";
import { DISCOVERY_MAX_NEW_SERVERS_PER_DAY } from "../status/src/config.mjs";
import { discoverServers } from "../status/src/daily.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const HOUR = 3600_000;
const DAY = 24 * HOUR;

function item(key) {
  return {
    server: {
      name: `io.github.lantern/${key}`,
      title: "Lantern",
      version: "1.0.0",
      remotes: [{ type: "streamable-http", url: `https://${key}.example.com/mcp` }],
    },
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, updatedAt: "2026-12-11T00:00:00Z" } },
  };
}

function fixture(t, used) {
  const d = createFakeD1(sqlite);
  t.after(() => d.raw.close());
  d.raw.prepare("INSERT INTO meta(key,value) VALUES ('discover_backfill_cursor','saved-page'),('discover_day','2026-12-12'),('discover_day_count',?)").run(String(used));
  return d;
}

function meta(d) {
  return Object.fromEntries(d.raw.prepare("SELECT key,value FROM meta").all().map((r) => [r.key, r.value]));
}

for (const next of ["next-page", null]) {
  test("backfill revisits dropped servers after the daily cap, next cursor " + next, { skip }, async (t) => {
    const d = fixture(t, DISCOVERY_MAX_NEW_SERVERS_PER_DAY - 1);
    const servers = [item("alpha"), item("beta")];
    const reads = [];
    const fetchPage = async (q) => {
      if (q.updated_since) return { servers: [], metadata: { nextCursor: "recent-next" } };
      reads.push(q.cursor);
      if (q.cursor === "saved-page") return { servers, metadata: next ? { nextCursor: next } : {} };
      return { servers: [], metadata: { nextCursor: q.cursor + "-" } };
    };

    const first = await discoverServers(d, T0, { fetchPage });
    assert.equal(first.inserted, 1);
    assert.equal(meta(d).discover_backfill_cursor, "saved-page");

    reads.length = 0;
    const sameDay = await discoverServers(d, T0 + HOUR, { fetchPage });
    assert.equal(sameDay.inserted, 0);
    assert.equal(reads[0], "saved-page");
    assert.equal(meta(d).discover_backfill_cursor, "saved-page");

    const tomorrow = await discoverServers(d, T0 + DAY, { fetchPage });
    assert.equal(tomorrow.inserted, 1);
    assert.deepEqual(
      d.raw.prepare("SELECT name FROM servers ORDER BY name").all().map((r) => r.name),
      ["io.github.lantern/alpha", "io.github.lantern/beta"],
    );
    if (next) {
      assert.match(meta(d).discover_backfill_cursor, /^next-page-+$/);
    } else {
      assert.equal(meta(d).discover_backfill_cursor, null);
    }
  });
}

test("backfill holds its cursor for a dropped server also seen in the recent pass", { skip }, async (t) => {
  const d = fixture(t, DISCOVERY_MAX_NEW_SERVERS_PER_DAY);
  const shared = item("shared");
  await discoverServers(d, T0, {
    fetchPage: async (q) => q.updated_since
      ? { servers: [shared], metadata: {} }
      : { servers: q.cursor === "saved-page" ? [shared] : [], metadata: { nextCursor: "next-page" } },
  });
  assert.equal(meta(d).discover_backfill_cursor, "saved-page");
  assert.equal(meta(d).discover_recent_since, "2026-12-12T00:00:00Z");
});

test("backfill advances when the daily cap admits every candidate", { skip }, async (t) => {
  const d = fixture(t, DISCOVERY_MAX_NEW_SERVERS_PER_DAY - 1);
  const alpha = item("alpha");
  const duplicate = item("duplicate");
  duplicate.server.remotes = alpha.server.remotes;
  const out = await discoverServers(d, T0, {
    fetchPage: async (q) => q.updated_since
      ? { servers: [], metadata: {} }
      : { servers: q.cursor === "saved-page" ? [alpha, duplicate, alpha] : [], metadata: { nextCursor: "next-page" } },
  });
  assert.equal(out.inserted, 1);
  assert.equal(meta(d).discover_backfill_cursor, "next-page");
});
