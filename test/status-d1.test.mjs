// Status Worker against a real SQL engine: the D1 migrations on an in-memory
// SQLite (node:sqlite, Node 22.13+), the cron with the real probeRemotes() and
// a mocked fetch (subrequest cap, per-host cap, 3 strikes over simulated
// time, circuit breaker, 429 backoff, 404/405, opt-outs), the daily job, and
// every HTTP route. Skipped where node:sqlite is missing (Node 18/20).

import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import test from "node:test";

import {
  CANDIDATE_POOL,
  CHECKS_RETENTION_DAYS,
  DISCOVER_BACKFILL_MAX_PAGES,
  DISCOVER_RECENT_MAX_PAGES,
  DISCOVERY_MAX_NEW_SERVERS_PER_DAY,
  DISCOVERY_REMOTE_CAP,
  MAX_PROBES_PER_RUN,
  MAX_TRACKED_REMOTES,
  RUNS_RETENTION_DAYS,
  STATUS_USER_AGENT,
  SUMMARY_MAX_PAGE_SIZE,
  SUMMARY_PAGE_SIZE,
  SYNC_MAX_PAGES,
  TOOL_SNAPSHOTS_PER_REMOTE,
} from "../status/src/config.mjs";
import { DAILY_CRON, DISCOVERY_CRON, PROBE_CRON, scheduled } from "../status/src/cron.mjs";
import { discoverServers, maintenanceStatements, runDaily, runDiscoverySlice, syncRegistry } from "../status/src/daily.mjs";
import { isIndexable } from "../status/src/db.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { runProbeCycle } from "../status/src/scheduler.mjs";
import { STATE_LABEL, effectiveState } from "../status/src/state.mjs";
import { createFakeD1, loadSqlite, migrationFiles } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const rng = () => 0.5;

function db() {
  return createFakeD1(sqlite);
}

function addServer(d, { name, slug, tier = 1, title = null, description = null, vendorKeys = "", official = 0, optedOut = 0, removedAt = null, remotes = [] }) {
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '1.0.0', 'https://github.com/x/y', ?, ?, ?, ?, ?)`,
    )
    .run(name, slug, title, description, name.split("/")[0], official, vendorKeys, iso(T0 - 48 * HOUR), tier, optedOut, iso(T0 - 72 * HOUR), removedAt);
  for (const r of remotes) {
    const url = typeof r === "string" ? r : r.url;
    d.raw
      .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, ?, ?, ?)")
      .run(name, url, (typeof r === "object" && r.transport) || "streamable-http", new URL(url).hostname, iso(T0 - MIN));
  }
}

function remotesOf(d, name) {
  return d.raw.prepare("SELECT * FROM remotes WHERE server_name = ? ORDER BY id").all(name).map((r) => ({ ...r }));
}

// Mock fetch: handler(url) -> Response or throws. Records every call.
async function withFetch(handler, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    return handler(String(url), init);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

const oauth = () => new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://x/.well-known"' } });
const status = (code, headers = {}) => () => new Response(null, { status: code, headers });
const unreachable = () => {
  throw new TypeError("fetch failed");
};

// --- migrations --------------------------------------------------------------

test("migrations create every table and index", { skip }, () => {
  const d = db();
  const names = d.raw.prepare("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`);
  for (const want of ["table:servers", "table:remotes", "table:checks", "table:daily", "table:optouts", "table:runs", "table:meta", "table:slug_aliases", "table:state_transitions", "table:security_events", "index:remotes_due", "index:remotes_server", "index:runs_started", "index:idx_checks_checked_at", "index:idx_state_transitions_remote_time", "index:idx_state_transitions_time", "index:idx_security_events_server_seen", "index:idx_security_events_seen"]) {
    assert.ok(names.includes(want), want);
  }
  const remoteCols = d.raw.prepare("PRAGMA table_info(remotes)").all().map((c) => c.name);
  for (const col of ["security_flags_json", "security_checked_at"]) {
    assert.ok(remoteCols.includes(col), col);
  }
  const dailyCols = d.raw.prepare("PRAGMA table_info(daily)").all().map((c) => c.name);
  for (const col of ["auth_fail", "timeout", "http_5xx", "other_fail", "p95_latency_ms"]) {
    assert.ok(dailyCols.includes(col), col);
  }
  assert.equal(d.raw.prepare("PRAGMA table_info(state_transitions)").all().find((c) => c.name === "remote_id").type, "INTEGER");
  assert.ok(migrationFiles().every((f) => /^\d{4}_/.test(f.name)));
});

test("schema constraints: unique slug, unique (server, url), tier 1-3", { skip }, () => {
  const d = db();
  addServer(d, { name: "a/x", slug: "a--x", remotes: ["https://a.example.com/mcp"] });
  assert.throws(() => addServer(d, { name: "b/x", slug: "a--x" }), /UNIQUE/);
  assert.throws(() => d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('a/x', 'https://a.example.com/mcp', 'sse', 'a', 'x')").run(), /UNIQUE/);
  assert.throws(() => addServer(d, { name: "c/x", slug: "c--x", tier: 4 }), /CHECK/);
});

// --- cron: budgets -----------------------------------------------------------------

test("one cron run stays inside the probe budget, at most 2 per host, with a tiny D1 footprint", { skip }, async () => {
  const d = db();
  for (let i = 0; i < 100; i++) {
    const host = i < 30 ? "shared.example.com" : `h${i}.example.com`;
    addServer(d, { name: `com.v${i}/mcp`, slug: `com-v${i}--mcp`, tier: i % 2 ? 1 : 2, remotes: [`https://${host}/mcp/${i}`] });
  }
  d.resetStats();
  let summary;
  const calls = await withFetch(oauth, async () => {
    summary = await runProbeCycle(d, { now: () => T0, rng });
  });
  // 30 remotes share a host (cap 2) and 70 have their own host: 72 MCP probes.
  const probes = calls.filter((c) => c.init.method === "POST");
  assert.equal(probes.length, 72);
  assert.equal(summary.fetches, 72);
  assert.ok(probes.length <= MAX_PROBES_PER_RUN);
  const perHost = new Map();
  for (const c of probes) perHost.set(new URL(c.url).host, (perHost.get(new URL(c.url).host) ?? 0) + 1);
  assert.equal(perHost.get("shared.example.com"), 2);
  assert.ok([...perHost.values()].every((n) => n <= 2));
  for (const c of calls) {
    assert.equal(c.headers.get("user-agent"), STATUS_USER_AGENT);
    assert.equal(c.headers.get("authorization"), null);
    assert.equal(c.headers.get("cookie"), null);
    assert.equal(c.init.redirect, "manual");
  }
  // Schema probe + due/opt-out selects + claim batch + reload + Batch 1.
  assert.ok(d.stats.queries <= 240, `${d.stats.queries} D1 queries`);
  assert.equal(d.stats.batches, 2);
  assert.ok(d.stats.maxParams <= 20);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 72);
  const run = d.raw.prepare("SELECT * FROM runs").get();
  assert.equal(run.selected, 72);
  assert.equal(run.breaker, 0);
  // Tier 1 goes first.
  const firstTier = d.raw.prepare("SELECT s.tier FROM remotes r JOIN servers s ON s.name = r.server_name WHERE r.last_checked_at IS NOT NULL GROUP BY s.tier").all().map((r) => r.tier);
  assert.ok(firstTier.includes(1));
});

test("canaries count toward the probe budget", { skip }, async () => {
  const d = db();
  const n = MAX_PROBES_PER_RUN + 10;
  for (let i = 0; i < n; i++) addServer(d, { name: `x.v${i}/m`, slug: `x-v${i}--m`, remotes: [`https://c${i}.example.com/mcp`] });
  const calls = await withFetch(oauth, async () => {
    const s = await runProbeCycle(d, { now: () => T0, rng, canaries: ["https://canary1.example.net/mcp", "https://canary2.example.net/mcp"] });
    assert.equal(s.selected, MAX_PROBES_PER_RUN - 2);
  });
  assert.equal(calls.filter((c) => c.init.method === "POST").length, MAX_PROBES_PER_RUN);
});

test("a full simulated day stays inside D1 free write limits", { skip }, async () => {
  const d = db();
  for (let i = 0; i < 150; i++) addServer(d, { name: `t1.v${i}/m`, slug: `t1-v${i}--m`, tier: 1, remotes: [`https://t1-${i}.example.com/mcp`] });
  for (let i = 0; i < 350; i++) addServer(d, { name: `t2.v${i}/m`, slug: `t2-v${i}--m`, tier: 2, remotes: [`https://t2-${i}.example.com/mcp`] });
  let fetches = 0;
  let maxPerRun = 0;
  await withFetch(oauth, async (calls) => {
    for (let run = 0; run < 288; run++) {
      const before = calls.length;
      await runProbeCycle(d, { now: () => T0 + run * 5 * MIN, rng: Math.random });
      maxPerRun = Math.max(maxPerRun, calls.slice(before).filter((c) => c.init.method === "POST").length);
    }
    fetches = calls.length;
  });
  const checks = d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n;
  assert.ok(maxPerRun <= MAX_PROBES_PER_RUN);
  assert.ok(fetches <= 288 * MAX_PROBES_PER_RUN * 3);
  // Rows written per day: checks + remote updates + runs, far under 100k.
  const rowsWritten = checks * 2 + 288;
  assert.ok(rowsWritten < 100_000, `${rowsWritten} rows written`);
  // Every tracked remote was checked.
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE last_checked_at IS NULL").get().n, 0);
});

// --- cron: honest status over time -----------------------------------------------

test("a dead server goes down only after 3 failures over >= 15 minutes, via a confirmation re-check", { skip }, async () => {
  const d = db();
  addServer(d, { name: "dead/x", slug: "dead--x", remotes: ["https://dead.example.com/mcp"] });
  const history = [];
  await withFetch(unreachable, async (calls) => {
    for (let t = 0; t <= 120; t += 5) {
      const before = calls.length;
      await runProbeCycle(d, { now: () => T0 + t * MIN, rng });
      if (calls.length > before) history.push({ t, state: remotesOf(d, "dead/x")[0].state });
    }
  });
  // t=0 fail (degraded), next in 10 min; t=10 fail (degraded) + confirm in 7.5 min;
  // t=20 fail #3, span 20 min -> down.
  assert.deepEqual(history.slice(0, 3), [
    { t: 0, state: "degraded" },
    { t: 10, state: "degraded" },
    { t: 20, state: "down" },
  ]);
  const [r] = remotesOf(d, "dead/x");
  assert.ok(r.consecutive_failures >= 3);
  assert.equal(r.first_failure_at, iso(T0));
});

test("404 and 405 answers never produce down, however long they last", { skip }, async () => {
  for (const code of [404, 405]) {
    const d = db();
    addServer(d, { name: "nf/x", slug: "nf--x", remotes: ["https://nf.example.com/mcp"] });
    await withFetch(status(code), async () => {
      for (let t = 0; t <= 6 * 60; t += 5) await runProbeCycle(d, { now: () => T0 + t * MIN, rng });
    });
    const [r] = remotesOf(d, "nf/x");
    assert.equal(r.state, "degraded", `${code}`);
    assert.equal(r.consecutive_failures, 0);
    assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE ok = 0").get().n, 0);
  }
});

test("429 backs off per Retry-After (min 1 h), is not logged, and is skipped until then", { skip }, async () => {
  const d = db();
  addServer(d, { name: "rl/x", slug: "rl--x", remotes: ["https://rl.example.com/mcp"] });
  const calls = await withFetch(status(429, { "retry-after": "7200" }), async () => {
    await runProbeCycle(d, { now: () => T0, rng });
    for (let t = 5; t < 120; t += 5) await runProbeCycle(d, { now: () => T0 + t * MIN, rng });
  });
  assert.equal(calls.length, 1, "no probe during the backoff");
  const [r] = remotesOf(d, "rl/x");
  assert.equal(r.backoff_until, iso(T0 + 2 * HOUR));
  assert.equal(r.state, "unknown");
  assert.equal(r.consecutive_failures, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 0);
  assert.equal(d.raw.prepare("SELECT rate_limited FROM runs ORDER BY id LIMIT 1").get().rate_limited, 1);
  // After the backoff it is probed again.
  const after = await withFetch(oauth, async () => runProbeCycle(d, { now: () => T0 + 2 * HOUR + MIN, rng }));
  assert.equal(after.filter((c) => c.init.method === "POST").length, 1);
});

test("circuit breaker: >= 30% of previously healthy failing defers their failures; streaks still advance", { skip }, async () => {
  const d = db();
  for (let i = 0; i < 11; i++) addServer(d, { name: `cb.v${i}/m`, slug: `cb-v${i}--m`, remotes: [`https://cb${i}.example.com/mcp`] });
  // cb0-cb9 were healthy; cb10 is mid-streak (2 failures over 20 minutes).
  d.raw.prepare("UPDATE remotes SET state = 'up', last_checked_at = ?, first_checked_at = ?").run(iso(T0 - 30 * MIN), iso(T0 - 2 * HOUR));
  d.raw.prepare("UPDATE remotes SET state = 'degraded', consecutive_failures = 2, first_failure_at = ? WHERE url = 'https://cb10.example.com/mcp'").run(iso(T0 - 20 * MIN));
  let summary;
  await withFetch(
    (url) => (/cb([0-3]|10)\./.test(url) ? unreachable() : oauth()),
    async () => {
      summary = await runProbeCycle(d, { now: () => T0, rng });
    },
  );
  assert.equal(summary.breaker.tripped, true);
  assert.match(summary.breaker.reason, /4 of 10 previously healthy/);
  const [cb0] = remotesOf(d, "cb.v0/m");
  assert.equal(cb0.consecutive_failures, 0, "no streak started");
  assert.equal(cb0.state, "up", "not degraded or down");
  assert.equal(cb0.last_checked_at, iso(T0 - 30 * MIN));
  const wait = Date.parse(cb0.next_check_at) - T0;
  assert.ok(wait >= 5 * MIN && wait <= 10 * MIN, "retried soon");
  // The remote already in a streak is not deferred: it reaches down on schedule.
  const [cb10] = remotesOf(d, "cb.v10/m");
  assert.equal(cb10.consecutive_failures, 3);
  assert.equal(cb10.state, "down");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE ok = 0").get().n, 1, "only the streak failure is logged");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE ok = 1").get().n, 6, "real successes are kept");
  assert.equal(d.raw.prepare("SELECT breaker FROM runs").get().breaker, 1);
});

// --- cron: breaker over a simulated day --------------------------------------------

// Deterministic random source (mulberry32) so the 24 h simulations are stable.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fleetHost = (i) => `fleet${i}.example.com`;

// total tier-1 remotes on their own hosts; runs the */5 cron for `hours`.
// isDead(i, nowMs) decides each probe. Returns per-host probe counts.
async function simulateFleet(d, { total, hours = 24, isDead, seed = 1, canaries = [], canaryDead = () => false }) {
  for (let i = 0; i < total; i++) addServer(d, { name: `fleet.v${i}/m`, slug: `fleet-v${i}--m`, tier: 1, remotes: [`https://${fleetHost(i)}/mcp`] });
  const random = seeded(seed);
  let nowMs = T0;
  const probes = new Map();
  const states = [];
  await withFetch(
    (url, init) => {
      const host = new URL(url).hostname;
      const m = /^fleet(\d+)\./.exec(host);
      if (!m) return canaryDead(nowMs) ? unreachable() : oauth();
      const i = Number(m[1]);
      if ((init.method ?? "GET") === "POST") probes.set(i, (probes.get(i) ?? 0) + 1);
      return isDead(i, nowMs) ? unreachable() : oauth();
    },
    async () => {
      for (let run = 0; run < hours * 12; run++) {
        nowMs = T0 + run * 5 * MIN;
        await runProbeCycle(d, { now: () => nowMs, rng: random, canaries });
        states.push({ at: nowMs, rows: d.raw.prepare("SELECT r.host, r.state, r.consecutive_failures FROM remotes r").all().map((r) => ({ ...r })) });
      }
    },
  );
  return { probes, states, endMs: nowMs };
}

for (const deadCount of [6, 9, 12]) {
  test(`a permanently dead ${deadCount} of 59 fleet: dead servers reach down, the breaker never trips, no extra probes`, { skip }, async () => {
    const d = db();
    const MID = 20; // a healthy server that dies 1 hour in
    const dies = T0 + HOUR;
    const isDead = (i, nowMs) => i < deadCount || (i === MID && nowMs >= dies);
    const { probes, states, endMs } = await simulateFleet(d, { total: 59, isDead, seed: deadCount });
    assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs WHERE breaker = 1").get().n, 0, "breaker never trips");
    assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 288);
    const rows = d.raw.prepare("SELECT r.*, s.tier FROM remotes r JOIN servers s ON s.name = r.server_name").all().map((r) => ({ ...r }));
    for (const r of rows) {
      const i = Number(/^fleet(\d+)\./.exec(r.host)[1]);
      const label = STATE_LABEL[effectiveState(r, r.tier, endMs)];
      if (isDead(i, endMs)) assert.equal(label, "Not reachable", r.host);
      else assert.equal(label, "Reachable", r.host);
    }
    // Dead ones are down within 2 hours; the one that died at 1 h within 2 h of dying.
    const downBy = (host) => states.find((s) => s.rows.find((r) => r.host === host).state === "down")?.at;
    for (let i = 0; i < deadCount; i++) {
      const at = downBy(fleetHost(i));
      assert.ok(at !== undefined && at - T0 <= 2 * HOUR, `${fleetHost(i)} down at ${at && (at - T0) / MIN} min`);
    }
    const midDown = downBy(fleetHost(MID));
    assert.ok(midDown !== undefined && midDown > dies && midDown - dies <= 2 * HOUR, `mid-run death down after ${midDown && (midDown - dies) / MIN} min`);
    // Dead hosts are not probed more often than healthy ones (about 144/day each).
    const healthy = [...probes].filter(([i]) => !isDead(i, endMs)).map(([, n]) => n);
    const dead = [...probes].filter(([i]) => i < deadCount).map(([, n]) => n);
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    assert.ok(Math.max(...dead) <= Math.max(...healthy) + 2, `dead max ${Math.max(...dead)} vs healthy max ${Math.max(...healthy)}`);
    assert.ok(mean(dead) <= mean(healthy) + 2, `dead mean ${mean(dead)} vs healthy mean ${mean(healthy)}`);
    assert.ok(Math.max(...dead) <= 180, `dead host probed ${Math.max(...dead)} times in 24 h`);
  });
}

for (const withCanaries of [false, true]) {
  test(`a real mass local outage (everything fails for 30 min) trips the breaker and marks nothing down${withCanaries ? ", with canaries" : ""}`, { skip }, async () => {
    const d = db();
    const start = T0 + 2 * HOUR;
    const end = start + 30 * MIN;
    const outage = (nowMs) => nowMs >= start && nowMs < end;
    const { states } = await simulateFleet(d, {
      total: 59,
      hours: 6,
      isDead: (_i, nowMs) => outage(nowMs),
      canaries: withCanaries ? ["https://canary1.example.net/mcp", "https://canary2.example.net/mcp"] : [],
      canaryDead: outage,
    });
    const runs = d.raw.prepare("SELECT * FROM runs ORDER BY id").all().map((r) => ({ ...r, at: Date.parse(r.started_at) }));
    const tripped = runs.filter((r) => r.breaker === 1);
    assert.ok(tripped.length >= 5, `${tripped.length} tripped runs`);
    assert.ok(tripped.every((r) => outage(r.at)), "trips only during the outage");
    for (const s of states) assert.ok(s.rows.every((r) => r.state !== "down"), `nothing down at ${(s.at - T0) / MIN} min`);
    const failures = d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE ok = 0").get().n;
    if (withCanaries) {
      assert.equal(failures, 0, "canaries catch every outage run, so no failure is recorded");
    } else {
      // Without canaries, only an outage run too small for the minimum sample
      // (fewer than 5 previously healthy probes) can record failures.
      const untripped = runs.filter((r) => outage(r.at) && r.breaker === 0);
      assert.ok(untripped.every((r) => r.probed < 5), JSON.stringify(untripped));
      assert.equal(failures, untripped.reduce((n, r) => n + r.failed, 0));
    }
    const last = states.at(-1).rows;
    assert.ok(last.every((r) => r.state === "up" && r.consecutive_failures === 0), "all up after recovery");
  });
}

test("a mass outage with dead servers present: > 30% of previously healthy failing trips it, dead ones still go down", { skip }, async () => {
  const d = db();
  // 30 remotes so one run probes them all: 6 dead from the start, then 9 of
  // the 24 healthy (37.5%) fail together at 3 hours.
  const at = T0 + 3 * HOUR;
  const isDead = (i, nowMs) => i < 6 || (nowMs >= at && i >= 6 && i < 15);
  await simulateFleet(d, { total: 30, hours: 3, isDead });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs WHERE breaker = 1").get().n, 0, "dead servers alone never trip it");
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(at - MIN));
  let summary;
  await withFetch((url) => (isDead(Number(/fleet(\d+)\./.exec(url)[1]), at) ? unreachable() : oauth()), async () => {
    summary = await runProbeCycle(d, { now: () => at, rng });
  });
  assert.equal(summary.selected, 30);
  assert.equal(summary.breaker.tripped, true);
  assert.match(summary.breaker.reason, /9 of 24 previously healthy/);
  const rows = d.raw.prepare("SELECT * FROM remotes").all().map((r) => ({ ...r }));
  for (const r of rows) {
    const i = Number(/^fleet(\d+)\./.exec(r.host)[1]);
    if (i < 6) {
      assert.equal(r.state, "down", `${r.host} stays down`);
      assert.equal(r.last_checked_at, iso(at), `${r.host} was not deferred`);
    } else {
      assert.equal(r.state, "up", `${r.host} not marked down or degraded`);
      assert.equal(r.consecutive_failures, 0, r.host);
    }
  }
});

test("below 30% failures, failures are recorded normally", { skip }, async () => {
  const d = db();
  for (let i = 0; i < 10; i++) addServer(d, { name: `nb.v${i}/m`, slug: `nb-v${i}--m`, remotes: [`https://nb${i}.example.com/mcp`] });
  let summary;
  await withFetch((url) => (/nb[0-1]\./.test(url) ? unreachable() : oauth()), async () => {
    summary = await runProbeCycle(d, { now: () => T0, rng });
  });
  assert.equal(summary.breaker.tripped, false);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE ok = 0").get().n, 2);
});

test("opted-out hosts and opted-out servers are never fetched", { skip }, async () => {
  const d = db();
  addServer(d, { name: "oo/x", slug: "oo--x", remotes: ["https://api.optedout.example.com/mcp"] });
  addServer(d, { name: "os/x", slug: "os--x", optedOut: 1, remotes: ["https://server-optout.example.com/mcp"] });
  addServer(d, { name: "ok/x", slug: "ok--x", remotes: ["https://fine.example.com/mcp"] });
  d.raw.prepare("INSERT INTO optouts (host, added_at, note) VALUES ('optedout.example.com', ?, 'asked by email')").run(iso(T0));
  const calls = await withFetch(oauth, async () => runProbeCycle(d, { now: () => T0, rng }));
  assert.deepEqual(calls.map((c) => c.url), ["https://fine.example.com/mcp"]);
  assert.equal(Date.parse(remotesOf(d, "oo/x")[0].next_check_at) - T0, 24 * HOUR);
});

test("a failed D1 write leaves every remote due and marks nothing down", { skip }, async () => {
  const d = db();
  addServer(d, { name: "w/x", slug: "w--x", remotes: ["https://w.example.com/mcp"] });
  const broken = { ...d, prepare: d.prepare, batch: async () => { throw new Error("D1 is down"); } };
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    await withFetch(unreachable, async () => {
      assert.equal(await scheduled({ cron: PROBE_CRON }, { STATUS_DB: broken }, { now: () => T0, rng }), null);
    });
  } finally {
    console.error = original;
  }
  const [r] = remotesOf(d, "w/x");
  assert.equal(r.state, "unknown");
  assert.equal(r.next_check_at, iso(T0 - MIN), "still due");
  assert.match(errors.join("\n"), /D1 is down/);
});

test("scheduled() dispatches the daily cron, discovery slice, and probe cron", { skip }, async () => {
  const d = db();
  addServer(d, { name: "s/x", slug: "s--x", remotes: ["https://s.example.com/mcp"] });
  await withFetch(oauth, async () => {
    const probe = await scheduled({ cron: PROBE_CRON }, { STATUS_DB: d }, { now: () => T0, rng });
    assert.equal(probe.selected, 1);
    const otherMinute = await scheduled({ cron: "0 * * * *" }, { STATUS_DB: d }, { now: () => T0 + MIN, rng });
    assert.equal(otherMinute.selected, 0);
  });
  const daily = await scheduled({ cron: DAILY_CRON }, { STATUS_DB: d }, { now: () => T0 + 25 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) });
  assert.ok(daily.statements >= 5);
  assert.equal(daily.discover, undefined);
  const slice = await scheduled(
    { cron: DISCOVERY_CRON },
    { STATUS_DB: d },
    { now: () => T0 + 25 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) },
  );
  assert.equal(slice.discover.pages, 2);
  assert.equal(await scheduled({ cron: DAILY_CRON }, {}), null, "no binding: no crash");
});

// --- daily job ---------------------------------------------------------------------

test("daily rollup computes checks, ok and p50 per remote per day, and prunes old rows", { skip }, async () => {
  const d = db();
  addServer(d, { name: "r/x", slug: "r--x", remotes: ["https://r.example.com/mcp"] });
  const day = Date.parse("2026-12-11T00:00:00Z");
  const ins = d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, ?, ?, ?, ?)");
  [100, 300, 200, 900].forEach((lat, i) => ins.run(iso(day + i * HOUR), "oauth", 401, lat, 1));
  ins.run(iso(day + 5 * HOUR), "timeout", null, 4000, 0);
  ins.run(iso(T0 - 31 * 24 * HOUR), "oauth", 401, 50, 1); // older than 30 days
  d.raw.prepare("INSERT INTO daily (remote_id, day, checks, ok) VALUES (1, '2026-08-01', 1, 1)").run();
  d.raw.prepare("INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited) VALUES (?, ?, 0, 0, 0, 0, 0)").run(iso(T0 - 9 * 24 * HOUR), iso(T0 - 9 * 24 * HOUR));
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }) });
  const row = d.raw.prepare("SELECT * FROM daily WHERE day = '2026-12-11'").get();
  assert.deepEqual({ ...row }, { remote_id: 1, day: "2026-12-11", checks: 5, ok: 4, p50_latency_ms: 200, auth_fail: 0, timeout: 1, http_5xx: 0, other_fail: 0, p95_latency_ms: 900 });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(iso(T0 + 3 * HOUR - CHECKS_RETENTION_DAYS * 24 * HOUR)).n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM daily WHERE day = '2026-08-01'").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 0);
});

test("maintenance keeps daily, tool_changes and quiet snapshots past 90 days", { skip }, async () => {
  const d = db();
  addServer(d, { name: "keep/live", slug: "keep--live", remotes: ["https://keep-live.example.com/mcp"] });
  addServer(d, { name: "keep/quiet", slug: "keep--quiet", remotes: ["https://keep-quiet.example.com/mcp"] });
  addServer(d, { name: "hide/out", slug: "hide--out", remotes: ["https://hide-out.example.com/mcp"] });
  const liveId = d.raw.prepare("SELECT id FROM remotes WHERE server_name = 'keep/live'").get().id;
  const quietId = d.raw.prepare("SELECT id FROM remotes WHERE server_name = 'keep/quiet'").get().id;
  const hideId = d.raw.prepare("SELECT id FROM remotes WHERE server_name = 'hide/out'").get().id;
  const now = T0;
  const oldMs = now - 120 * 24 * HOUR;
  const oldIso = iso(oldMs);
  const oldDay = oldIso.slice(0, 10);
  d.raw.prepare("INSERT INTO daily (remote_id, day, checks, ok) VALUES (?, ?, 4, 4)").run(liveId, oldDay);
  d.raw
    .prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'oauth', 401, 40, 1)")
    .run(liveId, iso(now - (CHECKS_RETENTION_DAYS + 1) * 24 * HOUR));
  d.raw
    .prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, 'oauth', 401, 40, 1)")
    .run(liveId, iso(now - (CHECKS_RETENTION_DAYS - 1) * 24 * HOUR));
  d.raw
    .prepare("INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited) VALUES (?, ?, 0, 0, 0, 0, 0)")
    .run(iso(now - (RUNS_RETENTION_DAYS + 1) * 24 * HOUR), iso(now - (RUNS_RETENTION_DAYS + 1) * 24 * HOUR));
  d.raw
    .prepare("INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited) VALUES (?, ?, 0, 0, 0, 0, 0)")
    .run(iso(now - (RUNS_RETENTION_DAYS - 1) * 24 * HOUR), iso(now - (RUNS_RETENTION_DAYS - 1) * 24 * HOUR));
  const insertChange = d.raw.prepare(
    `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count)
     VALUES (?, ?, ?, '2026-07-28', 'added', 'alpha', ?, 'aa', 1)`,
  );
  insertChange.run(liveId, "keep/live", oldIso, "a".repeat(64));
  insertChange.run(hideId, "hide/out", oldIso, "b".repeat(64));
  const insertSnap = d.raw.prepare(
    "INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json) VALUES (?, ?, ?, '2026-07-28', 1, ?, '[]')",
  );
  insertSnap.run(liveId, "keep/live", oldIso, "flap-old");
  insertSnap.run(liveId, "keep/live", iso(oldMs + HOUR), "flap-mid");
  insertSnap.run(liveId, "keep/live", iso(oldMs + 2 * HOUR), "flap-new");
  insertSnap.run(liveId, "keep/live", iso(oldMs + 3 * HOUR), "flap-newest");
  insertSnap.run(quietId, "keep/quiet", oldIso, "quiet-baseline");
  insertSnap.run(hideId, "hide/out", oldIso, "opted-old");
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES ('hide-out.example.com', ?)").run(iso(now));
  await d.batch(maintenanceStatements(d, now));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM daily WHERE day = ?").get(oldDay).n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes WHERE server_name = 'keep/live'").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes WHERE server_name = 'hide/out'").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(iso(now - CHECKS_RETENTION_DAYS * 24 * HOUR)).n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs WHERE started_at < ?").get(iso(now - RUNS_RETENTION_DAYS * 24 * HOUR)).n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 1);
  const liveSnaps = d.raw.prepare("SELECT list_hash FROM tool_snapshots WHERE remote_id = ? ORDER BY checked_at DESC, id DESC").all(liveId).map((r) => r.list_hash);
  assert.equal(TOOL_SNAPSHOTS_PER_REMOTE, 3);
  assert.deepEqual(liveSnaps, ["flap-newest", "flap-new", "flap-mid"]);
  assert.equal(d.raw.prepare("SELECT list_hash FROM tool_snapshots WHERE remote_id = ?").get(quietId).list_hash, "quiet-baseline");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots WHERE remote_id = ?").get(hideId).n, 0);
});

test("the daily indexable recompute matches isIndexable()", { skip }, async () => {
  const d = db();
  const good = "A thorough description of what this MCP server does for users.";
  addServer(d, { name: "i/good", slug: "i--good", description: good, remotes: ["https://g.example.com/mcp"] });
  addServer(d, { name: "i/thin", slug: "i--thin", description: "short", remotes: ["https://t.example.com/mcp"] });
  addServer(d, { name: "i/new", slug: "i--new", description: good, remotes: ["https://n.example.com/mcp"] });
  addServer(d, { name: "i/t3", slug: "i--t3", tier: 3, description: good, remotes: ["https://t3.example.com/mcp"] });
  addServer(d, { name: "i/oo", slug: "i--oo", optedOut: 1, description: good, remotes: ["https://oo.example.com/mcp"] });
  const now = T0 + 30 * HOUR;
  d.raw.prepare("UPDATE remotes SET first_checked_at = ?").run(iso(T0));
  d.raw.prepare("UPDATE remotes SET first_checked_at = ? WHERE server_name = 'i/new'").run(iso(now - 2 * HOUR));
  await runDaily(d, { now: () => now, fetchPage: async () => ({ servers: [] }) });
  const servers = d.raw.prepare("SELECT * FROM servers ORDER BY name").all();
  for (const s of servers) {
    const expected = isIndexable({ ...s }, remotesOf(d, s.name), now) ? 1 : 0;
    assert.equal(s.indexable, expected, s.name);
  }
  assert.deepEqual(servers.filter((s) => s.indexable).map((s) => s.name), ["i/good"]);
});

function registryItem(name, { title = "T", description = "D", status = "active", remotes = [], updatedAt = "2026-12-11T00:00:00Z" } = {}) {
  return {
    server: { name, title, description, version: "2.0.0", repository: { url: "https://github.com/o/r", source: "github" }, remotes },
    _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest: true, updatedAt } },
  };
}

test("registry sync refreshes tracked servers only, marks deleted ones removed, adds new remotes", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/mcp", slug: "com-stripe--mcp", title: "Old", remotes: ["https://mcp.stripe.com"] });
  addServer(d, { name: "gone/x", slug: "gone--x", remotes: ["https://gone.example.com/mcp"] });
  const queries = [];
  const page = async (q) => {
    queries.push(q);
    return {
      servers: [
        registryItem("com.stripe/mcp", { title: "Stripe <b>", remotes: [{ type: "streamable-http", url: "https://mcp.stripe.com" }, { type: "sse", url: "https://mcp.stripe.com/sse" }] }),
        registryItem("gone/x", { status: "deleted" }),
        registryItem("untracked/x"),
      ],
      metadata: {},
    };
  };
  const out = await runDaily(d, { now: () => T0, fetchPage: page });
  assert.equal(out.sync.updated, 2);
  const stripe = d.raw.prepare("SELECT * FROM servers WHERE name = 'com.stripe/mcp'").get();
  assert.equal(stripe.title, "Stripe <b>", "stored raw, escaped on render");
  assert.equal(stripe.official, 1);
  assert.equal(stripe.vendor_keys, ",stripe,");
  assert.equal(stripe.meta_updated_at, iso(T0));
  assert.equal(d.raw.prepare("SELECT removed_at FROM servers WHERE name = 'gone/x'").get().removed_at, iso(T0));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'untracked/x'").get().n, 0);
  assert.deepEqual(remotesOf(d, "com.stripe/mcp").map((r) => [r.url, r.transport]), [["https://mcp.stripe.com", "streamable-http"], ["https://mcp.stripe.com/sse", "sse"]]);
  assert.equal(queries[0].version, "latest");
  assert.match(queries[0].updated_since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'sync_updated_since'").get().value, "2026-12-12T00:00:00Z");
});

test("registry sync stops at 5 pages and resumes from the saved cursor", { skip }, async () => {
  const d = db();
  let n = 0;
  const page = async (q) => {
    n++;
    return { servers: [], metadata: { nextCursor: `c${n}`, seenCursor: q.cursor } };
  };
  const first = await syncRegistry(d, T0, { fetchPage: page });
  await d.batch(first.statements);
  assert.equal(first.pages, 5);
  assert.equal(first.done, false);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'sync_cursor'").get().value, "c5");
  const seen = [];
  await syncRegistry(d, T0 + 24 * HOUR, { fetchPage: async (q) => (seen.push(q), { servers: [], metadata: {} }) });
  assert.equal(seen[0].cursor, "c5");
  assert.equal(seen[0].updated_since, "2026-12-10T00:00:00Z", "same window until the pages run out");
});

test("the real registry client is used by default and stays under 15 fetches", { skip }, async () => {
  const d = db();
  const calls = await withFetch(
    () => new Response(JSON.stringify({ servers: [], metadata: { nextCursor: "more" } }), { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      const out = await syncRegistry(d, T0);
      assert.equal(out.pages, 5);
    },
  );
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.url.startsWith("https://registry.modelcontextprotocol.io/v0.1/servers?")));
});

test("a registry outage does not stop the rollup and prune", { skip }, async () => {
  const d = db();
  const out = await runDaily(d, { now: () => T0, fetchPage: async () => { throw new Error("registry 503"); } });
  assert.match(out.syncError, /registry 503/);
  assert.ok(out.statements >= 5);
});

function discoverItem(name, extra = {}) {
  return registryItem(name, {
    remotes: extra.remotes ?? [{ type: "streamable-http", url: extra.url ?? `https://${name.replace(/[^a-z0-9]+/gi, "-")}.example.com/mcp` }],
    ...extra,
  });
}

test("discovery inserts an untracked tier 1 server with a unique slug and due remotes", { skip }, async () => {
  const d = db();
  const page = async () => ({
    servers: [discoverItem("com.stripe/discover-one", { url: "https://discover-one.example.com/mcp" })],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  const row = d.raw.prepare("SELECT * FROM servers WHERE name = 'com.stripe/discover-one'").get();
  assert.equal(row.tier, 1);
  assert.equal(row.slug, "com-stripe--discover-one");
  const remotes = remotesOf(d, "com.stripe/discover-one");
  assert.equal(remotes.length, 1);
  assert.equal(remotes[0].url, "https://discover-one.example.com/mcp");
  const due = Date.parse(remotes[0].next_check_at);
  assert.ok(due >= T0 && due <= T0 + 24 * HOUR);
});

test("discovery inserts tier 2 under DISCOVERY_REMOTE_CAP and skips once the cap is reached", { skip }, async () => {
  const d = db();
  addServer(d, { name: "cap/holder", slug: "cap--holder", remotes: [] });
  const insert = d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('cap/holder', ?, 'streamable-http', 'cap.example.com', ?)");
  d.raw.exec("BEGIN");
  for (let i = 0; i < DISCOVERY_REMOTE_CAP - 1; i++) insert.run(`https://cap.example.com/mcp/${i}`, iso(T0));
  d.raw.exec("COMMIT");
  const first = async () => ({
    servers: [discoverItem("io.github.acme/under-cap", { url: "https://under-cap.example.com/mcp" })],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: first, discoveryAckLevel: 30000 });
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'io.github.acme/under-cap'").get().tier, 2);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, DISCOVERY_REMOTE_CAP);
  const second = async () => ({
    servers: [discoverItem("io.github.acme/over-cap", { url: "https://over-cap.example.com/mcp" })],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0 + 24 * 3600_000, fetchPage: second });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'io.github.acme/over-cap'").get().n, 0);
});

test("discovery skips deleted, deprecated, package-only, test-name, and tierFor-null servers", { skip }, async () => {
  const d = db();
  const page = async () => ({
    servers: [
      discoverItem("com.stripe/gone", { status: "deleted", url: "https://gone-discover.example.com/mcp" }),
      discoverItem("com.stripe/old", { status: "deprecated", url: "https://deprecated.example.com/mcp" }),
      registryItem("com.stripe/pkg-only", { remotes: [] }),
      discoverItem("io.github.acme/my-test-server", { url: "https://test-name.example.com/mcp" }),
      registryItem("io.github.acme/undocumented", { title: null, description: null, remotes: [{ type: "streamable-http", url: "https://undocumented.example.com/mcp" }] }),
    ],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name <> 'io.github.acme/undocumented'").get().n, 0);
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'io.github.acme/undocumented'").get().tier, 3);
});

test("discovery does not modify an already tracked server", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/kept", slug: "kept-slug", tier: 3, title: "Kept", remotes: ["https://kept.example.com/mcp"] });
  const before = d.raw.prepare("SELECT slug, tier, added_at FROM servers WHERE name = 'com.stripe/kept'").get();
  const page = async () => ({
    servers: [discoverItem("com.stripe/kept", { title: "Changed", url: "https://kept.example.com/mcp" })],
    metadata: {},
  });
  await discoverServers(d, T0, { fetchPage: page });
  const after = d.raw.prepare("SELECT slug, tier, added_at, title FROM servers WHERE name = 'com.stripe/kept'").get();
  assert.equal(after.slug, before.slug);
  assert.equal(after.tier, before.tier);
  assert.equal(after.added_at, before.added_at);
  assert.equal(after.title, "Kept");
});

test("discovery does not add a remote URL already tracked under another server", { skip }, async () => {
  const d = db();
  addServer(d, { name: "held/x", slug: "held--x", remotes: ["https://shared.example.com/mcp"] });
  const page = async () => ({
    servers: [
      discoverItem("com.stripe/dup-only", { url: "https://SHARED.example.com/mcp/" }),
      discoverItem("com.stripe/dup-plus", {
        remotes: [
          { type: "streamable-http", url: "https://Shared.example.com/mcp/" },
          { type: "streamable-http", url: "https://unique-plus.example.com/mcp" },
        ],
      }),
    ],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'com.stripe/dup-only'").get().n, 0);
  assert.deepEqual(remotesOf(d, "com.stripe/dup-plus").map((r) => r.url), ["https://unique-plus.example.com/mcp"]);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE url = 'https://shared.example.com/mcp'").get().n, 1);
});

test("discovery slug collision with an existing slug or alias gets a -2 suffix", { skip }, async () => {
  const d = db();
  addServer(d, { name: "io.github.Foo/bar", slug: "io-github-foo--bar", remotes: ["https://foo-kept.example.com/mcp"] });
  d.raw.prepare("INSERT INTO slug_aliases (old_slug, name) VALUES ('com-stripe--aliased', 'io.github.Foo/bar')").run();
  const page = async () => ({
    servers: [
      discoverItem("io.github.foo/bar", { url: "https://foo-new.example.com/mcp" }),
      discoverItem("com.stripe/aliased", { url: "https://aliased.example.com/mcp" }),
    ],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT slug FROM servers WHERE name = 'io.github.foo/bar'").get().slug, "io-github-foo--bar-2");
  assert.equal(d.raw.prepare("SELECT slug FROM servers WHERE name = 'com.stripe/aliased'").get().slug, "com-stripe--aliased-2");
});

test("discovery inserts at most 3,000 new servers per day", { skip }, async () => {
  const d = db();
  const servers = Array.from({ length: DISCOVERY_MAX_NEW_SERVERS_PER_DAY + 5 }, (_, i) =>
    discoverItem(`io.github.acme/cap-${String(i).padStart(4, "0")}`, { url: `https://day-cap-${i}.example.com/mcp` }),
  );
  await runDiscoverySlice(d, { now: () => T0, fetchPage: async () => ({ servers, metadata: {} }) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers").get().n, DISCOVERY_MAX_NEW_SERVERS_PER_DAY);
});

test("discovery recent pass resumes from its cursor; backfill restarts; page limits stay at 3 and 12", { skip }, async () => {
  const d = db();
  let n = 0;
  const first = await discoverServers(d, T0, {
    fetchPage: async () => {
      n++;
      return { servers: [], metadata: { nextCursor: `p${n}` } };
    },
  });
  assert.equal(first.recentPages, DISCOVER_RECENT_MAX_PAGES);
  assert.equal(first.backfillPages, DISCOVER_BACKFILL_MAX_PAGES);
  const recentCursor = d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_recent_cursor'").get().value;
  const recentSince = d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_recent_since'").get().value;
  assert.equal(recentCursor, `p${DISCOVER_RECENT_MAX_PAGES}`);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_backfill_cursor'").get().value, `p${DISCOVER_RECENT_MAX_PAGES + DISCOVER_BACKFILL_MAX_PAGES}`);
  const resume = [];
  const second = await discoverServers(d, T0 + 24 * 3600_000, {
    fetchPage: async (q) => {
      resume.push(q);
      return { servers: [], metadata: {} };
    },
  });
  assert.equal(resume[0].cursor, recentCursor);
  assert.equal(resume[0].updated_since, recentSince);
  assert.equal(resume[1].updated_since, undefined);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_backfill_cursor'").get().value, null);
  const restart = [];
  await discoverServers(d, T0 + 48 * 3600_000, {
    fetchPage: async (q) => {
      restart.push(q);
      return { servers: [], metadata: {} };
    },
  });
  assert.equal(restart[1].cursor, undefined, "backfill restarts when nextCursor is absent");
});

test("worst-case registry fetch count for daily sync stays at or under 15", { skip }, async () => {
  const d = db();
  let pages = 0;
  const out = await runDaily(d, {
    now: () => T0,
    fetchPage: async () => {
      pages++;
      return { servers: [], metadata: { nextCursor: `c${pages}` } };
    },
  });
  assert.equal(pages, SYNC_MAX_PAGES);
  assert.ok(pages * 3 <= 15, `${pages} pages * 3 retries`);
  assert.equal(out.sync.pages, SYNC_MAX_PAGES);
});

test("discovery slice reads at most 3 recent + 12 backfill pages", { skip }, async () => {
  const d = db();
  let pages = 0;
  const out = await runDiscoverySlice(d, {
    now: () => T0,
    fetchPage: async () => {
      pages++;
      return { servers: [], metadata: { nextCursor: `c${pages}` } };
    },
  });
  assert.equal(pages, DISCOVER_RECENT_MAX_PAGES + DISCOVER_BACKFILL_MAX_PAGES);
  assert.ok(pages <= 15);
  assert.ok(pages * 3 <= 45, `${pages} pages * 3 retries`);
  assert.equal(out.discover.recentPages, DISCOVER_RECENT_MAX_PAGES);
  assert.equal(out.discover.backfillPages, DISCOVER_BACKFILL_MAX_PAGES);
});

test("a discovery registry error stays inside the discovery slice", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/mcp", slug: "com-stripe--mcp", title: "Old", remotes: ["https://mcp.stripe.com"] });
  const day = Date.parse("2026-12-11T00:00:00Z");
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'oauth', 401, 120, 1)").run(iso(day + 3600_000));
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'oauth', 401, 80, 1)").run(iso(T0 - (CHECKS_RETENTION_DAYS + 1) * 24 * 3600_000));
  const daily = await runDaily(d, {
    now: () => T0,
    fetchPage: async () => ({
      servers: [registryItem("com.stripe/mcp", { title: "Stripe", remotes: [{ type: "streamable-http", url: "https://mcp.stripe.com" }] })],
      metadata: {},
    }),
  });
  const slice = await runDiscoverySlice(d, {
    now: () => T0,
    fetchPage: async () => {
      throw new Error("discovery 503");
    },
  });
  assert.equal(daily.sync.updated, 1);
  assert.match(slice.discoverError, /discovery 503/);
  assert.equal(d.raw.prepare("SELECT title FROM servers WHERE name = 'com.stripe/mcp'").get().title, "Stripe");
  assert.equal(d.raw.prepare("SELECT checks FROM daily WHERE day = '2026-12-11'").get().checks, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(iso(T0 - CHECKS_RETENTION_DAYS * 24 * 3600_000)).n, 0);
});

test("discovery throws on a soft registry page and leaves cursors intact", { skip }, async () => {
  const d = db();
  d.raw.prepare("INSERT INTO meta (key, value) VALUES ('discover_recent_since', '2026-12-10T00:00:00Z'), ('discover_recent_cursor', 'keep-recent'), ('discover_backfill_cursor', 'keep-backfill'), ('discover_last_run', '2026-12-11T03:17:00.000Z')").run();
  await assert.rejects(
    () => discoverServers(d, T0, { fetchPage: async () => ({ ok: false }) }),
    /servers array/,
  );
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_recent_since'").get().value, "2026-12-10T00:00:00Z");
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_recent_cursor'").get().value, "keep-recent");
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_backfill_cursor'").get().value, "keep-backfill");
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_last_run'").get().value, "2026-12-11T03:17:00.000Z");
  await assert.rejects(
    () => discoverServers(d, T0, { fetchPage: async () => ({ servers: { not: "an array" } }) }),
    /servers array/,
  );
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_recent_cursor'").get().value, "keep-recent");
});

function fillRemotes(d, name, count, prefix) {
  const insert = d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)");
  d.raw.exec("BEGIN");
  for (let i = 0; i < count; i++) insert.run(name, `https://${prefix}.example.com/mcp/${i}`, `${prefix}.example.com`, iso(T0));
  d.raw.exec("COMMIT");
}

test("sync plus discovery stays at 40,000 remotes when sync fills the last slot", { skip }, async () => {
  const d = db();
  addServer(d, { name: "held/cap", slug: "held--cap", remotes: ["https://held-cap.example.com/mcp"] });
  fillRemotes(d, "held/cap", MAX_TRACKED_REMOTES - 3, "held-cap");
  addServer(d, { name: "com.stripe/sync-slot", slug: "com-stripe--sync-slot", remotes: ["https://sync-slot.example.com/mcp"] });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, MAX_TRACKED_REMOTES - 1);
  const page = async () => ({
    servers: [
      registryItem("com.stripe/sync-slot", {
        remotes: [
          { type: "streamable-http", url: "https://sync-slot.example.com/sse" },
          { type: "streamable-http", url: "https://sync-slot.example.com/mcp" },
        ],
      }),
      discoverItem("com.stripe/after-sync", { url: "https://after-sync.example.com/mcp" }),
    ],
    metadata: {},
  });
  await runDaily(d, { now: () => T0, fetchPage: page });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, MAX_TRACKED_REMOTES);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'com.stripe/after-sync'").get().n, 0);
});

test("sync plus discovery stays at the tier-2 remote cap when sync fills the last slot", { skip }, async () => {
  const d = db();
  addServer(d, { name: "held/t2", slug: "held--t2", remotes: ["https://held-t2.example.com/mcp"] });
  fillRemotes(d, "held/t2", DISCOVERY_REMOTE_CAP - 3, "held-t2");
  addServer(d, { name: "com.stripe/sync-t2", slug: "com-stripe--sync-t2", remotes: ["https://sync-t2.example.com/mcp"] });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, DISCOVERY_REMOTE_CAP - 1);
  const page = async () => ({
    servers: [
      registryItem("com.stripe/sync-t2", {
        remotes: [
          { type: "streamable-http", url: "https://sync-t2.example.com/sse" },
          { type: "streamable-http", url: "https://sync-t2.example.com/mcp" },
        ],
      }),
      discoverItem("io.github.acme/after-sync-t2", { url: "https://after-sync-t2.example.com/mcp" }),
    ],
    metadata: {},
  });
  await runDaily(d, { now: () => T0, fetchPage: page });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes").get().n, DISCOVERY_REMOTE_CAP);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'io.github.acme/after-sync-t2'").get().n, 0);
});

test("discovery does not re-add a remote URL that sync just inserted", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/mcp", slug: "com-stripe--mcp", remotes: ["https://mcp.stripe.com"] });
  const page = async () => ({
    servers: [
      registryItem("com.stripe/mcp", {
        remotes: [
          { type: "streamable-http", url: "https://mcp.stripe.com" },
          { type: "streamable-http", url: "https://fresh-sync.example.com/mcp" },
        ],
      }),
      discoverItem("com.stripe/clone", { url: "https://FRESH-SYNC.example.com/mcp/" }),
    ],
    metadata: {},
  });
  await runDaily(d, { now: () => T0, fetchPage: page });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE url = 'https://fresh-sync.example.com/mcp'").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'com.stripe/clone'").get().n, 0);
});

test("a discovery batch failure leaves the daily sync, rollup, and prune committed", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/mcp", slug: "com-stripe--mcp", title: "Old", remotes: ["https://mcp.stripe.com"] });
  const day = Date.parse("2026-12-11T00:00:00Z");
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'oauth', 401, 120, 1)").run(iso(day + 3600_000));
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'oauth', 401, 80, 1)").run(iso(T0 - (CHECKS_RETENTION_DAYS + 1) * 24 * 3600_000));
  await runDaily(d, {
    now: () => T0,
    fetchPage: async () => ({
      servers: [registryItem("com.stripe/mcp", { title: "Stripe", remotes: [{ type: "streamable-http", url: "https://mcp.stripe.com" }] })],
      metadata: {},
    }),
  });
  const real = d.batch.bind(d);
  d.batch = async () => {
    throw new Error("discovery batch failed");
  };
  const out = await runDiscoverySlice(d, {
    now: () => T0,
    fetchPage: async () => ({
      servers: [discoverItem("com.stripe/uncommitted", { url: "https://uncommitted.example.com/mcp" })],
      metadata: {},
    }),
  });
  d.batch = real;
  assert.match(out.discoverError, /discovery batch failed/);
  assert.equal(d.raw.prepare("SELECT title FROM servers WHERE name = 'com.stripe/mcp'").get().title, "Stripe");
  assert.equal(d.raw.prepare("SELECT checks FROM daily WHERE day = '2026-12-11'").get().checks, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(iso(T0 - CHECKS_RETENTION_DAYS * 24 * 3600_000)).n, 0);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'sync_updated_since'").get().value, "2026-12-12T00:00:00Z");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'com.stripe/uncommitted'").get().n, 0);
});

test("discovery admits at most 3,000 new servers across two slices on the same UTC day", { skip }, async () => {
  const d = db();
  const first = Array.from({ length: 1600 }, (_, i) =>
    discoverItem(`io.github.acme/day-a-${String(i).padStart(3, "0")}`, { url: `https://day-a-${i}.example.com/mcp` }),
  );
  const second = Array.from({ length: 1600 }, (_, i) =>
    discoverItem(`io.github.acme/day-b-${String(i).padStart(3, "0")}`, { url: `https://day-b-${i}.example.com/mcp` }),
  );
  await runDiscoverySlice(d, { now: () => T0, fetchPage: async () => ({ servers: first, metadata: {} }) });
  await runDiscoverySlice(d, { now: () => T0 + 3600_000, fetchPage: async () => ({ servers: second, metadata: {} }) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers").get().n, DISCOVERY_MAX_NEW_SERVERS_PER_DAY);
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_day'").get().value, "2026-12-12");
  assert.equal(d.raw.prepare("SELECT value FROM meta WHERE key = 'discover_day_count'").get().value, String(DISCOVERY_MAX_NEW_SERVERS_PER_DAY));
});

test("discovery admits tier 1 servers before tier 2 when the daily cap binds", { skip }, async () => {
  const d = db();
  const servers = [
    ...Array.from({ length: DISCOVERY_MAX_NEW_SERVERS_PER_DAY }, (_, i) =>
      discoverItem(`io.github.acme/t2-${String(i).padStart(2, "0")}`, { url: `https://t2-${i}.example.com/mcp` }),
    ),
    discoverItem("com.stripe/priority", { url: "https://priority.example.com/mcp" }),
  ];
  await runDiscoverySlice(d, { now: () => T0, fetchPage: async () => ({ servers, metadata: {} }) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers").get().n, DISCOVERY_MAX_NEW_SERVERS_PER_DAY);
  assert.equal(d.raw.prepare("SELECT tier FROM servers WHERE name = 'com.stripe/priority'").get().tier, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name LIKE 'io.github.acme/t2-%'").get().n, DISCOVERY_MAX_NEW_SERVERS_PER_DAY - 1);
});

test("discovery stores one remote when a server lists slash and non-slash variants", { skip }, async () => {
  const d = db();
  const page = async () => ({
    servers: [
      discoverItem("com.stripe/both-slash", {
        remotes: [
          { type: "streamable-http", url: "https://both.example.com/mcp" },
          { type: "streamable-http", url: "https://both.example.com/mcp/" },
        ],
      }),
    ],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.equal(remotesOf(d, "com.stripe/both-slash").length, 1);
});

test("next-day sync does not add a shared URL discovery already skipped", { skip }, async () => {
  const d = db();
  addServer(d, { name: "held/x", slug: "held--x", remotes: ["https://shared-day.example.com/mcp"] });
  const page = async () => ({
    servers: [
      discoverItem("com.stripe/shared-day", {
        remotes: [
          { type: "streamable-http", url: "https://shared-day.example.com/mcp" },
          { type: "streamable-http", url: "https://unique-day.example.com/mcp" },
        ],
      }),
    ],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: page });
  assert.deepEqual(remotesOf(d, "com.stripe/shared-day").map((r) => r.url), ["https://unique-day.example.com/mcp"]);
  await runDaily(d, { now: () => T0 + 24 * 3600_000, fetchPage: page });
  assert.deepEqual(remotesOf(d, "com.stripe/shared-day").map((r) => r.url), ["https://unique-day.example.com/mcp"]);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE url = 'https://shared-day.example.com/mcp'").get().n, 1);
});

test("next-day sync does not add a slash variant of a discovered remote", { skip }, async () => {
  const d = db();
  const day1 = async () => ({
    servers: [discoverItem("com.stripe/both-day", { url: "https://both.example.com/mcp" })],
    metadata: {},
  });
  await runDiscoverySlice(d, { now: () => T0, fetchPage: day1 });
  assert.deepEqual(remotesOf(d, "com.stripe/both-day").map((r) => r.url), ["https://both.example.com/mcp"]);
  const day2 = async () => ({
    servers: [discoverItem("com.stripe/both-day", { url: "https://both.example.com/mcp/" })],
    metadata: {},
  });
  await runDaily(d, { now: () => T0 + 24 * 3600_000, fetchPage: day2 });
  assert.deepEqual(remotesOf(d, "com.stripe/both-day").map((r) => r.url), ["https://both.example.com/mcp"]);
});

test("next-day sync does not add a case and slash variant of the same server remote", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/own", slug: "com-stripe--own", remotes: ["https://own.example.com/mcp"] });
  const page = async () => ({
    servers: [discoverItem("com.stripe/own", { url: "https://OWN.example.com/mcp/" })],
    metadata: {},
  });
  await runDaily(d, { now: () => T0 + 24 * 3600_000, fetchPage: page });
  assert.deepEqual(remotesOf(d, "com.stripe/own").map((r) => r.url), ["https://own.example.com/mcp"]);
});

test("sync stores one remote when a tracked server lists slash and non-slash variants", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.stripe/pass", slug: "com-stripe--pass", remotes: ["https://pass-kept.example.com/mcp"] });
  const page = async () => ({
    servers: [
      registryItem("com.stripe/pass", {
        remotes: [
          { type: "streamable-http", url: "https://pass.example.com/mcp" },
          { type: "streamable-http", url: "https://pass.example.com/mcp/" },
        ],
      }),
    ],
    metadata: {},
  });
  await runDaily(d, { now: () => T0, fetchPage: page });
  assert.deepEqual(
    remotesOf(d, "com.stripe/pass").map((r) => r.url).sort(),
    ["https://pass-kept.example.com/mcp", "https://pass.example.com/mcp"],
  );
});

test("syncRegistry still skips unknown servers", { skip }, async () => {
  const d = db();
  const out = await syncRegistry(d, T0, {
    fetchPage: async () => ({
      servers: [discoverItem("com.stripe/still-unknown", { url: "https://still-unknown.example.com/mcp" })],
      metadata: {},
    }),
  });
  await d.batch(out.statements);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM servers WHERE name = 'com.stripe/still-unknown'").get().n, 0);
});

// --- HTTP routes ----------------------------------------------------------------------

const GOOD = "An official MCP server with a useful, long description for people.";

function siteDb() {
  const d = db();
  addServer(d, { name: "com.stripe/mcp", slug: "com-stripe--mcp", title: "Stripe", description: GOOD, official: 1, vendorKeys: ",stripe,", remotes: ["https://mcp.stripe.com"] });
  addServer(d, { name: "com.stripe/agent", slug: "com-stripe--agent", title: "Stripe Agent", description: GOOD, official: 1, vendorKeys: ",stripe,", remotes: ["https://agent.stripe.com/mcp"] });
  addServer(d, { name: "io.github.x/thin", slug: "io-github-x--thin", title: "Thin", description: "short", tier: 2, remotes: ["https://thin.example.com/mcp"] });
  addServer(d, { name: "io.github.x/evil", slug: "io-github-x--evil", title: "<script>alert(1)</script>", description: `<img src=x onerror=alert(1)> ${GOOD}`, remotes: ["https://evil.example.com/mcp"] });
  addServer(d, { name: "io.github.x/oo", slug: "io-github-x--oo", title: "Opted", description: GOOD, optedOut: 1, remotes: ["https://oo.example.com/mcp"] });
  addServer(d, { name: "io.github.x/gone", slug: "io-github-x--gone", title: "Gone", removedAt: iso(T0), remotes: ["https://gone.example.com/mcp"] });
  d.raw.prepare("INSERT INTO slug_aliases (old_slug, name) VALUES ('com-stripe--old', 'com.stripe/mcp')").run();
  // Checked for 2 days, except the thin one; one check row per remote.
  d.raw.prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_http_status = 401, last_checked_at = ?, first_checked_at = ?, last_state_change_at = ?, next_check_at = ?").run(iso(T0 - 5 * MIN), iso(T0 - 48 * HOUR), iso(T0 - 48 * HOUR), iso(T0 + 25 * MIN));
  d.raw.prepare("UPDATE remotes SET first_checked_at = ? WHERE host = 'thin.example.com'").run(iso(T0 - HOUR));
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) SELECT id, ?, 'oauth', 401, 150, 1 FROM remotes").run(iso(T0 - 5 * MIN));
  d.raw.prepare("INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited) VALUES (?, ?, 6, 6, 6, 0, 0)").run(iso(T0 - 5 * MIN), iso(T0 - 5 * MIN));
  return d;
}

async function get(d, path, { method = "GET", cache = null, env } = {}) {
  const res = await handleStatusRequest(new Request(`https://mcp.nodewright.com${path}`, { method }), env ?? { STATUS_DB: d }, null, { now: () => T0, cache });
  const body = method === "HEAD" ? "" : await res.text();
  return { res, body, status: res.status, type: res.headers.get("content-type") ?? "" };
}

test("GET /status renders the overview with counts, vendors and install box", { skip }, async () => {
  const d = siteDb();
  const { status: code, body, res, type } = await get(d, "/status");
  assert.equal(code, 200);
  assert.match(type, /text\/html/);
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(body, /<title>MCP Server Status: Live Uptime for 4 Remote Servers \| NodeWright<\/title>/);
  assert.match(body, /href="\/status\/vendor\/stripe"/);
  assert.match(body, /Add to Cursor/);
  assert.match(body, /content="index,follow"/);
  assert.doesNotMatch(body, /<script>alert/);
  assert.doesNotMatch(body, /Opted|Gone/, "opted-out and removed servers are not listed");
  const blocks = [...body.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const list = blocks.find((b) => b["@type"] === "ItemList");
  assert.ok(list, "overview JSON-LD ItemList is present");
  assert.deepEqual(
    list.itemListElement.map((item) => item.url),
    [
      "https://mcp.nodewright.com/status/com-stripe--agent",
      "https://mcp.nodewright.com/status/com-stripe--mcp",
      "https://mcp.nodewright.com/status/io-github-x--evil",
    ],
  );
});

test("GET /status/<slug> renders an indexable server page with uptime", { skip }, async () => {
  const { status: code, body } = await get(siteDb(), "/status/com-stripe--mcp");
  assert.equal(code, 200);
  assert.match(body, /<title>Stripe MCP Server Status: Is It Down\? \| NodeWright<\/title>/);
  assert.match(body, /content="index,follow"/);
  assert.match(body, /100%/);
  assert.match(body, /150 ms/);
  assert.match(body, /More Stripe MCP servers/);
  assert.match(body, /href="\/status\/com-stripe--agent"/);
  assert.match(body, /Connect to Stripe/);
});

test("thin or new servers are noindex; hostile registry text is escaped end to end", { skip }, async () => {
  const d = siteDb();
  assert.match((await get(d, "/status/io-github-x--thin")).body, /content="noindex,follow"/);
  const evil = await get(d, "/status/io-github-x--evil");
  assert.equal(evil.status, 200);
  assert.doesNotMatch(evil.body, /<script>alert/);
  assert.doesNotMatch(evil.body, /<img src=x/);
  assert.match(evil.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("opted-out, removed, unknown and renamed slugs", { skip }, async () => {
  const d = siteDb();
  const oo = await get(d, "/status/io-github-x--oo");
  assert.equal(oo.status, 200);
  assert.match(oo.body, /The owner asked not to be monitored/);
  assert.match(oo.body, /noindex/);
  assert.equal((await get(d, "/status/io-github-x--gone")).status, 410);
  const missing = await get(d, "/status/nope--nope");
  assert.equal(missing.status, 404);
  assert.match(missing.body, /noindex/);
  const alias = await get(d, "/status/com-stripe--old");
  assert.equal(alias.status, 301);
  assert.equal(alias.res.headers.get("location"), "https://mcp.nodewright.com/status/com-stripe--mcp");
});

test("non-canonical URLs 301 to lowercase without a trailing slash", { skip }, async () => {
  const d = siteDb();
  for (const [from, to] of [
    ["/status/", "/status"],
    ["/Status/Com-Stripe--MCP", "/status/com-stripe--mcp"],
    ["/status/com-stripe--mcp/", "/status/com-stripe--mcp"],
  ]) {
    const { status: code, res } = await get(d, from);
    assert.equal(code, 301, from);
    assert.equal(res.headers.get("location"), `https://mcp.nodewright.com${to}`);
  }
});

test("GET /status/vendor/<key> lists a vendor's servers; unknown vendors 404", { skip }, async () => {
  const d = siteDb();
  const v = await get(d, "/status/vendor/stripe");
  assert.equal(v.status, 200);
  assert.equal(v.res.headers.get("cache-control"), "public, max-age=600");
  assert.match(v.body, /<title>Stripe MCP server status \| NodeWright<\/title>/);
  assert.match(v.body, /com-stripe--mcp/);
  assert.match(v.body, /com-stripe--agent/);
  assert.doesNotMatch(v.body, /thin/);
  assert.equal((await get(d, "/status/vendor/notavendor")).status, 404);
  assert.equal((await get(d, "/status/vendor/github")).status, 200, "an allowlisted vendor with no servers");
  assert.match((await get(d, "/status/vendor/github")).body, /noindex/);
});

test("GET /status/about works without D1 and states what the tool watch stores", { skip }, async () => {
  const { status: code, body, res } = await get(null, "/status/about", { env: {} });
  assert.equal(code, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.match(body, /NodeWright-MCP-Status\/1\.0/);
  assert.match(body, /opt-out issue/);
  assert.match(body, /2026-07-28/);
  assert.match(body, /2025-06-18/);
  assert.match(body, /No paid placement or paid ranking, ever/);
  assert.match(body, /verifiable provenance/);
  assert.match(body, /not a safety verdict, a security audit, or a malware scan/);
  assert.match(body, /Status pages use no cookies\. Cloudflare Web Analytics counts page views in aggregate/);
  assert.doesNotMatch(body, /never read or store response bodies/);
  assert.match(body, /href="\/privacy"/);
  assert.match(body, /href="\/terms"/);
  assert.match(body, /href="\/support"/);
});

test("JSON API: summary and per-server, with CORS and the untrusted notice", { skip }, async () => {
  const d = siteDb();
  const sum = await get(d, "/status/api/summary.json");
  assert.equal(sum.status, 200);
  assert.match(sum.type, /application\/json/);
  assert.equal(sum.res.headers.get("access-control-allow-origin"), "*");
  const data = JSON.parse(sum.body);
  assert.match(data.notice, /UNTRUSTED THIRD-PARTY DATA/);
  assert.equal(data.servers.length, 4);
  assert.equal(data.counts.up, 4);
  assert.equal(data.total, 4);
  assert.equal(data.page, 1);
  assert.equal(data.pageSize, SUMMARY_PAGE_SIZE);
  assert.equal(data.nextPage, null);
  const one = JSON.parse((await get(d, "/status/api/com-stripe--mcp.json")).body);
  assert.equal(one.name, "com.stripe/mcp");
  assert.equal(one.state, "up");
  assert.equal(one.remotes[0].uptime24h, 1);
  assert.equal(one.remotes[0].p50LatencyMs24h, 150);
  assert.equal((await get(d, "/status/api/nope.json")).status, 404);
  assert.deepEqual(JSON.parse((await get(d, "/status/api/io-github-x--oo.json")).body).optedOut, true);
  const pre = await get(d, "/status/api/summary.json", { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.equal(pre.res.headers.get("access-control-allow-origin"), "*");
});

test("badge SVG per server", { skip }, async () => {
  const d = siteDb();
  const b = await get(d, "/status/badge/com-stripe--mcp.svg");
  assert.equal(b.status, 200);
  assert.match(b.type, /image\/svg\+xml/);
  assert.match(b.body, />reachable</);
  assert.equal((await get(d, "/status/badge/nope.svg")).status, 404);
});

test("sitemap index, sitemap-status (indexable only) and robots.txt", { skip }, async () => {
  const d = siteDb();
  const idx = await get(d, "/sitemap.xml");
  assert.equal(idx.status, 200);
  assert.match(idx.type, /application\/xml/);
  assert.match(idx.body, /sitemap-status\.xml/);
  const sm = await get(d, "/sitemap-status.xml");
  assert.equal(sm.res.headers.get("cache-control"), "public, max-age=3600");
  for (const yes of ["com-stripe--mcp", "com-stripe--agent", "io-github-x--evil", "vendor/stripe", "/status/about", "/status/map"]) assert.match(sm.body, new RegExp(yes));
  for (const no of ["thin", "io-github-x--oo", "gone"]) assert.doesNotMatch(sm.body, new RegExp(no));
  const robots = await get(d, "/robots.txt");
  assert.match(robots.type, /text\/plain/);
  assert.match(robots.body, /Disallow: \/status\/api\//);
  assert.match(robots.body, /Sitemap: https:\/\/mcp\.nodewright\.com\/sitemap\.xml/);
});

test("methods: POST is 405, HEAD has no body", { skip }, async () => {
  const d = siteDb();
  const post = await get(d, "/status", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.res.headers.get("allow"), "GET, HEAD");
  const head = await handleStatusRequest(new Request("https://mcp.nodewright.com/status", { method: "HEAD" }), { STATUS_DB: d }, null, { now: () => T0, cache: null });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("no D1 binding is a 503; a D1 error is a generic 500 with no details", { skip }, async () => {
  assert.equal((await get(null, "/status", { env: {} })).status, 503);
  const broken = { prepare() { throw new Error("SECRET internal detail"); } };
  const errors = [];
  const res = await handleStatusRequest(new Request("https://mcp.nodewright.com/status"), { STATUS_DB: broken }, null, { now: () => T0, cache: null, onError: (e) => errors.push(e) });
  assert.equal(res.status, 500);
  const body = await res.text();
  assert.doesNotMatch(body, /SECRET/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(errors.length, 1);
});

test("responses are cached by canonical URL, and query strings can't bust the cache", { skip }, async () => {
  const d = siteDb();
  const store = new Map();
  const cache = {
    async match(req) {
      return store.get(req.url)?.clone();
    },
    async put(req, res) {
      store.set(req.url, res);
    },
  };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const first = await handleStatusRequest(new Request("https://mcp.nodewright.com/status?x=1"), { STATUS_DB: d }, ctx, { now: () => T0, cache });
  await Promise.all(waits);
  assert.equal(first.status, 200);
  assert.deepEqual([...store.keys()], ["https://mcp.nodewright.com/status"]);
  d.resetStats();
  const second = await handleStatusRequest(new Request("https://mcp.nodewright.com/status?bust=2"), { STATUS_DB: d }, ctx, { now: () => T0, cache });
  assert.equal(second.status, 200);
  assert.equal(d.stats.queries, 0, "served from cache without D1");
  // 500s are not cached.
  const broken = { prepare() { throw new Error("boom"); } };
  await handleStatusRequest(new Request("https://mcp.nodewright.com/status/vendor/stripe"), { STATUS_DB: broken }, ctx, { now: () => T0, cache, onError: () => {} });
  await Promise.all(waits);
  assert.equal(store.has("https://mcp.nodewright.com/status/vendor/stripe"), false);
});

test("an unknown server slug 404 is publicly cacheable and cached, so repeats skip D1", { skip }, async () => {
  const d = siteDb();
  const store = new Map();
  const cache = {
    async match(req) {
      return store.get(req.url)?.clone();
    },
    async put(req, res) {
      store.set(req.url, res);
    },
  };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const first = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/nope--nope"), { STATUS_DB: d }, ctx, { now: () => T0, cache });
  await Promise.all(waits);
  assert.equal(first.status, 404);
  assert.equal(first.headers.get("cache-control"), "public, max-age=60");
  assert.ok(store.has("https://mcp.nodewright.com/status/nope--nope"));
  d.resetStats();
  const second = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/nope--nope?x=1"), { STATUS_DB: d }, ctx, { now: () => T0, cache });
  assert.equal(second.status, 404);
  assert.equal(second.headers.get("cache-control"), "public, max-age=60");
  assert.equal(d.stats.queries, 0, "served from cache without D1");
  // Without a cache the header is still there.
  assert.equal((await get(d, "/status/nope--nope")).res.headers.get("cache-control"), "public, max-age=60");
});

test("a tool-list change is stored as hashes and the signed feed omits descriptions", { skip }, async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { verifyUtf8 } = await import("../status/src/feed-sign.mjs");
  const { hashToolList } = await import("../status/src/tool-watch.mjs");
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  const d = db();
  addServer(d, { name: "com.example/mcp", slug: "com-example--mcp", remotes: ["https://tools.example.com/mcp"] });
  const poison = "POISON-DESC-not-in-the-feed";
  const first = hashToolList([{ name: "alpha", description: poison, inputSchema: { type: "object" } }]);
  const second = hashToolList([{ name: "alpha", description: "edited", inputSchema: { type: "object" } }]);
  let generation = 0;
  const probe = async (remotes) => ({
    results: remotes.map((remote) => {
      const snap = generation === 0 ? first : second;
      return {
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 12,
        authHint: "open",
        redirectHost: null,
        specVersion: "2026-07-28",
        toolSnapshot: { specVersion: "2026-07-28", toolCount: snap.toolCount, listHash: snap.listHash, tools: snap.tools },
      };
    }),
  });
  await runProbeCycle(d, { now: () => T0, rng, probe });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0, "first list is a baseline");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots").get().n, 1);
  assert.doesNotMatch(d.raw.prepare("SELECT tools_json FROM tool_snapshots").get().tools_json, /POISON/);
  generation = 1;
  await runProbeCycle(d, { now: () => T0 + 40 * MIN, rng, probe });
  const change = d.raw.prepare("SELECT change_type, tool_name FROM tool_changes").get();
  assert.equal(change.change_type, "changed");
  assert.equal(change.tool_name, "alpha");
  const env = { STATUS_DB: d, FEED_SIGNING_PRIVATE_KEY: pem };
  const feed = await get(d, "/status/feeds/changes.json", { env });
  assert.equal(feed.status, 200);
  assert.doesNotMatch(feed.body, /POISON/);
  assert.match(feed.body, /"changeType":"changed"/);
  assert.equal(verifyUtf8(feed.res.headers.get("x-nodewright-public-key"), feed.body, feed.res.headers.get("x-nodewright-ed25519")), true);
  const atom = await get(d, "/status/feeds/changes.atom", { env });
  assert.match(atom.type, /application\/atom\+xml/);
  assert.doesNotMatch(atom.body, /POISON/);
  assert.equal(verifyUtf8(atom.res.headers.get("x-nodewright-public-key"), atom.body, atom.res.headers.get("x-nodewright-ed25519")), true);
  const history = await get(d, "/status/feeds/servers/com-example--mcp.json", { env });
  assert.equal(history.status, 200);
  assert.doesNotMatch(history.body, /POISON/);
  assert.match(history.body, /"listHash"/);
  const page = await get(d, "/status/com-example--mcp", { env });
  assert.match(page.body, /alpha/);
  assert.doesNotMatch(page.body, /POISON/);
});

test("paging with sub-minute timestamps returns every event once", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/pages", slug: "com-example--pages", remotes: ["https://pages.example.com/mcp"] });
  const insert = `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count)
    SELECT id, server_name, ?, '2026-07-28', 'added', ?, ?, 'cc', 1 FROM remotes WHERE server_name = ?`;
  const names = [];
  for (let i = 0; i < 120; i++) {
    const name = `e${String(i).padStart(3, "0")}`;
    names.push(name);
    d.raw.prepare(insert).run(new Date(T0 - (120 - i) * 20_000).toISOString(), name, "a".repeat(64), "com.example/pages");
  }
  async function walk(limit) {
    const seen = [];
    let path = `/status/feeds/changes.json?limit=${limit}`;
    for (let page = 0; page < 40; page++) {
      const body = JSON.parse((await get(d, path)).body);
      assert.ok(body.events.length <= limit);
      for (const event of body.events) seen.push(event.toolName);
      if (!body.next) break;
      const next = new URL(body.next);
      assert.match(next.searchParams.get("before"), /T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
      path = `${next.pathname}${next.search}`;
    }
    return seen;
  }
  for (const limit of [100, 10, 7]) {
    const seen = await walk(limit);
    assert.equal(seen.length, 120, `limit ${limit} returned ${seen.length}`);
    assert.equal(new Set(seen).size, 120, `limit ${limit} repeated an event`);
    assert.deepEqual([...seen].sort(), [...names].sort());
  }
});

test("an unchanged tool list still updates the read time", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/same", slug: "com-example--same", remotes: ["https://same.example.com/mcp"] });
  const snapshot = manyTools(2);
  const probe = async (remotes) => ({
    results: remotes.map((remote) => ({
      url: remote.url,
      transport: "streamable-http",
      reachable: true,
      httpStatus: 200,
      latencyMs: 5,
      authHint: "open",
      redirectHost: null,
      toolSnapshot: snapshot,
    })),
  });
  await runProbeCycle(d, { now: () => T0, rng, probe });
  const firstJson = d.raw.prepare("SELECT tools_json FROM remotes").get().tools_json;
  assert.equal(d.raw.prepare("SELECT tools_checked_at FROM remotes").get().tools_checked_at, iso(T0));
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(T0));
  await runProbeCycle(d, { now: () => T0 + MIN, rng, probe });
  assert.equal(d.raw.prepare("SELECT tools_json FROM remotes").get().tools_json, firstJson);
  assert.equal(d.raw.prepare("SELECT tools_checked_at FROM remotes").get().tools_checked_at, iso(T0 + MIN));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
});

test("a failed check keeps the previous tool read time", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/keep", slug: "com-example--keep", remotes: ["https://keep.example.com/mcp"] });
  const snapshot = manyTools(2);
  const outcome = (extra) => async (remotes) => ({
    results: remotes.map((remote) => ({
      url: remote.url,
      transport: "streamable-http",
      redirectHost: null,
      toolSnapshot: null,
      ...extra,
    })),
  });
  await runProbeCycle(d, {
    now: () => T0,
    rng,
    probe: outcome({ reachable: true, httpStatus: 200, latencyMs: 5, authHint: "open", toolSnapshot: snapshot }),
  });
  assert.equal(d.raw.prepare("SELECT tools_checked_at FROM remotes").get().tools_checked_at, iso(T0));
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(T0));
  await runProbeCycle(d, {
    now: () => T0 + MIN,
    rng,
    probe: outcome({ reachable: true, httpStatus: 500, latencyMs: 5, authHint: "http_error" }),
  });
  assert.equal(d.raw.prepare("SELECT tools_checked_at FROM remotes").get().tools_checked_at, iso(T0));
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(T0));
  await runProbeCycle(d, {
    now: () => T0 + 2 * MIN,
    rng,
    probe: outcome({ reachable: false, httpStatus: null, latencyMs: null, authHint: "unreachable" }),
  });
  assert.equal(d.raw.prepare("SELECT tools_checked_at FROM remotes").get().tools_checked_at, iso(T0));
  assert.match(d.raw.prepare("SELECT tools_json FROM remotes").get().tools_json, /tool-0/);
});

test("opted-out hosts are left out of the change feeds, and the JSON feed pages", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.visible/mcp", slug: "com-visible--mcp", remotes: ["https://visible.example.com/mcp"] });
  addServer(d, { name: "com.hidden/mcp", slug: "com-hidden--mcp", remotes: ["https://api.hidden.example.com/mcp"] });
  const insert = `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count)
    SELECT id, server_name, ?, '2026-07-28', 'added', 'alpha', ?, 'cc', 1 FROM remotes WHERE server_name = ?`;
  d.raw.prepare(insert).run("2026-12-12T00:00:00.000Z", "a".repeat(64), "com.visible/mcp");
  d.raw.prepare(insert).run("2026-12-11T00:00:00.000Z", "b".repeat(64), "com.visible/mcp");
  d.raw.prepare(insert).run("2026-12-12T01:00:00.000Z", "c".repeat(64), "com.hidden/mcp");
  d.raw.prepare("INSERT INTO optouts (host, added_at, note) VALUES ('hidden.example.com', ?, 'owner')").run(iso(T0));
  const first = JSON.parse((await get(d, "/status/feeds/changes.json?limit=1")).body);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].server, "com.visible/mcp");
  assert.equal(first.events[0].seenAt, "2026-12-12T00:00:00.000Z");
  assert.ok(first.next?.includes("before="));
  assert.doesNotMatch(JSON.stringify(first), /com\.hidden/);
  assert.doesNotMatch(JSON.stringify(first), /hidden\.example/);
  const nextUrl = new URL(first.next);
  const second = JSON.parse((await get(d, `${nextUrl.pathname}${nextUrl.search}`)).body);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].seenAt, "2026-12-11T00:00:00.000Z");
  assert.equal(second.next, null);
  for (const path of ["/status/feeds/changes.atom", "/status/feeds/changes.rss"]) {
    const res = await get(d, path);
    assert.equal(res.status, 200, path);
    assert.doesNotMatch(res.body, /com\.hidden/);
    assert.match(res.body, /com\.visible/);
  }
  assert.match((await get(d, "/status/feeds/changes.rss")).body, /<rss version="2.0">/);
});

test("a missing tool-watch migration does not fail checks, feeds or the correction log", { skip }, async () => {
  const d = createFakeD1(sqlite, { migrate: false });
  d.raw.exec(migrationFiles().find((file) => file.name.startsWith("0001")).sql);
  addServer(d, { name: "com.example/mcp", slug: "com-example--mcp", remotes: ["https://tools.example.com/mcp"] });
  await runProbeCycle(d, {
    now: () => T0,
    rng,
    probe: async (remotes) => ({
      results: remotes.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 5,
        authHint: "open",
        redirectHost: null,
        specVersion: "2026-07-28",
        toolSnapshot: { specVersion: "2026-07-28", toolCount: 1, listHash: "abc", tools: [{ name: "alpha", hash: "abc" }] },
      })),
    }),
  });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT state FROM remotes").get().state, "up");
  const feed = JSON.parse((await get(d, "/status/feeds/changes.json")).body);
  assert.deepEqual(feed.events, []);
  assert.equal(feed.next, null);
  const corrections = await get(d, "/status/corrections");
  assert.equal(corrections.status, 200);
  assert.match(corrections.body, /No corrections have been published/);
  const daily = await runDaily(d, { now: () => T0 + 48 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) });
  assert.ok(daily.statements >= 5);
});

test("a failed tool-watch batch does not undo the status write", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/mcp", slug: "com-example--mcp", remotes: ["https://tools.example.com/mcp"] });
  const real = d.batch.bind(d);
  let n = 0;
  d.batch = async (statements) => {
    n += 1;
    if (statements.some((statement) => statement.sql.includes("INSERT INTO tool_snapshots") || statement.sql.includes("INSERT INTO tool_changes"))) {
      throw new Error("tool batch failed");
    }
    return real(statements);
  };
  const summary = await runProbeCycle(d, {
    now: () => T0,
    rng,
    probe: async (remotes) => ({
      results: remotes.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 5,
        authHint: "open",
        redirectHost: null,
        toolSnapshot: {
          specVersion: "2026-07-28",
          toolCount: 1,
          listHash: "a".repeat(64),
          tools: [{ name: "alpha", hash: "b".repeat(64), fields: { name: "c".repeat(64) } }],
        },
      })),
    }),
  });
  assert.equal(summary.selected, 1);
  assert.equal(d.raw.prepare("SELECT state FROM remotes").get().state, "up");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
});

function rejectOversizedBinds(d, max = 2_000_000) {
  const prepare = d.prepare.bind(d);
  d.prepare = (sql) => {
    const stmt = prepare(sql);
    const bind = stmt.bind.bind(stmt);
    stmt.bind = (...params) => {
      for (const param of params) {
        if (typeof param === "string" && new TextEncoder().encode(param).length > max) {
          throw new Error(`bound value exceeds ${max}`);
        }
      }
      return bind(...params);
    };
    return stmt;
  };
}

function manyTools(count) {
  const hash = "cd".repeat(32);
  const tools = [];
  for (let i = 0; i < count; i++) {
    tools.push({
      name: `tool-${i}`,
      hash,
      fields: { name: hash, description: hash, inputSchema: hash, outputSchema: hash, annotations: hash },
    });
  }
  return {
    specVersion: "2026-07-28",
    toolCount: count,
    listHash: "ef".repeat(32),
    tools,
  };
}

test("a large tool list does not drop the status rows", { skip }, async () => {
  const d = db();
  rejectOversizedBinds(d);
  for (let i = 0; i < 30; i++) {
    addServer(d, {
      name: `com.example/wide-${i}`,
      slug: `com-example--wide-${i}`,
      remotes: [`https://wide-${i}.example.com/mcp`],
    });
  }
  const snapshot = manyTools(400);
  await runProbeCycle(d, {
    now: () => T0,
    rng,
    probe: async (remotes) => ({
      results: remotes.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 5,
        authHint: "open",
        redirectHost: null,
        toolSnapshot: snapshot,
      })),
    }),
  });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 30);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE last_checked_at IS NULL").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE state = 'up'").get().n, 30);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots").get().n, 30);
  const stored = d.raw.prepare("SELECT tools_json, list_hash FROM remotes").all();
  assert.equal(stored.length, 30);
  for (const row of stored) {
    assert.equal(row.list_hash, snapshot.listHash);
    assert.match(row.tools_json, /tool-399/);
    assert.doesNotMatch(row.tools_json, /"skipped":true/);
  }
});

test("one oversized tool list is stored as a marker and status rows still land", { skip }, async () => {
  const d = db();
  rejectOversizedBinds(d);
  addServer(d, { name: "com.example/huge", slug: "com-example--huge", remotes: ["https://huge.example.com/mcp"] });
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    await runProbeCycle(d, {
      now: () => T0,
      rng,
      toolValueBudget: 80,
      toolBatchBudget: 1_500_000,
      probe: async (remotes) => ({
        results: remotes.map((remote) => ({
          url: remote.url,
          transport: "streamable-http",
          reachable: true,
          httpStatus: 200,
          latencyMs: 5,
          authHint: "open",
          redirectHost: null,
          toolSnapshot: manyTools(3),
        })),
      }),
    });
  } finally {
    console.error = realError;
  }
  assert.equal(d.raw.prepare("SELECT state FROM remotes").get().state, "up");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 1);
  const row = d.raw.prepare("SELECT tools_json, list_hash FROM remotes").get();
  assert.equal(row.list_hash, "ef".repeat(32));
  assert.deepEqual(JSON.parse(row.tools_json), { skipped: true, listHash: "ef".repeat(32) });
  const snap = d.raw.prepare("SELECT tools_json FROM tool_snapshots").get();
  assert.deepEqual(JSON.parse(snap.tools_json), { skipped: true, listHash: "ef".repeat(32) });
  assert.match(errors.join("\n"), /skipped marker/);
});

test("a failed change-row batch is emitted again on the next check", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/retry", slug: "com-example--retry", remotes: ["https://retry.example.com/mcp"] });
  const first = manyTools(2);
  const second = manyTools(3);
  second.listHash = "ab".repeat(32);
  const probeFor = (snapshot) => async (remotes) => ({
    results: remotes.map((remote) => ({
      url: remote.url,
      transport: "streamable-http",
      reachable: true,
      httpStatus: 200,
      latencyMs: 5,
      authHint: "open",
      redirectHost: null,
      toolSnapshot: snapshot,
    })),
  });
  await runProbeCycle(d, { now: () => T0, rng, probe: probeFor(first) });
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes").get().list_hash, first.listHash);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
  const real = d.batch.bind(d);
  d.batch = async (statements) => {
    if (statements.some((statement) => statement.sql.includes("INSERT INTO tool_changes"))) {
      throw new Error("change batch failed");
    }
    return real(statements);
  };
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(T0));
  await runProbeCycle(d, { now: () => T0 + MIN, rng, probe: probeFor(second) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 2);
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes").get().list_hash, first.listHash);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
  d.batch = real;
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(T0));
  await runProbeCycle(d, { now: () => T0 + 2 * MIN, rng, probe: probeFor(second) });
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes").get().list_hash, second.listHash);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 1);
  assert.equal(d.raw.prepare("SELECT change_type, tool_name FROM tool_changes").get().tool_name, "tool-2");
});

test("Atom and RSS ignore since so one caller cannot cache an empty feed", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.example/feed", slug: "com-example--feed", remotes: ["https://feed.example.com/mcp"] });
  const remoteId = d.raw.prepare("SELECT id FROM remotes").get().id;
  d.raw
    .prepare(
      `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count)
       VALUES (?, 'com.example/feed', ?, '2026-07-28', 'added', 'alpha', ?, 'cc', 1)`,
    )
    .run(remoteId, iso(T0), "a".repeat(64));
  const store = new Map();
  const cache = {
    async match(req) {
      return store.get(req.url)?.clone();
    },
    async put(req, res) {
      store.set(req.url, res);
    },
  };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const narrow = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/feeds/changes.atom?since=2026-12-12T01:00:00.000Z"),
    { STATUS_DB: d },
    ctx,
    { now: () => T0 + 2 * HOUR, cache },
  );
  await Promise.all(waits);
  const narrowBody = await narrow.text();
  assert.match(narrowBody, /alpha/);
  const again = await handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/feeds/changes.atom"),
    { STATUS_DB: d },
    ctx,
    { now: () => T0 + 2 * HOUR, cache },
  );
  assert.match(await again.text(), /alpha/);
  assert.equal([...store.keys()].some((key) => key.includes("since=")), false);
});

test("the daily job deletes tool rows for an opted-out host", { skip }, async () => {
  const d = db();
  addServer(d, { name: "com.hidden/mcp", slug: "com-hidden--mcp", remotes: ["https://api.hidden.example.com/mcp"] });
  const remoteId = d.raw.prepare("SELECT id FROM remotes").get().id;
  d.raw
    .prepare(
      `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count)
       VALUES (?, 'com.hidden/mcp', ?, '2026-07-28', 'added', 'alpha', ?, 'cc', 1)`,
    )
    .run(remoteId, iso(T0), "a".repeat(64));
  d.raw
    .prepare(
      `INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json)
       VALUES (?, 'com.hidden/mcp', ?, '2026-07-28', 1, 'cc', '[]')`,
    )
    .run(remoteId, iso(T0));
  d.raw.prepare("UPDATE remotes SET tools_json = ?, list_hash = 'cc' WHERE id = ?").run("[{\"name\":\"alpha\"}]", remoteId);
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES ('hidden.example.com', ?)").run(iso(T0));
  await runDaily(d, { now: () => T0 + 48 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots").get().n, 0);
  assert.equal(d.raw.prepare("SELECT tools_json FROM remotes").get().tools_json, null);
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes").get().list_hash, null);
});

test("an uncached server page reads few D1 rows", { skip }, async () => {
  const d = siteDb();
  d.resetStats();
  await get(d, "/status/com-stripe--mcp");
  assert.ok(d.stats.queries <= 16, `${d.stats.queries} queries`);
});

test("newly discovered remotes get next_check_at spread over 24 hours", { skip }, async () => {
  const d = db();
  const servers = Array.from({ length: 8 }, (_, i) =>
    discoverItem(`io.github.acme/spread-${i}`, { url: `https://spread-${i}.example.com/mcp` }),
  );
  await runDiscoverySlice(d, { now: () => T0, fetchPage: async () => ({ servers, metadata: {} }) });
  const dues = d.raw.prepare("SELECT next_check_at FROM remotes ORDER BY id").all().map((r) => Date.parse(r.next_check_at));
  assert.equal(dues.length, 8);
  assert.ok(dues.every((ms) => ms >= T0 && ms <= T0 + 24 * HOUR));
  assert.ok(new Set(dues).size > 1, "burst is not all due at once");
  assert.equal(dues[0], T0);
  assert.ok(dues[dues.length - 1] > T0);
});

test("candidate pool of 5,000 fills the batch when one host dominates the first 400 due rows", { skip }, async () => {
  const d = db();
  addServer(d, { name: "big/host", slug: "big--host", remotes: [] });
  const insert = d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('big/host', ?, 'streamable-http', 'big.example.com', ?)");
  d.raw.exec("BEGIN");
  for (let i = 0; i < 400; i++) insert.run(`https://big.example.com/mcp/${i}`, iso(T0 - 2 * MIN));
  d.raw.exec("COMMIT");
  for (let i = 0; i < MAX_PROBES_PER_RUN + 10; i++) {
    addServer(d, { name: `other.v${i}/m`, slug: `other-v${i}--m`, remotes: [`https://other-${i}.example.com/mcp`] });
  }
  assert.equal(CANDIDATE_POOL, 5000);
  let summary;
  const calls = await withFetch(oauth, async () => {
    summary = await runProbeCycle(d, { now: () => T0, rng });
  });
  assert.ok(summary.selected <= MAX_PROBES_PER_RUN);
  assert.equal(summary.selected, MAX_PROBES_PER_RUN);
  const probes = calls.filter((c) => c.init.method === "POST");
  const perHost = new Map();
  for (const c of probes) perHost.set(new URL(c.url).host, (perHost.get(new URL(c.url).host) ?? 0) + 1);
  assert.equal(perHost.get("big.example.com"), 2);
  assert.ok([...perHost.values()].every((n) => n <= 2));
  assert.ok(probes.length <= MAX_PROBES_PER_RUN);
});

test("worst-case subrequests per probe run stays at or under 400", { skip }, async () => {
  const d = db();
  for (let i = 0; i < MAX_PROBES_PER_RUN; i++) {
    addServer(d, { name: `worst.v${i}/m`, slug: `worst-v${i}--m`, remotes: [`https://worst-${i}.example.com/mcp`] });
  }
  const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const calls = await withFetch((url, init) => {
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (body.method === "server/discover") return new Response("", { status: 400 });
    if (body.method === "initialize") {
      return json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } } });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") {
      if (body.params?.cursor) return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "beta" }] } });
      return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "alpha" }], nextCursor: "p2" } });
    }
    return json({ jsonrpc: "2.0", id: 1, result: {} });
  }, async () => {
    await runProbeCycle(d, { now: () => T0, rng });
  });
  assert.ok(calls.length <= 800, `${calls.length} fetches`);
});

test("summary.json pages servers and keeps counts for every visible server", { skip }, async () => {
  const d = db();
  for (let i = 0; i < 3; i++) {
    addServer(d, {
      name: `io.github.page/s${i}`,
      slug: `io-github-page--s${i}`,
      title: `Page ${i}`,
      description: GOOD,
      remotes: [`https://page-${i}.example.com/mcp`],
    });
  }
  d.raw.prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_checked_at = ?, first_checked_at = ?").run(iso(T0 - 5 * MIN), iso(T0 - 48 * HOUR));
  const first = JSON.parse((await get(d, "/status/api/summary.json?page=1&pageSize=1")).body);
  const second = JSON.parse((await get(d, "/status/api/summary.json?page=2&limit=1")).body);
  const capped = JSON.parse((await get(d, "/status/api/summary.json?pageSize=5000")).body);
  assert.equal(first.servers.length, 1);
  assert.equal(first.total, 3);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 1);
  assert.equal(first.nextPage, 2);
  assert.equal(first.counts.up, 3);
  assert.equal(second.servers.length, 1);
  assert.equal(second.page, 2);
  assert.equal(second.nextPage, 3);
  assert.notEqual(second.servers[0].slug, first.servers[0].slug);
  assert.equal(capped.pageSize, SUMMARY_MAX_PAGE_SIZE);
  assert.ok(capped.servers.length <= SUMMARY_MAX_PAGE_SIZE);
  const def = JSON.parse((await get(d, "/status/api/summary.json")).body);
  assert.ok(def.servers.length <= SUMMARY_PAGE_SIZE);

  const store = new Map();
  const cache = {
    async match(req) {
      return store.get(req.url)?.clone();
    },
    async put(req, res) {
      store.set(req.url, res);
    },
  };
  await handleStatusRequest(new Request("https://mcp.nodewright.com/status/api/summary.json?page=1&pageSize=1"), { STATUS_DB: d }, null, { now: () => T0, cache });
  await handleStatusRequest(new Request("https://mcp.nodewright.com/status/api/summary.json?page=2&pageSize=1"), { STATUS_DB: d }, null, { now: () => T0, cache });
  assert.ok([...store.keys()].some((k) => k.includes("page=1")));
  assert.ok([...store.keys()].some((k) => k.includes("page=2")));
});

test("daily snapshot prune keeps the newest 3 per remote", { skip }, async () => {
  const d = db();
  addServer(d, { name: "snap/a", slug: "snap--a", remotes: ["https://snap-a.example.com/mcp"] });
  addServer(d, { name: "snap/b", slug: "snap--b", remotes: ["https://snap-b.example.com/mcp"] });
  const insert = d.raw.prepare(
    "INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json) VALUES (?, ?, ?, '2026-07-28', 1, ?, '[]')",
  );
  for (let i = 0; i < 5; i++) insert.run(1, "snap/a", iso(T0 + i * HOUR), `a${i}`);
  insert.run(2, "snap/b", iso(T0), "b0");
  insert.run(2, "snap/b", iso(T0 + HOUR), "b1");
  await runDaily(d, { now: () => T0 + 6 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) });
  const a = d.raw.prepare("SELECT list_hash FROM tool_snapshots WHERE remote_id = 1 ORDER BY checked_at DESC, id DESC").all().map((r) => r.list_hash);
  const b = d.raw.prepare("SELECT list_hash FROM tool_snapshots WHERE remote_id = 2 ORDER BY checked_at").all().map((r) => r.list_hash);
  assert.equal(TOOL_SNAPSHOTS_PER_REMOTE, 3);
  assert.deepEqual(a, ["a4", "a3", "a2"]);
  assert.deepEqual(b, ["b0", "b1"]);
});

test("overview and summary stay up with 60 opt-out hosts and hide those hosts", { skip }, async () => {
  const d = db();
  addServer(d, {
    name: "keep/visible",
    slug: "keep--visible",
    title: "Keep",
    description: GOOD,
    remotes: ["https://keep.example.com/mcp"],
  });
  addServer(d, {
    name: "hide/exact",
    slug: "hide--exact",
    title: "Hide Exact",
    description: GOOD,
    remotes: ["https://opt-00.example.com/mcp"],
  });
  addServer(d, {
    name: "hide/sub",
    slug: "hide--sub",
    title: "Hide Sub",
    description: GOOD,
    remotes: ["https://api.opt-01.example.com/mcp"],
  });
  d.raw.prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_checked_at = ?, first_checked_at = ?").run(iso(T0 - 5 * MIN), iso(T0 - 48 * HOUR));
  const insert = d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES (?, ?)");
  d.raw.exec("BEGIN");
  for (let i = 0; i < 60; i++) insert.run(`opt-${String(i).padStart(2, "0")}.example.com`, iso(T0));
  d.raw.exec("COMMIT");
  const overview = await get(d, "/status");
  const summary = await get(d, "/status/api/summary.json");
  assert.equal(overview.status, 200);
  assert.equal(summary.status, 200);
  const data = JSON.parse(summary.body);
  assert.equal(data.total, 1);
  assert.deepEqual(data.servers.map((s) => s.slug), ["keep--visible"]);
  assert.match(overview.body, /keep--visible|Keep/);
  assert.doesNotMatch(overview.body, /Hide Exact|Hide Sub|hide--exact|hide--sub/);
  assert.doesNotMatch(summary.body, /hide--exact|hide--sub/);
});

test("opt-outs match underscore and percent hosts literally on overview and summary", { skip }, async () => {
  const d = db();
  addServer(d, { name: "keep/plain", slug: "keep--plain", title: "Keep Plain", description: GOOD, remotes: ["https://notmy_host.example/mcp"] });
  addServer(d, { name: "hide/under", slug: "hide--under", title: "Hide Under", description: GOOD, remotes: ["https://api.my_host.example/mcp"] });
  d.raw
    .prepare("INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at) VALUES (?, ?, ?, ?, ?, 0, '', '1.0.0', 'https://github.com/x/y', ?, 1, 0, ?)")
    .run("hide/pct", "hide--pct", "Hide Pct", GOOD, "hide", iso(T0 - 48 * HOUR), iso(T0 - 72 * HOUR));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('hide/pct', 'https://pct.example/mcp', 'streamable-http', 'api.my%host.example', ?)")
    .run(iso(T0 - MIN));
  d.raw.prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_checked_at = ?, first_checked_at = ?").run(iso(T0 - 5 * MIN), iso(T0 - 48 * HOUR));
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES ('My_Host.Example', ?), ('my%host.example', ?)").run(iso(T0), iso(T0));
  const overview = await get(d, "/status");
  const summary = await get(d, "/status/api/summary.json");
  assert.equal(overview.status, 200);
  assert.equal(summary.status, 200);
  const data = JSON.parse(summary.body);
  assert.deepEqual(data.servers.map((s) => s.slug), ["keep--plain"]);
  assert.match(overview.body, /Keep Plain|keep--plain/);
  assert.doesNotMatch(overview.body, /Hide Under|Hide Pct|hide--under|hide--pct/);
  assert.doesNotMatch(summary.body, /hide--under|hide--pct/);
  assert.match(summary.body, /keep--plain/);
});

function advancingClock(startMs, finishMs) {
  let calls = 0;
  return () => {
    calls += 1;
    return calls === 1 ? startMs : finishMs;
  };
}

function toolSnap(name, hash) {
  return {
    specVersion: "2026-07-28",
    toolCount: 1,
    listHash: hash,
    tools: [{ name, hash, fields: { name: hash, description: hash, inputSchema: hash, outputSchema: hash, annotations: hash } }],
  };
}

test("an older overlapping probe run cannot overwrite a newer up state", { skip }, async () => {
  const d = db();
  addServer(d, { name: "race/x", slug: "race--x", remotes: ["https://race.example.com/mcp"] });
  const olderStart = Date.parse("2026-12-12T00:00:00Z");
  const olderFinish = Date.parse("2026-12-12T00:07:00Z");
  const newerStart = Date.parse("2026-12-12T00:06:00Z");
  const newerFinish = Date.parse("2026-12-12T00:06:10Z");
  let releaseOlder;
  const olderGate = new Promise((resolve) => {
    releaseOlder = resolve;
  });
  const older = runProbeCycle(d, {
    now: advancingClock(olderStart, olderFinish),
    rng,
    probe: async (targets) => {
      await olderGate;
      return {
        results: targets.map((remote) => ({
          url: remote.url,
          transport: "streamable-http",
          reachable: false,
          httpStatus: null,
          latencyMs: null,
          authHint: "timeout",
          redirectHost: null,
          toolSnapshot: toolSnap("stale", "aa".repeat(32)),
        })),
      };
    },
  });
  await runProbeCycle(d, {
    now: advancingClock(newerStart, newerFinish),
    rng,
    probe: async (targets) => ({
      results: targets.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 12,
        authHint: "open",
        redirectHost: null,
        toolSnapshot: toolSnap("fresh", "bb".repeat(32)),
      })),
    }),
  });
  releaseOlder();
  await older;
  const row = remotesOf(d, "race/x")[0];
  assert.equal(row.state, "up");
  assert.equal(row.last_checked_at, iso(newerStart));
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.list_hash, "bb".repeat(32));
  const snaps = d.raw.prepare("SELECT list_hash, checked_at FROM tool_snapshots ORDER BY id").all().map((r) => ({ ...r }));
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].list_hash, "bb".repeat(32));
  assert.equal(snaps[0].checked_at, iso(newerStart));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at = ?").get(iso(olderStart)).n, 0);
});

test("equal runStartedAt lets only the first writer apply", { skip }, async () => {
  const d = db();
  addServer(d, { name: "tie/x", slug: "tie--x", remotes: ["https://tie.example.com/mcp"] });
  const started = Date.parse("2026-12-12T00:00:00Z");
  await runProbeCycle(d, {
    now: () => started,
    rng,
    probe: async (targets) => ({
      results: targets.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 8,
        authHint: "open",
        redirectHost: null,
        toolSnapshot: toolSnap("first", "11".repeat(32)),
      })),
    }),
  });
  d.raw.prepare("UPDATE remotes SET next_check_at = ?").run(iso(started));
  const second = await runProbeCycle(d, {
    now: () => started,
    rng,
    probe: async (targets) => ({
      results: targets.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: false,
        httpStatus: null,
        latencyMs: null,
        authHint: "timeout",
        redirectHost: null,
        toolSnapshot: toolSnap("second", "22".repeat(32)),
      })),
    }),
  });
  const row = remotesOf(d, "tie/x")[0];
  assert.equal(second.updatesWritten, 0);
  assert.equal(row.state, "up");
  assert.equal(row.last_checked_at, iso(started));
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.list_hash, "11".repeat(32));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots").get().n, 1);
  assert.equal(d.raw.prepare("SELECT list_hash FROM tool_snapshots").get().list_hash, "11".repeat(32));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
});

test("guarded update writes remote state and tool hash together", { skip }, async () => {
  const d = db();
  addServer(d, { name: "atom/x", slug: "atom--x", remotes: ["https://atom.example.com/mcp"] });
  const { UPDATE_REMOTES_SQL, UPDATE_TOOL_STATE_SQL } = await import("../status/src/scheduler.mjs");
  assert.doesNotMatch(UPDATE_REMOTES_SQL, /list_hash/);
  assert.doesNotMatch(UPDATE_REMOTES_SQL, /tools_json/);
  assert.match(UPDATE_REMOTES_SQL, /last_checked_at IS NULL OR last_checked_at </);
  assert.match(UPDATE_REMOTES_SQL, /next_check_at = \?/);
  assert.match(UPDATE_TOOL_STATE_SQL, /list_hash = \?/);
  assert.match(UPDATE_TOOL_STATE_SQL, /tools_json = \?/);
  assert.match(UPDATE_TOOL_STATE_SQL, /last_checked_at = \?/);
  await runProbeCycle(d, {
    now: () => T0,
    rng,
    probe: async (targets) => ({
      results: targets.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 9,
        authHint: "open",
        redirectHost: null,
        toolSnapshot: toolSnap("alpha", "cc".repeat(32)),
      })),
    }),
  });
  const row = remotesOf(d, "atom/x")[0];
  assert.equal(row.state, "up");
  assert.equal(row.list_hash, "cc".repeat(32));
  assert.match(row.tools_json, /alpha/);
  assert.equal(row.last_checked_at, iso(T0));
});

test("daily opt-out cleanup matches underscore hosts literally", { skip }, async () => {
  const d = db();
  addServer(d, { name: "hide/under", slug: "hide--under", remotes: ["https://api.my_host.example/mcp"] });
  addServer(d, { name: "keep/plain", slug: "keep--plain", remotes: ["https://api.myhost.example/mcp"] });
  addServer(d, { name: "keep/x", slug: "keep--x", remotes: ["https://api.myXhost.example/mcp"] });
  const ids = Object.fromEntries(d.raw.prepare("SELECT server_name, id FROM remotes").all().map((r) => [r.server_name, r.id]));
  const insertSnap = d.raw.prepare(
    "INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json) VALUES (?, ?, ?, '2026-07-28', 1, 'cc', '[]')",
  );
  for (const name of ["hide/under", "keep/plain", "keep/x"]) {
    insertSnap.run(ids[name], name, iso(T0));
    d.raw.prepare("UPDATE remotes SET tools_json = ?, list_hash = 'cc' WHERE id = ?").run("[{\"name\":\"alpha\"}]", ids[name]);
  }
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES ('my_host.example', ?)").run(iso(T0));
  d.raw
    .prepare(
      "INSERT INTO state_transitions (remote_id, server_name, from_state, to_state, changed_at) VALUES (?, ?, 'unknown', 'up', ?)",
    )
    .run(ids["hide/under"], "hide/under", iso(T0));
  d.raw
    .prepare(
      "INSERT INTO state_transitions (remote_id, server_name, from_state, to_state, changed_at) VALUES (?, ?, 'unknown', 'up', ?)",
    )
    .run(ids["keep/plain"], "keep/plain", iso(T0));
  await runDaily(d, { now: () => T0 + 48 * HOUR, fetchPage: async () => ({ servers: [], metadata: {} }) });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'hide/under'").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'keep/plain'").get().n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots WHERE remote_id = ?").get(ids["hide/under"]).n, 0);
  assert.equal(d.raw.prepare("SELECT tools_json FROM remotes WHERE id = ?").get(ids["hide/under"]).tools_json, null);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots WHERE remote_id = ?").get(ids["keep/plain"]).n, 1);
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes WHERE id = ?").get(ids["keep/plain"]).list_hash, "cc");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots WHERE remote_id = ?").get(ids["keep/x"]).n, 1);
  assert.equal(d.raw.prepare("SELECT list_hash FROM remotes WHERE id = ?").get(ids["keep/x"]).list_hash, "cc");
});

test("a failed checks or runs write rolls back the remote status update", { skip }, async () => {
  const d = db();
  addServer(d, { name: "atom/fail", slug: "atom--fail", remotes: ["https://atom-fail.example.com/mcp"] });
  const before = remotesOf(d, "atom/fail")[0];
  const real = d.batch.bind(d);
  d.batch = async (statements) => {
    if (statements.some((statement) => statement.sql.includes("INSERT INTO checks") || statement.sql.includes("INSERT INTO runs"))) {
      throw new Error("status batch failed");
    }
    return real(statements);
  };
  await assert.rejects(
    () =>
      runProbeCycle(d, {
        now: () => T0,
        rng,
        probe: async (targets) => ({
          results: targets.map((remote) => ({
            url: remote.url,
            transport: "streamable-http",
            reachable: true,
            httpStatus: 200,
            latencyMs: 5,
            authHint: "open",
            redirectHost: null,
          })),
        }),
      }),
    /status batch failed/,
  );
  const after = remotesOf(d, "atom/fail")[0];
  assert.equal(after.state, before.state);
  assert.equal(after.last_checked_at, before.last_checked_at);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM runs").get().n, 0);
});

test("an overlapping run does not probe a remote another run already claimed", { skip }, async () => {
  const d = db();
  addServer(d, { name: "lease/x", slug: "lease--x", remotes: ["https://lease.example.com/mcp"] });
  d.raw.prepare("UPDATE remotes SET list_hash = ?, tools_json = ? WHERE id = 1").run("aa".repeat(32), "[{\"name\":\"alpha\"}]");
  const firstStart = Date.parse("2026-12-12T00:00:00Z");
  const secondStart = Date.parse("2026-12-12T00:01:00Z");
  let releaseFirst;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let secondProbes = 0;
  const first = runProbeCycle(d, {
    now: () => firstStart,
    rng,
    probe: async (targets) => {
      await gate;
      return {
        results: targets.map((remote) => ({
          url: remote.url,
          transport: "streamable-http",
          reachable: true,
          httpStatus: 200,
          latencyMs: 7,
          authHint: "open",
          redirectHost: null,
          toolSnapshot: toolSnap("beta", "bb".repeat(32)),
        })),
      };
    },
  });
  const second = await runProbeCycle(d, {
    now: () => secondStart,
    rng,
    probe: async (targets) => {
      secondProbes += targets.length;
      return { results: [] };
    },
  });
  assert.equal(second.selected, 0);
  assert.equal(secondProbes, 0);
  releaseFirst();
  await first;
  const row = remotesOf(d, "lease/x")[0];
  assert.equal(row.list_hash, "bb".repeat(32));
  assert.equal(row.state, "up");
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
});

test("two runs at the same timestamp claim a due remote only once", { skip }, async () => {
  const d = db();
  addServer(d, { name: "same/x", slug: "same--x", remotes: ["https://same-claim.example.com/mcp"] });
  const started = Date.parse("2026-12-12T00:00:00Z");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let probes = 0;
  const probe = async (targets) => {
    probes += targets.length;
    await gate;
    return {
      results: targets.map((remote) => ({
        url: remote.url,
        transport: "streamable-http",
        reachable: true,
        httpStatus: 200,
        latencyMs: 6,
        authHint: "open",
        redirectHost: null,
      })),
    };
  };
  const first = runProbeCycle(d, { now: () => started, rng, probe });
  const second = runProbeCycle(d, { now: () => started, rng, probe });
  // Let both runs reach the probe gate, then finish.
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const summaries = await Promise.all([first, second]);
  assert.equal(probes, 1);
  assert.equal(summaries.filter((s) => s.selected === 1).length, 1);
  assert.equal(summaries.filter((s) => s.selected === 0).length, 1);
  const row = remotesOf(d, "same/x")[0];
  assert.equal(row.consecutive_successes, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
});

test("an expired lease fences out the earlier run even if it finishes first", { skip }, async () => {
  const d = db();
  addServer(d, { name: "fence/x", slug: "fence--x", remotes: ["https://fence.example.com/mcp"] });
  d.raw
    .prepare("UPDATE remotes SET state = 'down', consecutive_failures = 3, consecutive_successes = 0, list_hash = ?, tools_json = ? WHERE id = 1")
    .run("aa".repeat(32), "[{\"name\":\"alpha\"}]");
  const aStart = Date.parse("2026-12-12T00:00:00Z");
  const bStart = Date.parse("2026-12-12T00:06:00Z");
  let releaseA;
  let releaseB;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const gateB = new Promise((resolve) => {
    releaseB = resolve;
  });
  const runA = runProbeCycle(d, {
    now: () => aStart,
    rng,
    probe: async (targets) => {
      await gateA;
      return {
        results: targets.map((remote) => ({
          url: remote.url,
          transport: "streamable-http",
          reachable: true,
          httpStatus: 200,
          latencyMs: 5,
          authHint: "open",
          redirectHost: null,
          toolSnapshot: toolSnap("beta", "bb".repeat(32)),
        })),
      };
    },
  });
  const runB = runProbeCycle(d, {
    now: () => bStart,
    rng,
    probe: async (targets) => {
      await gateB;
      return {
        results: targets.map((remote) => ({
          url: remote.url,
          transport: "streamable-http",
          reachable: true,
          httpStatus: 200,
          latencyMs: 6,
          authHint: "open",
          redirectHost: null,
          toolSnapshot: toolSnap("alpha", "aa".repeat(32)),
        })),
      };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseA();
  const summaryA = await runA;
  releaseB();
  const summaryB = await runB;
  assert.equal(summaryA.updatesWritten, 0);
  assert.equal(summaryB.updatesWritten, 1);
  const row = remotesOf(d, "fence/x")[0];
  assert.equal(row.list_hash, "aa".repeat(32));
  assert.equal(row.state, "down");
  assert.equal(row.consecutive_successes, 1);
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.last_checked_at, iso(bStart));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.equal(d.raw.prepare("SELECT checked_at FROM checks").get().checked_at, iso(bStart));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at = ?").get(iso(aStart)).n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_snapshots WHERE list_hash = ?").get("bb".repeat(32)).n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM tool_changes").get().n, 0);
});

async function readArchiveBody(body) {
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    throw new TypeError("Provided readable stream must have a known length");
  }
  if (body && typeof body.getReader === "function") {
    throw new TypeError("Provided readable stream must have a known length");
  }
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(body);
}

function mockArchiveBucket({ fail = false, putNull = false, seed = null } = {}) {
  const store = new Map();
  const puts = [];
  if (seed) store.set(seed.key, seed);
  return {
    store,
    puts,
    async head(key) {
      const row = store.get(key);
      if (!row) return null;
      return { key, size: row.size ?? row.bytes?.byteLength ?? 0, customMetadata: row.customMetadata ?? {} };
    },
    async put(key, body, opts = {}) {
      puts.push(key);
      if (fail) throw new Error("r2 put failed");
      if (putNull) return null;
      const bytes = await readArchiveBody(body);
      store.set(key, { bytes, size: bytes.byteLength, customMetadata: opts.customMetadata ?? {} });
      return { key, size: bytes.byteLength };
    },
  };
}

test("0003 daily rollup stores failure counters and p95 latency", { skip }, async () => {
  const d = db();
  addServer(d, { name: "tel/x", slug: "tel--x", remotes: ["https://tel.example.com/mcp"] });
  const day = Date.parse("2026-12-11T00:00:00Z");
  const ins = d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, ?, ?, ?, ?)");
  [100, 200, 300, 400, 900].forEach((lat, i) => ins.run(iso(day + i * HOUR), "open", 200, lat, 1));
  ins.run(iso(day + 6 * HOUR), "timeout", null, 4000, 0);
  ins.run(iso(day + 7 * HOUR), "http_error", 503, 80, 0);
  ins.run(iso(day + 8 * HOUR), "oauth_broken", 401, 40, 0);
  ins.run(iso(day + 9 * HOUR), "unreachable", null, null, 0);
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }) });
  const row = d.raw.prepare("SELECT checks, ok, p50_latency_ms, p95_latency_ms, auth_fail, timeout, http_5xx, other_fail FROM daily WHERE day = '2026-12-11'").get();
  assert.equal(row.checks, 9);
  assert.equal(row.ok, 5);
  assert.equal(row.timeout, 1);
  assert.equal(row.http_5xx, 1);
  assert.equal(row.auth_fail, 1);
  assert.equal(row.other_fail, 1);
  assert.equal(row.p50_latency_ms, 300);
  assert.equal(row.p95_latency_ms, 900);
});

test("state_transitions record changes, stay idempotent, persist, and purge on literal opt-out", { skip }, async () => {
  const d = db();
  addServer(d, { name: "tr/live", slug: "tr--live", remotes: ["https://live-tr.example.com/mcp"] });
  addServer(d, { name: "tr/under", slug: "tr--under", remotes: ["https://api.my_host.example/mcp"] });
  addServer(d, { name: "tr/plain", slug: "tr--plain", remotes: ["https://api.myhost.example/mcp"] });
  addServer(d, { name: "tr/pct", slug: "tr--pct", remotes: ["https://pct.example/mcp"] });
  d.raw.prepare("UPDATE remotes SET host = 'api.my%host.example' WHERE server_name = 'tr/pct'").run();
  await withFetch(oauth, async () => {
    await runProbeCycle(d, { now: () => T0, rng });
  });
  const live = remotesOf(d, "tr/live")[0];
  assert.equal(live.state, "up");
  const first = d.raw.prepare("SELECT * FROM state_transitions WHERE server_name = 'tr/live'").all().map((r) => ({ ...r }));
  assert.equal(first.length, 1);
  assert.equal(first[0].from_state, "unknown");
  assert.equal(first[0].to_state, "up");
  assert.equal(first[0].changed_at, iso(T0));
  await withFetch(oauth, async () => {
    await runProbeCycle(d, { now: () => T0 + 10 * 60_000, rng });
  });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/live'").get().n, 1);
  d.raw.prepare("UPDATE remotes SET next_check_at = ? WHERE server_name = 'tr/live'").run(iso(T0));
  await withFetch(oauth, async () => {
    await runProbeCycle(d, { now: () => T0, rng });
  });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/live'").get().n, 1);
  const oldAt = iso(T0 - 120 * 24 * HOUR);
  d.raw
    .prepare("INSERT INTO state_transitions (remote_id, server_name, from_state, to_state, changed_at) VALUES (?, 'tr/live', 'up', 'degraded', ?)")
    .run(live.id, oldAt);
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES ('my_host.example', ?), ('my%host.example', ?)").run(iso(T0), iso(T0));
  await d.batch(maintenanceStatements(d, T0 + 3 * HOUR));
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/live' AND changed_at = ?").get(oldAt).n, 1);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/under'").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/pct'").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions WHERE server_name = 'tr/plain'").get().n, 1);
});

test("R2 archive writes gzipped NDJSON, prunes only after success, and keeps checks if put fails", { skip }, async () => {
  const d = db();
  addServer(d, { name: "ar/x", slug: "ar--x", remotes: ["https://ar.example.com/mcp"] });
  const oldDay = "2026-11-10";
  const recentDay = "2026-12-11";
  const insert = d.raw.prepare(
    "INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run(`${oldDay}T01:00:00.000Z`, "open", 200, 40, 1, "2026-07-28", 2, "aa");
  insert.run(`${oldDay}T02:00:00.000Z`, "timeout", null, 4000, 0, null, null, null);
  insert.run(`${recentDay}T03:00:00.000Z`, "oauth", 401, 50, 1, null, null, null);
  const expectedOld = d.raw
    .prepare("SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash FROM checks WHERE checked_at >= ? AND checked_at < ? ORDER BY checked_at, remote_id")
    .all(`${oldDay}T00:00:00.000Z`, "2026-11-11T00:00:00.000Z")
    .map((r) => ({ ...r }));

  const failing = mockArchiveBucket({ fail: true });
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: failing });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(`${oldDay}T23:59:59.000Z`).n, 2);
  assert.equal(failing.store.size, 0);

  const nullPut = mockArchiveBucket({ putNull: true });
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: nullPut });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(`${oldDay}T23:59:59.000Z`).n, 2);

  const emptyHead = mockArchiveBucket({
    putNull: true,
    seed: { key: `checks/2026/11/${oldDay}.ndjson.gz`, bytes: new Uint8Array(), size: 0, customMetadata: { row_count: "2", day: oldDay } },
  });
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: emptyHead });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(`${oldDay}T23:59:59.000Z`).n, 2);

  const mismatchHead = mockArchiveBucket({
    putNull: true,
    seed: { key: `checks/2026/11/${oldDay}.ndjson.gz`, bytes: new Uint8Array([1, 2, 3]), size: 3, customMetadata: { row_count: "99", day: oldDay } },
  });
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: mismatchHead });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at < ?").get(`${oldDay}T23:59:59.000Z`).n, 2);

  const bucket = mockArchiveBucket();
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: bucket });
  const key = `checks/2026/11/${oldDay}.ndjson.gz`;
  assert.ok(bucket.store.has(key), key);
  const text = gunzipSync(bucket.store.get(key).bytes).toString("utf8");
  const lines = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines, expectedOld);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at >= ? AND checked_at < ?").get(`${oldDay}T00:00:00.000Z`, "2026-11-11T00:00:00.000Z").n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at >= ?").get(`${recentDay}T00:00:00.000Z`).n, 1);

  const recentKey = `checks/2026/12/${recentDay}.ndjson.gz`;
  const skip = mockArchiveBucket({
    seed: {
      key: recentKey,
      bytes: bucket.store.get(recentKey).bytes,
      size: bucket.store.get(recentKey).size,
      customMetadata: { row_count: "1", day: recentDay },
    },
  });
  await runDaily(d, { now: () => T0 + 3 * HOUR, fetchPage: async () => ({ servers: [] }), archiveBucket: skip });
  assert.equal(skip.puts.includes(recentKey), false);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at >= ?").get(`${recentDay}T00:00:00.000Z`).n, 1);
});

test("R2 prune keeps a whole UTC day together across consecutive 03:17 runs", { skip }, async () => {
  const d = db();
  addServer(d, { name: "bd/x", slug: "bd--x", remotes: ["https://bd.example.com/mcp"] });
  const insert = d.raw.prepare(
    "INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'open', 200, 40, 1)",
  );
  insert.run("2026-11-12T01:00:00.000Z");
  insert.run("2026-11-12T05:00:00.000Z");
  const bucket = mockArchiveBucket();
  const key = "checks/2026/11/2026-11-12.ndjson.gz";
  await runDaily(d, { now: () => Date.parse("2026-12-12T03:17:00.000Z"), fetchPage: async () => ({ servers: [] }), archiveBucket: bucket });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at >= ? AND checked_at < ?").get("2026-11-12T00:00:00.000Z", "2026-11-13T00:00:00.000Z").n, 2);
  assert.equal(bucket.store.get(key).customMetadata.row_count, "2");
  const firstBytes = bucket.store.get(key).bytes;
  await runDaily(d, { now: () => Date.parse("2026-12-13T03:17:00.000Z"), fetchPage: async () => ({ servers: [] }), archiveBucket: bucket });
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks WHERE checked_at >= ? AND checked_at < ?").get("2026-11-12T00:00:00.000Z", "2026-11-13T00:00:00.000Z").n, 0);
  assert.equal(bucket.store.get(key).customMetadata.row_count, "2");
  const lines = gunzipSync(bucket.store.get(key).bytes).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].checked_at, "2026-11-12T01:00:00.000Z");
  assert.equal(lines[1].checked_at, "2026-11-12T05:00:00.000Z");
  assert.deepEqual(bucket.store.get(key).bytes, firstBytes);
});

test("already archived days do not starve later uploads past the 7-day cap", { skip }, async () => {
  const d = db();
  addServer(d, { name: "cap/x", slug: "cap--x", remotes: ["https://cap-day.example.com/mcp"] });
  const insert = d.raw.prepare(
    "INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'open', 200, 40, 1)",
  );
  const days = [];
  for (let i = 2; i <= 11; i++) {
    const day = `2026-12-${String(i).padStart(2, "0")}`;
    days.push(day);
    insert.run(`${day}T04:00:00.000Z`);
  }
  const bucket = mockArchiveBucket();
  const runAt = Date.parse("2026-12-12T03:17:00.000Z");
  await runDaily(d, { now: () => runAt, fetchPage: async () => ({ servers: [] }), archiveBucket: bucket });
  assert.deepEqual(bucket.puts, days.slice(0, 7).map((day) => `checks/2026/12/${day}.ndjson.gz`));
  for (const day of days.slice(0, 7)) assert.ok(bucket.store.has(`checks/2026/12/${day}.ndjson.gz`), day);
  for (const day of days.slice(7)) assert.equal(bucket.store.has(`checks/2026/12/${day}.ndjson.gz`), false, day);
  bucket.puts.length = 0;
  await runDaily(d, { now: () => runAt, fetchPage: async () => ({ servers: [] }), archiveBucket: bucket });
  assert.deepEqual(bucket.puts, days.slice(7).map((day) => `checks/2026/12/${day}.ndjson.gz`));
  for (const day of days) assert.ok(bucket.store.has(`checks/2026/12/${day}.ndjson.gz`), day);
});

test("failed R2 uploads still count toward the 7-day cap", { skip }, async () => {
  const d = db();
  addServer(d, { name: "out/x", slug: "out--x", remotes: ["https://outage.example.com/mcp"] });
  const insert = d.raw.prepare(
    "INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (1, ?, 'open', 200, 40, 1)",
  );
  for (let i = 2; i <= 11; i++) insert.run(`2026-12-${String(i).padStart(2, "0")}T04:00:00.000Z`);
  const bucket = mockArchiveBucket({ fail: true });
  const out = await runDaily(d, {
    now: () => Date.parse("2026-12-12T03:17:00.000Z"),
    fetchPage: async () => ({ servers: [] }),
    archiveBucket: bucket,
  });
  assert.equal(bucket.puts.length, 7);
  assert.equal(out.archive.failed, 7);
  assert.equal(out.archive.archived, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 10);
  assert.equal(bucket.store.size, 0);
});

test("a failed status batch does not advance remotes.state without a state_transitions row", { skip }, async () => {
  const d = db();
  addServer(d, { name: "atom/tr", slug: "atom--tr", remotes: ["https://atom-tr.example.com/mcp"] });
  const before = remotesOf(d, "atom/tr")[0];
  assert.equal(before.state, "unknown");
  const real = d.batch.bind(d);
  d.batch = async (statements) => {
    if (statements.some((statement) => statement.sql.includes("INSERT OR IGNORE INTO state_transitions"))) {
      throw new Error("transition batch failed");
    }
    return real(statements);
  };
  await assert.rejects(
    () =>
      runProbeCycle(d, {
        now: () => T0,
        rng,
        probe: async (targets) => ({
          results: targets.map((remote) => ({
            url: remote.url,
            transport: "streamable-http",
            reachable: true,
            httpStatus: 200,
            latencyMs: 5,
            authHint: "open",
            redirectHost: null,
          })),
        }),
      }),
    /transition batch failed/,
  );
  const after = remotesOf(d, "atom/tr")[0];
  assert.equal(after.state, "unknown");
  assert.equal(after.last_checked_at, before.last_checked_at);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM state_transitions").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 0);
});
