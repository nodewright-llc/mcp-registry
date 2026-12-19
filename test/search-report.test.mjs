// Weekly found / not found report (scripts/search-report.mjs). Made-up rows
// only: real search text never goes in this repository.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildReport, foundOf, isProbeQuery, isUnmistakableProbe, parseTime, readJson, toMarkdown } from "../scripts/search-report.mjs";

const FROM = "2030-01-07T07:00:00Z";
const TO = "2030-01-14T07:00:00Z";

function row(timestamp, tool, query, { status = "ok", results = 5, tier = 0, si = 1, latency = 0 } = {}) {
  return { timestamp, blob1: tool, blob2: query, blob3: status, double1: results, double2: latency, double5: tier, _sample_interval: si };
}

// "YYYY-MM-DD HH:MM:SS" in UTC, as Analytics Engine writes it.
function stamp(ms) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

const HOUR = 3_600_000;
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0";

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
  assert.equal(report.killCheck, null);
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

test("kill check appears only when a target is given", () => {
  // Two sessions of three different real queries each: 6 likely-human searches.
  const rows = [
    row("2030-01-08 10:00:00", "search_servers", "calendar", { tier: 1 }),
    row("2030-01-08 10:00:20", "search_servers", "scheduling", { tier: 2 }),
    row("2030-01-08 10:00:40", "search_servers", "booking", { tier: 3 }),
    row("2030-01-09 10:00:00", "search_servers", "invoices", { tier: 1 }),
    row("2030-01-09 10:00:20", "search_servers", "billing", { tier: 2 }),
    row("2030-01-09 10:00:40", "search_servers", "receipts", { tier: 4, results: 0 }),
  ];

  const none = buildReport({ rows, from: FROM, to: TO });
  assert.equal(none.human, 6);
  assert.equal(none.killCheck, null);
  assert.doesNotMatch(toMarkdown(none), /Kill check/);

  const met = buildReport({ rows, from: FROM, to: TO, killCheckTarget: 5 });
  assert.deepEqual(met.killCheck, { target: 5, label: null, met: true });
  assert.match(toMarkdown(met), /^Kill check: 6 likely-human searches vs a target of 5 a week \(met\)$/m);

  // The CLI passes the target as a string.
  const notMet = buildReport({ rows, from: FROM, to: TO, killCheckTarget: "7", killCheckLabel: "by 2030-03-01" });
  assert.deepEqual(notMet.killCheck, { target: 7, label: "by 2030-03-01", met: false });
  assert.match(toMarkdown(notMet), /^Kill check: 6 likely-human searches vs a target of 7 a week by 2030-03-01 \(not met\)$/m);

  for (const bad of [0, -1, "abc"]) {
    assert.throws(() => buildReport({ rows, from: FROM, to: TO, killCheckTarget: bad }), /kill-check-target/, String(bad));
  }
});

test("short consonant-only searches are real; only long mashes and known probes are probes", () => {
  for (const q of ["grpc", "smtp", "mqtt", "pdf mcp", "k8s mcp"]) assert.equal(isProbeQuery(q), false, q);
  for (const q of ["test", "hello world", "zzqqxx", "xkcdqwrt"]) assert.equal(isProbeQuery(q), true, q);
  // A keyboard mash is only a soft probe; "hello world" is unmistakable.
  assert.equal(isUnmistakableProbe("xkcdqwrt"), false);
  assert.equal(isUnmistakableProbe("hello world"), true);

  // A browser with CORS preflight searching a mash, then a real acronym: a person.
  const soft = buildReport({
    rows: [
      row("2030-01-08 10:00:00", "search_servers", "xkcdqwrt", { tier: 4, results: 0 }),
      row("2030-01-08 10:00:30", "search_servers", "grpc", { tier: 1 }),
    ],
    agents: [
      { datetime: "2030-01-08T10:00:00Z", method: "OPTIONS", userAgent: FIREFOX },
      { datetime: "2030-01-08T10:00:00Z", method: "POST", userAgent: FIREFOX },
      { datetime: "2030-01-08T10:00:30Z", method: "OPTIONS", userAgent: FIREFOX },
      { datetime: "2030-01-08T10:00:30Z", method: "POST", userAgent: FIREFOX },
    ],
    from: FROM,
    to: TO,
  });
  assert.equal(soft.human, 2);
  assert.equal(soft.bot, 0);

  // The same browser sending an unmistakable probe query: a bot.
  const hard = buildReport({
    rows: [row("2030-01-08 10:00:00", "search_servers", "hello world", { tier: 4, results: 0 })],
    agents: [
      { datetime: "2030-01-08T10:00:00Z", method: "OPTIONS", userAgent: FIREFOX },
      { datetime: "2030-01-08T10:00:00Z", method: "POST", userAgent: FIREFOX },
    ],
    from: FROM,
    to: TO,
  });
  assert.equal(hard.bot, 1);
  assert.equal(hard.human, 0);
});

test("sweep rule: parallel lookups of one real server are not a sweep; failed lookups and search sweeps are", () => {
  const lookups = (status) => [
    row("2030-01-08 10:00:10", "get_server", "acme/widgets", { status: status[0] }),
    row("2030-01-08 10:00:10", "list_server_versions", "acme/widgets", { status: status[1] }),
    row("2030-01-08 10:00:11", "check_server_health", "acme/widgets", { status: status[2] }),
  ];
  const search = row("2030-01-08 10:00:00", "search_servers", "widgets", { tier: 1 });

  // (i) All three ok within 1 s after a search, no agent rows: opened a result.
  const ok = buildReport({ rows: [search, ...lookups(["ok", "ok", "ok"])], from: FROM, to: TO });
  assert.equal(ok.bot, 0);
  assert.equal(ok.human, 1);

  // One failed lookup among ok ones is still not a sweep.
  const mixed = buildReport({ rows: [search, ...lookups(["ok", "not_found", "ok"])], from: FROM, to: TO });
  assert.equal(mixed.bot, 0);
  assert.equal(mixed.human, 1);

  // (ii) The same three lookups all failing (any non-ok status) is a sweep. The
  // search counters only count searches, so the session keeps its search to be
  // visible; without the sweep it would be human, as in (i).
  const failed = buildReport({ rows: [search, ...lookups(["not_found", "not_found", "registry_timeout"])], from: FROM, to: TO });
  assert.equal(failed.bot, 1);
  assert.equal(failed.human, 0);

  // (iii) search_servers plus two lookups with the same argument within 5 s.
  const swept = buildReport({
    rows: [
      row("2030-01-08 10:00:00", "search_servers", "acme-sweep", { tier: 3 }),
      row("2030-01-08 10:00:02", "get_server", "acme-sweep", { status: "not_found" }),
      row("2030-01-08 10:00:04", "check_server_health", "acme-sweep", { status: "ok" }),
    ],
    from: FROM,
    to: TO,
  });
  assert.equal(swept.bot, 1);

  // (iv) The window starts at each row and covers 5 s (inclusive).
  const spread = (seconds) =>
    buildReport({
      rows: [
        row(`2030-01-08 10:00:${seconds[0]}`, "search_servers", "acme-spread", { tier: 3 }),
        row(`2030-01-08 10:00:${seconds[1]}`, "get_server", "acme-spread", { status: "ok" }),
        row(`2030-01-08 10:00:${seconds[2]}`, "check_server_health", "acme-spread", { status: "ok" }),
      ],
      from: FROM,
      to: TO,
    });
  // 0, 4, 8 s: no 5 s window holds all three tools. One query, no follow-up: unsure.
  const wide = spread(["00", "04", "08"]);
  assert.equal(wide.bot, 0);
  assert.equal(wide.unsure, 1);
  // 3, 4, 7 s: the window anchored at 3 s holds all three.
  assert.equal(spread(["03", "04", "07"]).bot, 1);
  // 0, 2.5, 5 s: exactly 5 s still counts.
  assert.equal(spread(["00", "02.500", "05"]).bot, 1);
  // 0, 2.5, 5.001 s: neither window holds all three.
  assert.equal(spread(["00", "02.500", "05.001"]).bot, 0);
});

test("a query repeated in separate sessions is a bot only on a regular schedule", () => {
  const only = (timestamps, query) => timestamps.map((t) => row(t, "search_servers", query, { tier: 3 }));

  // Irregular gaps (1 h, then 9 h): several people can search the same word.
  const irregular = buildReport({
    rows: only(["2030-01-08 01:00:00", "2030-01-08 02:00:00", "2030-01-08 11:00:00"], "stripe-ish"),
    from: FROM,
    to: TO,
  });
  assert.equal(irregular.unsure, 3);
  assert.equal(irregular.bot, 0);

  // Every 6 h: a schedule.
  const schedule = ["2030-01-09 00:00:00", "2030-01-09 06:00:00", "2030-01-09 12:00:00"];
  const regular = buildReport({ rows: only(schedule, "weather-ish"), from: FROM, to: TO });
  assert.equal(regular.bot, 3);

  // A hosted agent's user agent wins over the repeat rule.
  const hosted = buildReport({
    rows: only(schedule, "weather-ish"),
    agents: [{ datetime: "2030-01-09T06:00:00Z", method: "POST", userAgent: "Claude-User" }],
    from: FROM,
    to: TO,
  });
  assert.equal(hosted.bot, 2);
  assert.equal(hosted.human, 1);
  assert.equal(hosted.humanSessions, 1);
});

test("user agents: inspection tools are bots, only exact hosted-agent names count as people", () => {
  const one = [row("2030-01-08 10:00:00", "search_servers", "invoices", { tier: 1 })];
  const two = [...one, row("2030-01-08 10:00:30", "search_servers", "billing", { tier: 1 })];
  const at = (userAgent, rows) =>
    buildReport({
      rows,
      agents: rows.map((r) => ({ datetime: r.timestamp, method: "POST", userAgent })),
      from: FROM,
      to: TO,
    });

  // Two real queries would make a person by the row rules; the user agent wins.
  const inspection = at("Google-InspectionTool/1.0", two);
  assert.equal(inspection.bot, 2);
  assert.equal(inspection.human, 0);

  // Not a hosted agent and not a bot: the row rules decide (one query: unsure).
  const extended = at("Google-Extended", one);
  assert.equal(extended.human, 0);
  assert.equal(extended.unsure, 1);

  assert.equal(at("Google", one).human, 1);
  assert.equal(at("Claude-User/1.0", one).human, 1);
});

test("a week with a day or more of nothing logged is marked partial", () => {
  const fromMs = parseTime(FROM);
  const toMs = parseTime(TO);
  const every4h = (startMs) => {
    const rows = [];
    for (let t = startMs, i = 0; t < toMs; t += 4 * HOUR, i++) rows.push(row(stamp(t), "search_servers", `query-${i}`, { tier: 1 }));
    return rows;
  };

  const whole = buildReport({ rows: every4h(fromMs + HOUR), from: FROM, to: TO });
  assert.equal(whole.partial, false);
  assert.ok(whole.longestGap.hours <= 4, String(whole.longestGap.hours));
  assert.doesNotMatch(toMarkdown(whole), /Partial week/);

  const late = buildReport({ rows: every4h(fromMs + 72 * HOUR), from: FROM, to: TO });
  assert.equal(late.partial, true);
  assert.deepEqual(late.longestGap, { hours: 72, from: "2030-01-07T07:00:00.000Z", to: "2030-01-10T07:00:00.000Z" });
  assert.match(toMarkdown(late), /Partial week: nothing was logged for 72 hours/);
});

test("timestamps with fractional seconds parse; bad input files and rows throw", () => {
  const ms = Date.UTC(2030, 0, 12, 18, 0, 0, 123);
  assert.equal(parseTime("2030-01-12 18:00:00.123"), ms);
  assert.equal(parseTime("2030-01-12T18:00:00.123Z"), ms);
  assert.equal(parseTime("2030-01-12 18:00:00"), ms - 123);
  assert.throws(() => parseTime("not a time"), /Bad timestamp/);

  const dir = mkdtempSync(join(tmpdir(), "search-report-"));
  try {
    const file = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const sample = [row("2030-01-08 10:00:00", "search_servers", "calendar")];
    assert.deepEqual(readJson(file("array.json", sample)), sample);
    assert.deepEqual(readJson(file("data.json", { data: sample })), sample);
    assert.throws(() => readJson(file("rows.json", { rows: [] })), /expected a JSON array/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.throws(() => buildReport({ rows: [{ tool: "search_servers", query: "calendar" }], from: FROM, to: TO }), /Row 0/);
  assert.throws(() => buildReport({ rows: [{ timestamp: "2030-01-08 10:00:00", query: "calendar" }], from: FROM, to: TO }), /Row 0/);
});

test("the agent window widens by the call's latency", () => {
  const at = (latency) =>
    buildReport({
      rows: [row("2030-01-08 10:00:10", "search_servers", "invoices", { tier: 1, latency })],
      // The request started 4 s before the call was logged.
      agents: [{ datetime: "2030-01-08T10:00:06Z", method: "POST", userAgent: "Claude-User" }],
      from: FROM,
      to: TO,
    });
  const slow = at(5000);
  assert.equal(slow.human, 1);
  const fast = at(0);
  assert.equal(fast.human, 0);
  assert.equal(fast.unsure, 1);
});

test("a session that opens a result is human even when its query is a common repeat", () => {
  const lone = (timestamps, query) => timestamps.map((t) => row(t, "search_servers", query, { tier: 1 }));
  const opener = [
    row("2030-01-12 20:00:00", "search_servers", "acme-pay", { tier: 1 }),
    row("2030-01-12 20:00:20", "get_server", "acme/pay-mcp"),
    row("2030-01-12 20:00:21", "check_server_health", "acme/pay-mcp"),
  ];
  // Irregular repeats (1 h, then 9 h): the lone sessions are unsure.
  const irregular = buildReport({
    rows: [...lone(["2030-01-08 01:00:00", "2030-01-08 02:00:00", "2030-01-08 11:00:00"], "acme-pay"), ...opener],
    from: FROM,
    to: TO,
  });
  assert.equal(irregular.unsure, 3);
  assert.equal(irregular.human, 1);
  assert.equal(irregular.humanSessions, 1);
  // Scheduled repeats (every 6 h): the lone sessions are bot, the opener is still human.
  const scheduled = buildReport({
    rows: [...lone(["2030-01-08 00:00:00", "2030-01-08 06:00:00", "2030-01-08 12:00:00"], "acme-pay"), ...opener],
    from: FROM,
    to: TO,
  });
  assert.equal(scheduled.bot, 3);
  assert.equal(scheduled.human, 1);
});

test("hosted-agent names match in any case; inspection tools stay bots", () => {
  const one = [row("2030-01-10 09:00:00", "search_servers", "acme-calendar", { tier: 1 })];
  const at = (userAgent) =>
    buildReport({ rows: one, from: FROM, to: TO, agents: [{ datetime: "2030-01-10T09:00:00Z", method: "POST", userAgent }] });
  assert.equal(at("claude-user").human, 1);
  assert.equal(at("chatgpt-user/1.0").human, 1);
  assert.equal(at("google-inspectiontool/1.0").bot, 1);
  assert.equal(at("Google-Cloud-Monitoring").human, 0);
});

test("our own sessions do not count toward a repeated query", () => {
  const lone = (timestamps, query) => timestamps.map((t) => row(t, "search_servers", query, { tier: 1 }));
  // Three lone searches every 6 h, but two are ours: the stranger's one is unsure, not bot.
  const report = buildReport({
    rows: lone(["2030-01-08 00:00:00", "2030-01-08 06:00:00", "2030-01-08 12:00:00"], "acme-ledger"),
    from: FROM,
    to: TO,
    owner: [
      { from: "2030-01-07 23:59:00", to: "2030-01-08 00:01:00" },
      { from: "2030-01-08 05:59:00", to: "2030-01-08 06:01:00" },
    ],
  });
  assert.equal(report.owner, 2);
  assert.equal(report.bot, 0);
  assert.equal(report.unsure, 1);
});

test("tier 0 rows count as unverified found; tiered rows do not", () => {
  const rows = [
    row("2030-01-10 09:00:00", "search_servers", "acme-forms", { tier: 0, results: 4 }),
    row("2030-01-10 09:00:30", "search_servers", "acme-charts", { tier: 0, results: 0 }),
    row("2030-01-11 09:00:00", "search_servers", "acme-maps", { tier: 1, results: 4 }),
    row("2030-01-11 09:00:30", "search_servers", "acme-tables", { tier: 2, results: 2 }),
  ];
  const report = buildReport({ rows, from: FROM, to: TO });
  assert.equal(report.human, 4);
  assert.equal(report.humanFound, 3);
  assert.equal(report.humanNotFound, 1);
  assert.equal(report.unverifiedFound, 1);
  assert.match(toMarkdown(report), /1 "found" are unverified/);
});

test("bad agent and owner entries, and invalid dates, throw", () => {
  const rows = [row("2030-01-10 09:00:00", "search_servers", "acme-forms", { tier: 1 })];
  const run = (extra) => () => buildReport({ rows, from: FROM, to: TO, ...extra });
  assert.throws(run({ agents: [{ method: "POST", userAgent: "Claude-User" }] }), /Agent row 0/);
  assert.throws(run({ agents: [{ datetime: "2030-01-10T09:00:00Z", method: "POST" }] }), /Agent row 0/);
  assert.throws(run({ agents: [null] }), /Agent row 0/);
  assert.throws(run({ owner: [{ from: "2030-01-10 08:00:00" }] }), /Owner entry 0/);
  assert.throws(run({ owner: ["2030-01-10"] }), /Owner entry 0/);
  assert.throws(run({ owner: [{ from: "nonsense", to: "2030-01-10 10:00:00" }] }), /Bad timestamp/);
  assert.throws(() => parseTime(new Date("not a date")), /invalid Date/);
  assert.equal(parseTime(new Date("2030-01-10T09:00:00Z")), Date.parse("2030-01-10T09:00:00Z"));
});

test("searches logged without text still count, by match tier, and stay out of the empty list", () => {
  const rows = [
    row("2030-01-08 10:00:00", "search_servers", "", { tier: 1, results: 2 }),
    row("2030-01-08 10:00:40", "get_server", "", { tier: 0, results: 1 }),
    row("2030-01-09 10:00:00", "search_servers", "", { tier: 4, results: 0 }),
    row("2030-01-10 10:00:00", "search_servers", "", { status: "input_error", tier: 0, results: 0 }),
    row("2030-01-11 10:00:00", "search_servers", "", { tier: 0, results: 0 }),
  ];
  const report = buildReport({ rows, from: FROM, to: TO, killCheckTarget: 200 });
  assert.equal(report.searches, 2);
  assert.equal(report.textlessSearches, 2);
  assert.equal(report.malformedSearchCalls, 2);
  assert.equal(report.human, 1);
  assert.equal(report.humanFound, 1);
  assert.equal(report.unsure, 1);
  assert.equal(report.unsureNotFound, 1);
  assert.equal(report.unverifiedFound, 0);
  assert.deepEqual(report.topEmpty, []);
  assert.deepEqual(report.killCheck, { target: 200, label: null, met: false });
  const md = toMarkdown(report);
  assert.match(md, /2 of the searches were logged without search text/);
  assert.match(md, /Kill check: 1 likely-human searches vs a target of 200 a week/);
});

test("a week with text before the cutoff and none after counts both", () => {
  const rows = [
    row("2030-01-08 10:00:00", "search_servers", "plimbo", { tier: 1 }),
    row("2030-01-08 10:00:20", "search_servers", "quarnel", { tier: 2 }),
    row("2030-01-10 10:00:00", "search_servers", "", { tier: 1 }),
  ];
  const report = buildReport({ rows, from: FROM, to: TO });
  assert.equal(report.searches, 3);
  assert.equal(report.textlessSearches, 1);
  assert.equal(report.human, 2);
  assert.equal(report.unsure, 1);
  assert.doesNotMatch(toMarkdown(report), /^- \(\d+\)$/m);
});
