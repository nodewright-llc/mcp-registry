// Weekly found / not found report (scripts/search-report.mjs). Made-up rows
// only: real search text never goes in this repository.

import assert from "node:assert/strict";
import test from "node:test";

import { buildReport, foundOf, isProbeQuery, toMarkdown } from "../scripts/search-report.mjs";

const FROM = "2030-01-07T07:00:00Z";
const TO = "2030-01-14T07:00:00Z";

function row(timestamp, tool, query, { status = "ok", results = 5, tier = 0, si = 1 } = {}) {
  return { timestamp, blob1: tool, blob2: query, blob3: status, double1: results, double5: tier, _sample_interval: si };
}

test("probe queries are recognized; real words are not", () => {
  for (const q of ["test", "hello world", "zzqq-no-such-thing", "xkcdqwrt"]) assert.equal(isProbeQuery(q), true, q);
  for (const q of ["calendar", "postgres", "crm", "sql"]) assert.equal(isProbeQuery(q), false, q);
});

test("found comes from the logged match tier, or from the result count on old rows", () => {
  assert.deepEqual(foundOf({ status: "ok", tier: 1, results: 3 }), { found: true, verified: true });
  assert.deepEqual(foundOf({ status: "ok", tier: 2, results: 3 }), { found: true, verified: true });
  assert.deepEqual(foundOf({ status: "ok", tier: 3, results: 9 }), { found: false, verified: true });
  assert.deepEqual(foundOf({ status: "ok", tier: 4, results: 0 }), { found: false, verified: true });
  assert.deepEqual(foundOf({ status: "ok", tier: 0, results: 2 }), { found: true, verified: false });
  assert.deepEqual(foundOf({ status: "ok", tier: 0, results: 0 }), { found: false, verified: false });
  assert.deepEqual(foundOf({ status: "registry_timeout", tier: 0, results: 0 }), { found: false, verified: true });
});

test("bots, owner, people and unsure sessions are split, and empty searches are ranked", () => {
  const rows = [
    // Scheduled probe and a tool sweep: bot.
    row("2030-01-08 01:00:00", "search_servers", "hello world", { results: 0, tier: 4 }),
    row("2030-01-08 07:00:00", "search_servers", "hello world", { results: 0, tier: 4 }),
    row("2030-01-08 09:00:00", "get_server", "test", { status: "not_found", results: 0 }),
    row("2030-01-08 09:00:00", "check_server_health", "test", { status: "not_found", results: 0 }),
    row("2030-01-08 09:00:01", "search_servers", "test", { tier: 3 }),
    // Lone list_servers and an empty search: not counted as searches.
    row("2030-01-08 12:00:00", "list_servers", ""),
    row("2030-01-08 13:00:00", "search_servers", "", { status: "input_error", results: 0 }),
    // A person: several real queries, then a follow-up.
    row("2030-01-09 20:00:00", "search_servers", "calendar", { tier: 1 }),
    row("2030-01-09 20:00:30", "search_servers", "scheduling", { tier: 3 }),
    row("2030-01-09 20:01:00", "search_servers", "booking", { tier: 4, results: 0 }),
    row("2030-01-09 20:01:40", "check_server_health", "com.example/calendar", { results: 1 }),
    // A second person who also searched "booking", sampled at 2.
    row("2030-01-10 15:00:00", "search_servers", "booking", { tier: 4, results: 0, si: 2 }),
    row("2030-01-10 15:00:20", "search_servers", "crm", { tier: 2 }),
    // One query, nothing else: unsure.
    row("2030-01-11 10:00:00", "search_servers", "invoices", { tier: 3 }),
    // The owner's own check.
    row("2030-01-12 18:00:00", "search_servers", "calendar", { tier: 1 }),
    // Outside the week: ignored.
    row("2030-01-15 10:00:00", "search_servers", "late", { tier: 1 }),
  ];
  const report = buildReport({
    rows,
    from: FROM,
    to: TO,
    owner: [{ from: "2030-01-12 17:59:00", to: "2030-01-12 18:01:00" }],
  });
  assert.equal(report.searches, 11);
  assert.equal(report.bot, 3);
  assert.equal(report.owner, 1);
  assert.equal(report.human, 6);
  assert.equal(report.humanSessions, 2);
  assert.equal(report.unsure, 1);
  assert.equal(report.humanFound, 2);
  assert.equal(report.humanNotFound, 4);
  assert.equal(report.unsureNotFound, 1);
  assert.equal(report.malformedSearchCalls, 1);
  assert.deepEqual(report.topEmpty, [["booking", 3], ["invoices", 1], ["scheduling", 1]]);
  assert.equal(report.killCheck.onTrack, false);
  const text = toMarkdown(report);
  assert.match(text, /likely human 6 in 2 session/);
  assert.match(text, /- booking \(3\)/);
  assert.doesNotMatch(text, /late/);
});

test("a bot user agent overrides the row rules; a browser with preflight counts as a person", () => {
  const rows = [
    row("2030-01-09 20:00:00", "search_servers", "calendar", { tier: 1 }),
    row("2030-01-09 20:00:30", "search_servers", "crm", { tier: 1 }),
    row("2030-01-10 20:00:00", "search_servers", "invoices", { tier: 1 }),
  ];
  const firefox = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
  const agents = [
    { timestamp: "2030-01-09 20:00:00", userAgent: "ExampleProbe/1.0 (+https://probe.example)" },
    { timestamp: "2030-01-09 20:00:30", userAgent: "ExampleProbe/1.0 (+https://probe.example)" },
    // A probe 40 s before the person does not make the person a bot.
    { datetime: "2030-01-10T19:59:20Z", clientRequestHTTPMethodName: "POST", userAgent: "OtherProber/1.0 (+https://other.example)" },
    { datetime: "2030-01-10T19:59:59Z", clientRequestHTTPMethodName: "OPTIONS", userAgent: firefox },
    { datetime: "2030-01-10T20:00:00Z", clientRequestHTTPMethodName: "POST", userAgent: firefox },
  ];
  const report = buildReport({ rows, agents, from: FROM, to: TO });
  assert.equal(report.bot, 2);
  assert.equal(report.human, 1);
  assert.equal(report.unsure, 0);
});
