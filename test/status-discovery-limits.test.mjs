import assert from "node:assert/strict";
import test from "node:test";
import * as config from "../status/src/config.mjs";
import { DISCOVERY_CRON, scheduled } from "../status/src/cron.mjs";
import { discoverServers } from "../status/src/daily.mjs";
import { PINNED_X_ADS } from "../status/src/pinned.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const DAY = 24 * 3600_000;
const OWN = "io.github.nodewright-llc/mcp-registry";

function item(name, count = 1) {
  return {
    server: {
      name,
      title: "Lantern",
      description: "Returns lantern inventory.",
      version: "1.0.0",
      repository: { url: "https://github.com/lantern/inventory", source: "github" },
      remotes: Array.from({ length: count }, (_, i) => ({
        type: "streamable-http",
        url: `https://${name.replace(/[^a-z0-9]+/gi, "-")}.example.com/mcp/${i}`,
      })),
    },
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, updatedAt: "2026-12-11T00:00:00Z" } },
  };
}

function fixture(t, tracked = 0) {
  const d = createFakeD1(sqlite);
  t.after(() => d.raw.close());
  if (tracked > 0) {
    d.raw.prepare("INSERT INTO servers (name, slug, tier, added_at) VALUES ('held/lantern', 'held--lantern', 3, ?)").run(new Date(T0).toISOString());
    d.raw.prepare(`
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?)
      INSERT INTO remotes (server_name, url, transport, host, next_check_at)
      SELECT 'held/lantern', 'https://held.example.com/mcp/' || i, 'streamable-http', 'held.example.com', '2026-12-12T00:00:00.000Z'
      FROM seq
    `).run(tracked);
  }
  const points = [];
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => {
    if (String(args[0]).includes("discovery_paused_for_usage_check")) logs.push(JSON.parse(String(args[0])));
    else warn(...args);
  };
  t.after(() => { console.warn = warn; });
  const log = console.log;
  console.log = (...args) => {
    if (!String(args[0]).startsWith("mcp-status: discover")) log(...args);
  };
  t.after(() => { console.log = log; });

  const env = { STATUS_DB: d, STATUS_METRICS: { writeDataPoint: (p) => points.push(p) } };
  async function run(servers, { now = T0, ...options } = {}) {
    let fetches = 0;
    const out = await scheduled({ cron: DISCOVERY_CRON }, env, {
      now: () => now,
      fetchPage: async () => { fetches++; return { servers, metadata: {} }; },
      ...options,
    });
    assert.equal(out?.discoverError, null);
    return { ...out.discover, fetches };
  }
  const count = (table = "remotes") => d.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const pausePoints = () => points.filter((p) => p.blobs?.[1] === "paused");
  return { d, env, run, count, logs, pausePoints };
}

test("discovery adds 3,000 new servers per UTC day and resumes the next day", { skip }, async (t) => {
  assert.equal(config.DISCOVERY_MAX_NEW_SERVERS_PER_DAY, 3000);
  const f = fixture(t);
  const make = (prefix, n) => Array.from({ length: n }, (_, i) => item(`io.github.lantern/${prefix}-${i}`));
  const first = await f.run(make("first", 1500));
  assert.equal(first.inserted, 1500);
  const second = await f.run(make("second", 1505), { now: T0 + 3600_000 });
  assert.equal(second.inserted, 1500);
  assert.equal(f.count("servers"), 3000);
  assert.equal(f.d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_day_count'").get().value, "3000");
  assert.equal((await f.run([item("io.github.lantern/extra")], { now: T0 + 7200_000 })).inserted, 0);
  assert.equal((await f.run([item("io.github.lantern/tomorrow")], { now: T0 + DAY })).inserted, 1);
  assert.equal(f.count("servers"), 3001);
});

for (const tracked of [39998, 40000, 40001]) {
  test(`discovery never goes past 40,000 tracked remotes (starting at ${tracked})`, { skip }, async (t) => {
    const f = fixture(t, tracked);
    const ack = { discoveryAckLevel: 30000 };
    await f.run([item(OWN, 3), item("io.github.lantern/last", 3)], {
      ...ack,
      pinnedXAds: true,
      ownServerLookup: async () => item(OWN, 3),
    });
    assert.equal(f.count(), Math.max(tracked, 40000));
    const servers = f.count("servers");
    // Exercise the fallback additions when the regular registry pages are empty.
    await discoverServers(f.d, T0 + DAY, {
      ...ack,
      fetchPage: async () => ({ servers: [], metadata: {} }),
      pinnedXAds: true,
      ownServerLookup: async () => item(OWN, 1),
    });
    assert.equal(f.count(), Math.max(tracked, 40000));
    assert.equal(f.count("servers"), servers);
    assert.equal(f.d.raw.prepare("SELECT COUNT(*) AS n FROM servers WHERE name = ?").get(PINNED_X_ADS.name).n, 0);
  });
}

for (const level of [20000, 30000]) {
  test(`discovery stops at ${level}, reports the pause, and resumes only after acknowledgement`, { skip }, async (t) => {
    assert.equal(config.DISCOVERY_ACK_LEVEL, 0);
    const f = fixture(t, level - 2);
    const previousAck = level === 20000 ? {} : { discoveryAckLevel: 20000 };
    const candidates = [item("io.github.lantern/a", 3), item("io.github.lantern/b")];

    f.d.raw.prepare("INSERT INTO meta (key, value) VALUES ('discover_recent_since', '2026-12-11T00:00:00Z'), ('discover_backfill_cursor', 'saved-page')").run();
    const reached = await f.run(candidates, previousAck);
    assert.equal(reached.inserted, 1);
    assert.equal(f.count(), level);
    assert.deepEqual(f.logs, [{ event: "discovery_paused_for_usage_check", tracked: level, checkpoint: level, acknowledge: "DISCOVERY_ACK_LEVEL" }]);
    assert.equal(f.pausePoints().length, 1);
    assert.deepEqual(f.pausePoints()[0].doubles, [level, level]);

    const before = f.d.raw.prepare("SELECT key, value FROM meta ORDER BY key").all();
    const meta = Object.fromEntries(before.map((r) => [r.key, r.value]));
    assert.equal(meta.discover_recent_since, "2026-12-11T00:00:00Z");
    assert.equal(meta.discover_backfill_cursor, "saved-page");

    let fallbackLookups = 0;
    const paused = await f.run(candidates, {
      ...previousAck,
      now: T0 + DAY,
      pinnedXAds: true,
      ownServerLookup: async () => { fallbackLookups++; return item(OWN); },
    });
    assert.equal(paused.inserted, 0);
    assert.equal(paused.fetches, 0);
    assert.equal(fallbackLookups, 0);
    assert.equal(f.count(), level);
    assert.deepEqual(f.d.raw.prepare("SELECT key, value FROM meta ORDER BY key").all(), before);
    assert.equal(f.logs.length, 2);
    assert.equal(f.pausePoints().length, 2);

    const invalid = await f.run(candidates, { discoveryAckLevel: 99999, now: T0 + DAY });
    assert.equal(invalid.inserted, 0);
    assert.equal(f.count(), level);

    const resumed = await f.run(candidates, { discoveryAckLevel: level, now: T0 + DAY });
    assert.equal(resumed.inserted, 1);
    assert.equal(f.count(), level + 1);
    assert.equal(f.logs.length, 3, "resuming does not report another pause");
    assert.equal(f.pausePoints().length, 3);
    assert.equal(f.d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_backfill_cursor'").get().value, null);
  });
}

test("own and pinned servers respect the usage-check pause", { skip }, async (t) => {
  const f = fixture(t, 19999);
  await f.run([], {
    pinnedXAds: true,
    ownServerLookup: async () => item(OWN, 2),
  });
  assert.equal(f.count(), 20000, "own server needs two slots; the pinned server fills the last one");
  assert.equal(f.d.raw.prepare("SELECT COUNT(*) AS n FROM servers WHERE name = ?").get(PINNED_X_ADS.name).n, 1);
  assert.equal(f.d.raw.prepare("SELECT COUNT(*) AS n FROM servers WHERE name = ?").get(OWN).n, 0);
  assert.equal(f.logs.length, 1);

  const g = fixture(t, 20000);
  g.env.STATUS_METRICS.writeDataPoint = () => { throw new Error("metrics unavailable"); };
  await g.run([], { pinnedXAds: true, ownServerLookup: async () => item(OWN) });
  assert.equal(g.count(), 20000);
  assert.equal(g.logs.length, 1);
  assert.equal(g.pausePoints().length, 0);
});
