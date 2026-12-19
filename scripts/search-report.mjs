#!/usr/bin/env node
// Weekly found / not found report for hosted searches (mcp.nodewright.com/mcp).
//
// Reads Analytics Engine rows that someone with Account Analytics: Read already
// pulled (docs/search-report.md has the SQL), tags each search_servers call as
// bot, owner, likely human or unsure, and as found or not found, and prints a
// short Markdown report. It makes no network calls and writes nothing.
//
// The output can hold real search text from rows logged before Dec 18, 2026:
// keep it private. Do not commit it. Rows logged since then have an empty
// blob2 (the hosted Worker stopped storing search text); they still count, by
// their match tier, user agent and the tools around them.
//
// Usage:
//   node scripts/search-report.mjs --rows rows.json --from 2030-01-07T07:00:00Z --to 2030-01-14T07:00:00Z \
//     [--agents agents.json] [--owner owner.json] [--label "Jan 7 to 13"] [--kill-check-target N] [--kill-check-label text] [--json]
//
// rows.json   Analytics Engine SQL output (FORMAT JSON), the whole response or
//             its data array. Columns: timestamp, blob1 (or tool), blob2 (or
//             query), blob3 (or status), double1 (or results), double2 (or latency), double5 (or
//             tier), _sample_interval (or si).
// agents.json Optional. Zone HTTP analytics rows for /mcp around each session:
//             [{ "datetime": "...", "clientRequestHTTPMethodName": "POST",
//             "userAgent": "..." }] (GraphQL httpRequestsAdaptive, as returned),
//             or { timestamp, method, userAgent }. Never include IP addresses.
// owner.json  Optional. [{ "from": "...", "to": "...", "note": "..." }] times when
//             the owner or the owner's own scripts searched.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SESSION_GAP_MS = 120_000;
const SWEEP_WINDOW_MS = 5_000;
const SWEEP_MIN_TOOLS = 3;
const REPEAT_MIN_SESSIONS = 3;
const REPEAT_MIN_GAP_MS = 60 * 60_000;
const REPEAT_REGULARITY = 0.25;
const PARTIAL_GAP_MS = 24 * 60 * 60_000;
const AGENT_SLACK_BEFORE_MS = 2_000;
const AGENT_SLACK_AFTER_MS = 1_000;
const TOP_EMPTY = 10;

// Unmistakable probes: queries health checkers and directory bots send, and
// "does not exist" canaries. These win even over a browser user agent.
const PROBE_QUERIES = new Set(["test", "testing", "hello", "hello world", "ping", "example", "foo", "bar", "foobar", "asdf"]);
const CANARY_RE = /no-such|does-not-exist|doesnotexist|zzz|qqq/;
// Soft probe: a run of 6+ letters with no vowel (keyboard mash). Short
// acronyms such as grpc, smtp, mqtt or k8s are real searches.
const CONSONANT_RUN_RE = /[bcdfghjklmnpqrstvwxz]{6,}/;

const BOT_UA = /bot|probe|crawler|spider|indexer|scanner|monitor|census|check|verify|inspection|uptime|\+https?:\/\//i;
const BROWSER_UA = /^Mozilla\/5\.0 .*(Firefox|Chrome|Safari|Edg)\//;
// Hosted agents a person drives. The product name must be the whole first
// token: "Google" matches, "Google-InspectionTool" and "Google-Extended" do not.
// antigravity-client is a desktop coding app a person drives.
const HOSTED_AGENT_UA = /^(Google|opencode|coda-agent-runtime|ChatGPT-User|Claude-User|antigravity-client)(?=$|[\/\s;(])/i;
// Tools that open one server by name: a search followed by one of these is a
// result being opened.
const LOOKUP_TOOLS = new Set(["get_server", "list_server_versions", "check_server_health"]);

// Analytics Engine stores timestamps as "YYYY-MM-DD HH:MM:SS" in UTC, and zone
// analytics as ISO 8601. Fractional seconds are allowed in both.
function parseTime(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new Error("Bad timestamp: invalid Date");
    return ms;
  }
  const text = String(value ?? "").trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text) ? `${text.replace(" ", "T")}Z` : text;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Bad timestamp: ${JSON.stringify(text)}`);
  return ms;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toRow(raw, index) {
  if (!raw || typeof raw !== "object" || raw.timestamp === undefined || (raw.tool ?? raw.blob1) === undefined) {
    throw new Error(`Row ${index} is not an Analytics Engine row (needs timestamp and tool or blob1)`);
  }
  return {
    time: parseTime(raw.timestamp),
    tool: String(raw.tool ?? raw.blob1),
    query: String(raw.query ?? raw.blob2 ?? ""),
    status: String(raw.status ?? raw.blob3 ?? ""),
    results: num(raw.results ?? raw.double1),
    latency: Math.max(0, num(raw.latency ?? raw.double2)),
    tier: num(raw.tier ?? raw.double5),
    weight: Math.max(1, num(raw.si ?? raw._sample_interval, 1)),
  };
}

function toAgent(raw, index) {
  const time = raw?.timestamp ?? raw?.datetime;
  if (!raw || typeof raw !== "object" || time === undefined || typeof raw.userAgent !== "string") {
    throw new Error(`Agent row ${index} needs datetime (or timestamp) and userAgent`);
  }
  return {
    time: parseTime(time),
    userAgent: raw.userAgent,
    method: String(raw.method ?? raw.clientRequestHTTPMethodName ?? "POST").toUpperCase(),
    preflight: raw.preflight === true,
  };
}

function toOwner(raw, index) {
  if (!raw || typeof raw !== "object" || raw.from === undefined || raw.to === undefined) {
    throw new Error(`Owner entry ${index} needs from and to`);
  }
  return { from: parseTime(raw.from), to: parseTime(raw.to) };
}

// A search_servers call that got past input checks. Since Dec 18, 2026 the
// hosted Worker logs no search text, so an empty query is still a search when
// the row carries a match tier (every ok search logs one) or failed after the
// input checks. An ok row with no text and no tier is malformed.
function isSearch(row) {
  if (row.tool !== "search_servers" || row.status === "input_error") return false;
  return row.query !== "" || row.tier > 0 || row.status !== "ok";
}

function isTextless(row) {
  return isSearch(row) && row.query === "";
}

function isUnmistakableProbe(query) {
  const q = query.trim().toLowerCase();
  return PROBE_QUERIES.has(q) || CANARY_RE.test(q);
}

function isProbeQuery(query) {
  return isUnmistakableProbe(query) || CONSONANT_RUN_RE.test(query.trim().toLowerCase());
}

// Found from the logged match tier (double5): 1 official or exact name,
// 2 whole words. Rows written before double5 existed have tier 0; for them
// "found" falls back to "returned anything", marked as unverified.
function foundOf(row) {
  if (row.status !== "ok") return { found: false, verified: true };
  if (row.tier === 1 || row.tier === 2) return { found: true, verified: true };
  if (row.tier === 3 || row.tier === 4) return { found: false, verified: true };
  return { found: row.results > 0, verified: false };
}

function sessionsOf(rows) {
  const sorted = [...rows].sort((a, b) => a.time - b.time);
  const sessions = [];
  for (const row of sorted) {
    const last = sessions.at(-1);
    if (last && row.time - last.end < SESSION_GAP_MS) {
      last.rows.push(row);
      last.end = row.time;
    } else {
      sessions.push({ start: row.time, end: row.time, rows: [row] });
    }
  }
  return sessions;
}

// Zone requests that belong to a logged tool call. The tool call is logged when
// it finishes, so the request can start up to its latency earlier; the CORS
// preflight comes a moment before that. Other clients hit /mcp all the time,
// so the window stays this tight.
function agentsFor(session, agents) {
  return agents.filter((a) =>
    session.rows.some((r) => a.time >= r.time - r.latency - AGENT_SLACK_BEFORE_MS && a.time <= r.time + AGENT_SLACK_AFTER_MS),
  );
}

// Bot user agents are checked first, one request at a time.
function classifyByAgents(found) {
  if (found.length === 0) return null;
  const posts = found.filter((a) => a.method !== "OPTIONS");
  const preflightUAs = new Set(found.filter((a) => a.method === "OPTIONS" || a.preflight).map((a) => a.userAgent));
  const people = posts.filter((a) => !BOT_UA.test(a.userAgent));
  if (people.some((a) => BROWSER_UA.test(a.userAgent) && (preflightUAs.has(a.userAgent) || a.preflight))) {
    return { label: "human", why: "browser with CORS preflight" };
  }
  if (people.some((a) => HOSTED_AGENT_UA.test(a.userAgent))) return { label: "human", why: "hosted agent driven by a person" };
  if (posts.length > 0 && people.length === 0) return { label: "bot", why: "bot or probe user agent" };
  return null;
}

// The same argument sent to 3+ tools within any 5 s window, where one of them
// is search_servers or every lookup failed. A client checking one real server
// with get_server, list_server_versions and check_server_health in parallel is
// not a sweep.
function hasSweep(rows) {
  const byArg = new Map();
  for (const r of rows) {
    if (!r.query) continue;
    const list = byArg.get(r.query) ?? [];
    list.push(r);
    byArg.set(r.query, list);
  }
  for (const list of byArg.values()) {
    list.sort((a, b) => a.time - b.time);
    for (let i = 0; i < list.length; i++) {
      const window = list.filter((r) => r.time >= list[i].time && r.time - list[i].time <= SWEEP_WINDOW_MS);
      const tools = new Set(window.map((r) => r.tool));
      if (tools.size < SWEEP_MIN_TOOLS) continue;
      const lookups = window.filter((r) => r.tool !== "search_servers" && r.tool !== "list_servers");
      if (tools.has("search_servers") || (lookups.length > 0 && lookups.every((r) => r.status !== "ok"))) return true;
    }
  }
  return false;
}

// Rows with no text: 3+ different tools, search_servers among them, within
// any 5 s window. Without the argument this can't tell one server checked
// three ways from a sweep, so it only runs where the searches have no text.
function hasToolSweep(rows) {
  const sorted = [...rows].sort((a, b) => a.time - b.time);
  for (let i = 0; i < sorted.length; i++) {
    const window = sorted.filter((r) => r.time >= sorted[i].time && r.time - sorted[i].time <= SWEEP_WINDOW_MS);
    const tools = new Set(window.map((r) => r.tool));
    if (tools.size >= SWEEP_MIN_TOOLS && window.some(isTextless)) return true;
  }
  return false;
}

// A search with no text, then a lookup of one server that finished after it
// and outside any 5 s sweep: the result list was read and one result opened.
function openedAfterTextless(rows) {
  return rows.some(
    (s) =>
      isTextless(s) &&
      rows.some((r) => LOOKUP_TOOLS.has(r.tool) && r.status === "ok" && r.time > s.time),
  );
}

// A query that is the only query of 3+ separate sessions. "bot" only when those
// sessions come at a regular interval of an hour or more (a schedule); any
// other repeat is "unsure", since several people can search the same word.
function repeatsOf(sessions) {
  const times = new Map();
  for (const s of sessions) {
    // Searches with no text can't repeat a query; they are left out.
    const queries = new Set(s.rows.filter(isSearch).map((r) => r.query).filter((q) => q !== ""));
    const followUp = s.rows.some((r) => !isSearch(r));
    if (queries.size !== 1 || followUp) continue;
    const [q] = queries;
    const list = times.get(q) ?? [];
    list.push(s.start);
    times.set(q, list);
  }
  const repeats = new Map();
  for (const [q, list] of times) {
    if (list.length < REPEAT_MIN_SESSIONS) continue;
    const gaps = list.slice(1).map((t, i) => t - list[i]);
    const sorted = [...gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const regular = median >= REPEAT_MIN_GAP_MS && gaps.every((g) => Math.abs(g - median) <= median * REPEAT_REGULARITY);
    repeats.set(q, regular ? "scheduled" : "ambiguous");
  }
  return repeats;
}

function classifyByRows(session, repeats) {
  const rows = session.rows;
  const searches = rows.filter(isSearch);
  const realQueries = new Set(searches.map((r) => r.query).filter((q) => q !== "" && !isProbeQuery(q)));
  if (searches.some((r) => r.query !== "" && isProbeQuery(r.query))) return { label: "bot", why: "probe query" };
  if (hasSweep(rows)) return { label: "bot", why: "same argument swept across 3+ tools" };
  if (rows.every((r) => r.tool === "list_servers")) return { label: "bot", why: "lone list_servers" };
  if (searches.length === 0) return { label: "bot", why: "no valid search" };
  // Searches logged with no text: only the tools around them are left to go on.
  if (searches.every(isTextless)) {
    if (hasToolSweep(rows)) return { label: "bot", why: "3+ tools swept within 5 s" };
    if (openedAfterTextless(rows)) return { label: "human", why: "opened a result it was shown" };
    return { label: "unsure", why: "search logged without text, no follow-up" };
  }
  // Only a session that did nothing but search that one query can be a
  // repeat; one that went on to open a result falls through to the follow-up
  // rule below.
  if (realQueries.size === 1 && searches.length === rows.length) {
    const repeat = repeats.get([...realQueries][0]);
    if (repeat === "scheduled") return { label: "bot", why: "same query on a regular schedule" };
    if (repeat === "ambiguous") return { label: "unsure", why: "repeated query, not on a schedule" };
  }
  const followUp = rows.some((r) => r.tool !== "search_servers" && r.tool !== "list_servers" && r.query.includes("/"));
  if (realQueries.size >= 2) return { label: "human", why: "2+ different real queries" };
  if (followUp && realQueries.size >= 1) return { label: "human", why: "opened a result it was shown" };
  return { label: "unsure", why: "single query, no follow-up" };
}

// Order: owner list, then bot user agents, then a verified person's user agent
// (which only an unmistakable probe query overrides), then the row rules.
function classify(session, { owner, agents, repeats }) {
  if (owner.some((w) => session.start <= w.to && session.end >= w.from)) return { label: "owner", why: "on the owner list" };
  const byAgent = classifyByAgents(agentsFor(session, agents));
  if (byAgent?.label === "bot") return byAgent;
  if (byAgent?.label === "human") {
    const probe = session.rows.filter(isSearch).some((r) => isUnmistakableProbe(r.query));
    return probe ? { label: "bot", why: "probe query" } : byAgent;
  }
  return classifyByRows(session, repeats);
}

// Longest stretch with no logged call, counting the edges of the week. Bots
// call every few hours, so a day with nothing means logging was missing.
function longestGap(times, fromMs, toMs) {
  const points = [fromMs, ...times.sort((a, b) => a - b), toMs];
  let gap = { ms: 0, from: fromMs, to: fromMs };
  for (let i = 1; i < points.length; i++) {
    const ms = points[i] - points[i - 1];
    if (ms > gap.ms) gap = { ms, from: points[i - 1], to: points[i] };
  }
  return gap;
}

function buildReport({ rows: rawRows, from, to, agents: rawAgents = [], owner: rawOwner = [], label, killCheckTarget, killCheckLabel }) {
  const fromMs = parseTime(from);
  const toMs = parseTime(to);
  if (!(toMs > fromMs)) throw new Error("--to must be after --from");
  const rows = rawRows.map(toRow).filter((r) => r.time >= fromMs && r.time < toMs);
  const agents = rawAgents.map(toAgent);
  const owner = rawOwner.map(toOwner);

  const sessions = sessionsOf(rows);
  const isOwner = (s) => owner.some((w) => s.start <= w.to && s.end >= w.from);
  // Our own checks are left out of the repeat count, so they can't make a
  // stranger's single search look scheduled.
  const repeats = repeatsOf(sessions.filter((s) => !isOwner(s)));
  const tagged = [];
  let humanSessions = 0;
  for (const session of sessions) {
    const who = classify(session, { owner, agents, repeats });
    if (who.label === "human" && session.rows.some(isSearch)) humanSessions += 1;
    for (const row of session.rows) tagged.push({ ...row, who: who.label, why: who.why, ...foundOf(row) });
  }

  const sum = (list) => list.reduce((n, r) => n + r.weight, 0);
  const searches = tagged.filter(isSearch);
  const by = (who) => searches.filter((r) => r.who === who);
  const people = searches.filter((r) => r.who === "human" || r.who === "unsure");
  const empty = new Map();
  for (const r of people.filter((r) => !r.found && r.query !== "")) empty.set(r.query, (empty.get(r.query) ?? 0) + r.weight);
  const topEmpty = [...empty].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_EMPTY);
  const gap = longestGap(rows.map((r) => r.time), fromMs, toMs);
  const human = sum(by("human"));
  const target = killCheckTarget === undefined || killCheckTarget === null ? null : Number(killCheckTarget);
  if (target !== null && !(Number.isFinite(target) && target > 0)) throw new Error("--kill-check-target must be a positive number");

  return {
    label: label ?? `${new Date(fromMs).toISOString()} to ${new Date(toMs).toISOString()}`,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    longestGap: { hours: Math.round((gap.ms / 3_600_000) * 10) / 10, from: new Date(gap.from).toISOString(), to: new Date(gap.to).toISOString() },
    partial: gap.ms > PARTIAL_GAP_MS,
    toolCalls: sum(tagged),
    malformedSearchCalls: sum(tagged.filter((r) => r.tool === "search_servers" && !isSearch(r))),
    searches: sum(searches),
    textlessSearches: sum(searches.filter((r) => r.query === "")),
    bot: sum(by("bot")),
    owner: sum(by("owner")),
    human,
    unsure: sum(by("unsure")),
    humanFound: sum(by("human").filter((r) => r.found)),
    humanNotFound: sum(by("human").filter((r) => !r.found)),
    unsureFound: sum(by("unsure").filter((r) => r.found)),
    unsureNotFound: sum(by("unsure").filter((r) => !r.found)),
    unverifiedFound: sum(people.filter((r) => r.found && !r.verified)),
    topEmpty,
    humanSessions,
    killCheck: target === null ? null : { target, label: killCheckLabel ?? null, met: human >= target },
  };
}

function toMarkdown(r) {
  const lines = [
    `Registry searches, ${r.label}`,
    "",
    `- Searches: ${r.searches} (bot ${r.bot}, owner ${r.owner}, likely human ${r.human} in ${r.humanSessions} session(s), unsure ${r.unsure})`,
    `- Likely human: found ${r.humanFound}, not found ${r.humanNotFound}`,
    `- Unsure: found ${r.unsureFound}, not found ${r.unsureNotFound}`,
    `- Other tool calls: ${r.toolCalls - r.searches - r.malformedSearchCalls}; empty or bad search calls: ${r.malformedSearchCalls}`,
  ];
  if (r.textlessSearches > 0) lines.push(`- ${r.textlessSearches} of the searches were logged without search text (counted by match tier, user agent and follow-up only)`);
  if (r.unverifiedFound > 0) lines.push(`- ${r.unverifiedFound} "found" are unverified (logged before the match tier existed; means "returned something")`);
  if (r.partial) lines.push(`- Partial week: nothing was logged for ${r.longestGap.hours} hours (${r.longestGap.from} to ${r.longestGap.to})`);
  lines.push("", `Top ${TOP_EMPTY} empty searches (likely human or unsure):`);
  if (r.topEmpty.length === 0) lines.push("- none");
  for (const [q, n] of r.topEmpty) lines.push(`- ${q} (${n})`);
  if (r.killCheck) {
    const by = r.killCheck.label ? ` ${r.killCheck.label}` : "";
    lines.push("", `Kill check: ${r.human} likely-human searches vs a target of ${r.killCheck.target} a week${by} (${r.killCheck.met ? "met" : "not met"})`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--json") out.json = true;
    else if (key.startsWith("--")) out[key.slice(2)] = argv[++i];
  }
  return out;
}

// Accepts a plain array, or the Analytics Engine SQL API shape { data: [...] }.
// Anything else is an error, so a wrong file never turns into an empty week.
function readJson(path) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  throw new Error(`${path}: expected a JSON array or an object with a "data" array`);
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args.rows || !args.from || !args.to) {
    process.stderr.write(
      "Usage: node scripts/search-report.mjs --rows rows.json --from ISO --to ISO [--agents f] [--owner f] [--label text]\n" +
        "       [--kill-check-target N] [--kill-check-label text] [--json]\n",
    );
    process.exit(2);
  }
  const report = buildReport({
    rows: readJson(args.rows),
    agents: args.agents ? readJson(args.agents) : [],
    owner: args.owner ? readJson(args.owner) : [],
    from: args.from,
    to: args.to,
    label: args.label,
    killCheckTarget: args["kill-check-target"],
    killCheckLabel: args["kill-check-label"],
  });
  process.stdout.write(`${args.json ? JSON.stringify(report, null, 2) : toMarkdown(report)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));

// classify, repeatsOf, toAgent, toOwner and toRow are exported only so
// test/search-rules.test.mjs can check each session's label and reason.
export {
  buildReport,
  classify,
  foundOf,
  isSearch,
  isTextless,
  isProbeQuery,
  isUnmistakableProbe,
  parseTime,
  readJson,
  repeatsOf,
  sessionsOf,
  toAgent,
  toMarkdown,
  toOwner,
  toRow,
};
