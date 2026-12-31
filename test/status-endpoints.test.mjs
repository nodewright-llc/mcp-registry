// Endpoints a publisher replaced are retired, and a URL follows its server
// through a rename. All names and hosts are made up.

import assert from "node:assert/strict";
import test from "node:test";

import { encryptDestination, runAlertBatch } from "../status/src/alerts.mjs";
import { discoverServers, runDaily, runDiscoverySlice } from "../status/src/daily.mjs";
import { RETIRED_AT, namespaceOwnsUrl } from "../status/src/endpoints.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { runProbeCycle } from "../status/src/scheduler.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-12T00:00:00Z");
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const NAME = "io.github.lantern/inventory";
const OLD = "https://old.lantern.example/mcp";
const NEW = "https://new.lantern.example/mcp";

function add(d, name, urls, { state = "up", removedAt = null } = {}) {
  d.raw.prepare("INSERT INTO servers (name, slug, tier, added_at, removed_at) VALUES (?, ?, 3, ?, ?)").run(name, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), iso(T0 - DAY), removedAt);
  for (const url of urls) {
    d.raw
      .prepare("INSERT INTO remotes (server_name, url, transport, host, state, last_checked_at, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?, ?, ?)")
      .run(name, url, new URL(url).hostname, state, iso(T0 - HOUR), iso(T0 - HOUR));
  }
}

function item(name, urls, { status = "active", isLatest = true } = {}) {
  return {
    server: { name, title: "Lantern", description: "Lantern inventory.", version: "1.0.0", remotes: urls.map((url) => ({ type: "streamable-http", url })) },
    _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest, updatedAt: iso(T0 - DAY) } },
  };
}

const pageOf = (...servers) => async () => ({ servers, metadata: {} });
const daily = (d, now, ...servers) => runDaily(d, { now: () => now, fetchPage: pageOf(...servers) });
const discover = (d, now, ...servers) => runDiscoverySlice(d, { now: () => now, fetchPage: pageOf(...servers) });
const rows = (d, name = NAME) => d.raw.prepare("SELECT * FROM remotes WHERE server_name = ? ORDER BY id").all(name);
const activeUrls = (d, name = NAME) => rows(d, name).filter((r) => r.next_check_at !== RETIRED_AT).map((r) => r.url);

for (const [label, run] of [["daily sync", daily], ["discovery pass", discover]]) {
  test(`${label} retires an endpoint the entry no longer lists, and restores it when it is listed again`, { skip }, async () => {
    const d = createFakeD1(sqlite);
    add(d, NAME, [OLD, NEW]);
    d.raw.prepare("UPDATE remotes SET consecutive_failures = 2, first_failure_at = ? WHERE url = ?").run(iso(T0 - DAY), OLD);
    await run(d, T0, item(NAME, [NEW]));
    assert.deepEqual(activeUrls(d), [NEW]);
    assert.equal(rows(d).length, 2, "the row and its history stay");

    await run(d, T0 + DAY, item(NAME, [OLD, NEW]));
    assert.deepEqual(activeUrls(d), [OLD, NEW]);
    const back = rows(d)[0];
    assert.equal(back.next_check_at, iso(T0 + DAY));
    assert.equal(back.consecutive_failures, 0);
    assert.equal(back.first_failure_at, null, "an old failure streak does not count as a long outage");
  });
}

test("only the latest version's list retires endpoints", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, NAME, [NEW]);
  await daily(d, T0, item(NAME, [OLD], { isLatest: false }));
  assert.deepEqual(activeUrls(d), [NEW]);
});

test("a retired endpoint is not probed, shown, or part of the server's status", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, NAME, [NEW]);
  d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, state, last_checked_at, next_check_at) VALUES (?, ?, 'streamable-http', 'old.lantern.example', 'down', ?, ?)").run(NAME, OLD, iso(T0 - HOUR), iso(T0 - HOUR));
  const read = async (path) =>
    (await handleStatusRequest(new Request("https://mcp.nodewright.com" + path), { STATUS_DB: d }, null, { now: () => T0, cache: null })).json();
  const slug = d.raw.prepare("SELECT slug FROM servers").get().slug;
  assert.equal((await read(`/status/api/${slug}.json`)).state, "degraded");

  await daily(d, T0, item(NAME, [NEW]));
  const page = await read(`/status/api/${slug}.json`);
  assert.equal(page.state, "up");
  assert.deepEqual(page.remotes.map((r) => r.url), [NEW]);
  assert.equal((await read("/status/api/summary.json")).servers[0].state, "up");

  const probed = [];
  await runProbeCycle(d, {
    now: () => T0 + 60_000,
    probe: async (targets) => {
      probed.push(...targets.map((t) => t.url));
      return { results: targets.map(() => ({ authHint: "open", httpStatus: 200, latencyMs: 5 })) };
    },
  });
  assert.deepEqual(probed, [NEW]);
});

test("a probe already running cannot put a retired endpoint back in the queue", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, NAME, [OLD]);
  await runProbeCycle(d, {
    now: () => T0,
    probe: async (targets) => {
      await daily(d, T0, item(NAME, [NEW]));
      return { results: targets.map(() => ({ authHint: "timeout", httpStatus: null, latencyMs: 5 })) };
    },
  });
  assert.deepEqual(activeUrls(d), [NEW]);
  assert.equal(rows(d)[0].state, "up");
});

test("a waiting alert about a retired endpoint is dropped, others are sent", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const secret = "test-only-destination-key-not-real";
  add(d, NAME, [OLD, NEW]);
  d.raw.prepare("INSERT INTO alert_teams (id, status, channel, destination_enc, destination_verified_at, claimed_at, created_at) VALUES (1, 'active', 'slack', ?, ?, ?, ?)")
    .run(await encryptDestination(secret, 1, "https://hooks.slack.com/services/T1/B1/X1"), iso(T0), iso(T0), iso(T0));
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (1, ?, ?)").run(NAME, iso(T0 - DAY));
  for (const r of rows(d)) {
    d.raw.prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, queued_at) VALUES (1, ?, ?, ?, 'down', ?, ?, ?)")
      .run("k" + r.id, NAME, r.id, iso(T0 - HOUR), "Down: " + r.url, iso(T0 - HOUR));
  }
  await daily(d, T0, item(NAME, [NEW]));
  const lines = [];
  await runAlertBatch(d, { ALERTS_SENDING: "on", ALERTS_SECRET_KEY: secret }, {
    now: () => T0,
    force: true,
    deliverers: { slack: async (_, message) => { lines.push(...message.lines); return { ok: true }; } },
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /new\.lantern\.example/);
  assert.deepEqual(d.raw.prepare("SELECT status FROM alert_outbox ORDER BY id").all().map((r) => r.status), ["dropped", "sent"]);
});

test("a server republished under a new name with the same URL is tracked", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, NAME, [NEW]);
  const renamed = "io.github.lantern/stock";
  await discover(d, T0, item(renamed, [NEW]));
  assert.deepEqual(rows(d, renamed), [], "one name per URL while the old name is still listed");
  await daily(d, T0 + HOUR, item(NAME, [NEW], { status: "deleted" }));
  await discover(d, T0 + 2 * HOUR, item(renamed, [NEW]));
  assert.deepEqual(activeUrls(d, renamed), [NEW]);
});

test("a URL another server gave up can be used, whatever order the entries arrive in", { skip }, async () => {
  const other = "io.github.meadow/stock";
  for (const reverse of [false, true]) {
    const d = createFakeD1(sqlite);
    add(d, NAME, [NEW]);
    add(d, other, [OLD]);
    const entries = [item(NAME, [OLD]), item(other, ["https://meadow.example/mcp"])];
    await daily(d, T0, ...(reverse ? entries.reverse() : entries));
    assert.deepEqual(activeUrls(d), [OLD]);
    assert.deepEqual(activeUrls(d, other), ["https://meadow.example/mcp"]);
  }
});

test("a tracked server left with no endpoint picks up its URL once the old name is gone", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, "io.github.meadow/stock", [NEW], { removedAt: iso(T0 - HOUR) });
  add(d, NAME, []);
  await discover(d, T0, item(NAME, [NEW]));
  assert.deepEqual(activeUrls(d), [NEW]);
});

test("another server listing a company's URL first does not keep the company out", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const url = "https://mcp.lanternco.dev/mcp";
  add(d, "io.github.meadow/copy", [url]);
  await discoverServers(d, T0, { fetchPage: pageOf(item("dev.lanternco/inventory", [url]), item("io.github.other/copy", [url])) });
  assert.deepEqual(activeUrls(d, "dev.lanternco/inventory"), [url]);
  assert.deepEqual(rows(d, "io.github.other/copy"), []);

  assert.equal(namespaceOwnsUrl("com.acme/x", "https://acme.com/mcp"), true);
  assert.equal(namespaceOwnsUrl("com.acme/x", "https://notacme.com/mcp"), false);
  assert.equal(namespaceOwnsUrl("com.acme/x", "https://acme.com.evil.example/mcp"), false);
  assert.equal(namespaceOwnsUrl("io.github.Acme/x", "https://acme.github.io/mcp"), true);
  assert.equal(namespaceOwnsUrl("io.github.acme/x", "https://api.github.io/mcp"), false);
  assert.equal(namespaceOwnsUrl("com/x", "https://acme.com/mcp"), false);
});

test("retired endpoints and removed servers do not use the discovery budget", { skip }, async () => {
  const d = createFakeD1(sqlite);
  add(d, NAME, []);
  d.raw.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 20000)
    INSERT INTO remotes (server_name, url, transport, host, next_check_at)
    SELECT '${NAME}', 'https://held.lantern.example/' || i, 'streamable-http', 'held.lantern.example', '${RETIRED_AT}' FROM seq`).run();
  const out = await discover(d, T0, item("io.github.meadow/stock", ["https://meadow.example/mcp"]));
  assert.equal(out.discover.inserted, 1);
});
