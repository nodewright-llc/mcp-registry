// Registry coverage fix: the raised probe batch stays inside Worker limits,
// and /status shows a live "checked in the last X hours" coverage readout.

import assert from "node:assert/strict";
import test from "node:test";

import * as config from "../status/src/config.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { LEASE_MS, selectBatch } from "../status/src/scheduler.mjs";
import * as pages from "../status/src/pages.mjs";

const {
  COVERAGE_WINDOW_HOURS,
  HOURLY_PROBE_BUDGET,
  MAX_FETCHES_PER_RUN,
  MAX_OAUTH_FETCHES_PER_REMOTE,
  MAX_PROBES_PER_RUN,
  PROBE_CONCURRENCY,
  PROBE_TIMEOUT_MS,
} = config;
const { checkCoverage, coverageSentence, renderOverview } = pages;
import { MAX_HTTP_PER_REMOTE } from "../status/src/tool-watch.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const NOW = Date.parse("2026-12-28T17:00:00Z");
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// --- checks per run -----------------------------------------------------------

test("probe batch is raised to 100 and stays inside subrequest and lease bounds", () => {
  assert.equal(MAX_PROBES_PER_RUN, 100);
  assert.ok(MAX_PROBES_PER_RUN > 80, "raised above the old 80 per run");
  // Worst case per remote: counted MCP calls + one session DELETE + OAuth GETs.
  const worstFetchesPerRemote = MAX_HTTP_PER_REMOTE + 1 + MAX_OAUTH_FETCHES_PER_REMOTE;
  assert.equal(worstFetchesPerRemote, 8);
  assert.ok(MAX_PROBES_PER_RUN * worstFetchesPerRemote <= MAX_FETCHES_PER_RUN);
  assert.ok(MAX_FETCHES_PER_RUN <= 800);
  assert.ok(MAX_FETCHES_PER_RUN < 10000 / 10, "under 10% of the Workers Paid 10,000 subrequest cap");
  // Wall clock: waves of PROBE_CONCURRENCY, each fetch at most PROBE_TIMEOUT_MS.
  const waves = Math.ceil(MAX_PROBES_PER_RUN / PROBE_CONCURRENCY);
  const worstRunMs = waves * worstFetchesPerRemote * PROBE_TIMEOUT_MS;
  assert.ok(worstRunMs < LEASE_MS, `${worstRunMs} ms worst case vs ${LEASE_MS} ms lease`);
  assert.equal(HOURLY_PROBE_BUDGET, 5500);

  const rows = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1,
    url: `https://h${i}.example.com/mcp`,
    host: `h${i}.example.com`,
    transport: "streamable-http",
  }));
  const { batch, deferred } = selectBatch(rows);
  assert.equal(batch.length, 100);
  assert.equal(deferred.length, 150);
});

// --- coverage calculation -----------------------------------------------------

const srv = (lastChecked, extra = {}) => ({ state: "up", opted_out: 0, lastChecked, ...extra });

test("coverage helpers exist", () => {
  assert.equal(typeof checkCoverage, "function");
  assert.equal(typeof coverageSentence, "function");
  assert.equal(COVERAGE_WINDOW_HOURS, 24);
});

test("coverage counts servers checked inside the window only", () => {
  assert.equal(COVERAGE_WINDOW_HOURS, 24);
  const servers = [
    srv(iso(NOW - 1 * HOUR)), // fresh
    srv(iso(NOW - 24 * HOUR)), // exactly at the window edge: counts
    srv(iso(NOW - 24 * HOUR - 1000)), // just stale
    srv(iso(NOW - 72 * HOUR)), // stale
    srv(null), // never checked
    srv("not a date"), // unparseable
    srv(iso(NOW - 2 * HOUR), { opted_out: 1 }), // opted out: left out of both numbers
  ];
  assert.deepEqual(checkCoverage(servers, NOW), { checked: 2, total: 6, windowHours: 24 });
});

test("coverage handles zero checked and an empty catalog", () => {
  assert.deepEqual(checkCoverage([], NOW), { checked: 0, total: 0, windowHours: 24 });
  const none = [srv(null), srv(iso(NOW - 30 * HOUR))];
  assert.deepEqual(checkCoverage(none, NOW), { checked: 0, total: 2, windowHours: 24 });
  assert.equal(coverageSentence(checkCoverage(none, NOW)), "0 of 2 checked in the last 24 hours.");
  assert.equal(coverageSentence({ checked: 1, total: 1, windowHours: 1 }), "1 of 1 checked in the last 1 hour.");
});

test("/status overview subtitle shows the coverage readout without dashes", () => {
  const servers = [srv(iso(NOW - HOUR)), srv(iso(NOW - 2 * HOUR)), srv(null), srv(iso(NOW - 48 * HOUR))];
  const { html } = renderOverview({ servers, nowMs: NOW, lastRun: { finished_at: iso(NOW - 60000) } });
  assert.match(html, /Our checker last ran [^<]*\. 2 of 4 checked in the last 24 hours\. <a href="\/status\/about">/);
  const sentence = html.match(/\d+ of \d+ checked in the last \d+ hours\./)[0];
  assert.doesNotMatch(sentence, /[\u2013\u2014]/);

  const zero = renderOverview({ servers: [srv(null), srv(null)], nowMs: NOW }).html;
  assert.match(zero, /0 of 2 checked in the last 24 hours\./);
});

// --- live route through D1 ----------------------------------------------------

function addServer(d, { name, slug, checkedAt, optedOut = 0 }) {
  d.raw
    .prepare("INSERT INTO servers (name, slug, title, description, tier, opted_out, added_at) VALUES (?, ?, ?, ?, 2, ?, ?)")
    .run(name, slug, name, "A test server used by the coverage test.", optedOut, iso(NOW));
  d.raw
    .prepare(
      "INSERT INTO remotes (server_name, url, transport, host, state, last_checked_at, first_checked_at, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?, ?, ?, ?)",
    )
    .run(name, `https://${slug}.example.com/mcp`, `${slug}.example.com`, checkedAt ? "up" : "unknown", checkedAt, checkedAt, iso(NOW));
}

test("/status route computes coverage from live D1 last_checked_at", { skip }, async () => {
  const d = createFakeD1(sqlite);
  addServer(d, { name: "cov/fresh", slug: "cov-fresh", checkedAt: iso(NOW - 2 * HOUR) });
  addServer(d, { name: "cov/day", slug: "cov-day", checkedAt: iso(NOW - 20 * HOUR) });
  addServer(d, { name: "cov/stale", slug: "cov-stale", checkedAt: iso(NOW - 50 * HOUR) });
  addServer(d, { name: "cov/never", slug: "cov-never", checkedAt: null });
  addServer(d, { name: "cov/optout", slug: "cov-optout", checkedAt: iso(NOW - HOUR), optedOut: 1 });
  const res = await handleStatusRequest(new Request("https://mcp.nodewright.com/status"), { STATUS_DB: d }, {}, { now: () => NOW });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /2 of 4 checked in the last 24 hours\./);

  // A later check moves the stale server into the window: the readout follows D1.
  d.raw.prepare("UPDATE remotes SET last_checked_at = ? WHERE server_name = 'cov/stale'").run(iso(NOW - 3 * HOUR));
  const again = await (await handleStatusRequest(new Request("https://mcp.nodewright.com/status"), { STATUS_DB: d }, {}, { now: () => NOW })).text();
  assert.match(again, /3 of 4 checked in the last 24 hours\./);
});
