#!/usr/bin/env node
// Weekly found / not found report for hosted searches (mcp.nodewright.com/mcp).
//
// Reads Analytics Engine rows that someone with Account Analytics: Read already
// pulled (docs/search-report.md has the SQL), tags each search_servers call as
// bot, owner, likely human or unsure, and as found or not found, and prints a
// short Markdown report. It makes no network calls and writes nothing.
//
// The output holds real search text: keep it private. Do not commit it.
//
// Usage:
//   node scripts/search-report.mjs --rows rows.json --from 2026-12-07T07:00:00Z --to 2026-12-14T07:00:00Z \
//     [--agents agents.json] [--owner owner.json] [--label "Dec 7 to 13 (Denver)"] [--json]
//
// rows.json   Analytics Engine SQL output (FORMAT JSON), the whole response or
//             its data array. Columns: timestamp, blob1 (or tool), blob2 (or
//             query), blob3 (or status), double1 (or results), double5 (or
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
const KILL_CHECK_HUMAN_SEARCHES = 200;
const TOP_EMPTY = 10;

// Queries that health checkers and directory bots send. Real people do not
// search a registry for these.
const PROBE_QUERIES = new Set(["test", "testing", "hello", "hello world", "ping", "example", "foo", "bar", "foobar", "asdf"]);
const BOT_UA = /bot|probe|crawler|spider|indexer|scanner|monitor|census|check|verify|uptime|\+https?:\/\//i;
const BROWSER_UA = /Mozilla\/5\.0 .*(Firefox|Chrome|Safari|Edg)\//;
const HOSTED_AGENT_UA = /^(Google|opencode|coda-agent-runtime|claude-user|ChatGPT-User|Claude-User)\b/i;

// Analytics Engine stores timestamps as "YYYY-MM-DD HH:MM:SS" in UTC.
function parseTime(value) {
  if (value instanceof Date) return value.getTime();
  const text = String(value ?? "").trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(" ", "T")}Z` : text;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Bad timestamp: ${text}`);
  return ms;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toRow(raw) {
  return {
    time: parseTime(raw.timestamp),
    tool: String(raw.tool ?? raw.blob1 ?? ""),
    query: String(raw.query ?? raw.blob2 ?? ""),
    status: String(raw.status ?? raw.blob3 ?? ""),
    results: num(raw.results ?? raw.double1),
    tier: num(raw.tier ?? raw.double5),
    weight: Math.max(1, num(raw.si ?? raw._sample_interval, 1)),
  };
}

function isSearch(row) {
  return row.tool === "search_servers" && row.status !== "input_error" && row.query !== "";
}

// Nonsense: no vowel at all, or an obvious "does not exist" canary.
function isProbeQuery(query) {
  const q = query.trim().toLowerCase();
  if (PROBE_QUERIES.has(q)) return true;
  if (/no-such|does-not-exist|zzz|qqq|xxx/.test(q)) return true;
  return q.length >= 4 && !/[aeiouy]/.test(q.replace(/[^a-z]/g, "")) && /[a-z]/.test(q);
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

// Zone requests in the same second as a logged tool call (or up to 2 s before
// it, for the CORS preflight). Other clients hit /mcp all the time, so a wider
// window would pick up probes that had nothing to do with this session.
function agentsFor(session, agents) {
  return agents.filter((a) => session.rows.some((r) => a.time >= r.time - 2_000 && a.time <= r.time + 1_000));
}

function classifyByAgents(found) {
  if (found.length === 0) return null;
  const preflightUAs = new Set(found.filter((a) => a.method === "OPTIONS" || a.preflight).map((a) => a.userAgent));
  const posts = found.filter((a) => a.method !== "OPTIONS");
  if (posts.some((a) => BROWSER_UA.test(a.userAgent) && preflightUAs.has(a.userAgent))) {
    return { label: "human", why: "browser with CORS preflight" };
  }
  if (posts.some((a) => HOSTED_AGENT_UA.test(a.userAgent))) return { label: "human", why: "hosted agent driven by a person" };
  if (posts.length > 0 && posts.every((a) => BOT_UA.test(a.userAgent))) return { label: "bot", why: "bot or probe user agent" };
  return null;
}

// repeatedQueries: queries seen 3+ times in the week with nothing else in
// their sessions (scheduled probes).
function classifyByRows(session, repeatedQueries) {
  const rows = session.rows;
  const searches = rows.filter(isSearch);
  const realQueries = new Set(searches.map((r) => r.query).filter((q) => !isProbeQuery(q)));
  if (searches.some((r) => isProbeQuery(r.query))) return { label: "bot", why: "probe query" };
  const byArg = new Map();
  for (const r of rows) {
    if (!r.query) continue;
    const list = byArg.get(r.query) ?? [];
    list.push(r);
    byArg.set(r.query, list);
  }
  for (const list of byArg.values()) {
    const tools = new Set(list.map((r) => r.tool));
    if (tools.size >= 3 && list.at(-1).time - list[0].time <= SWEEP_WINDOW_MS) return { label: "bot", why: "same argument sent to 3+ tools" };
  }
  if (rows.every((r) => r.tool === "list_servers")) return { label: "bot", why: "lone list_servers" };
  if (rows.every((r) => !isSearch(r))) return { label: "bot", why: "no valid search" };
  if (realQueries.size === 1 && repeatedQueries.has([...realQueries][0]) && searches.length === rows.length) {
    return { label: "bot", why: "same query on a schedule" };
  }
  const followUp = rows.some((r) => r.tool !== "search_servers" && r.tool !== "list_servers" && r.query.includes("/"));
  if (realQueries.size >= 2) return { label: "human", why: "2+ different real queries" };
  if (followUp && realQueries.size >= 1) return { label: "human", why: "opened a result it was shown" };
  return { label: "unsure", why: "single query, no follow-up" };
}

function classify(session, { owner, agents, repeatedQueries }) {
  if (owner.some((w) => session.start <= w.to && session.end >= w.from)) return { label: "owner", why: "on the owner list" };
  const byAgent = classifyByAgents(agentsFor(session, agents));
  if (byAgent?.label === "bot") return byAgent;
  const byRows = classifyByRows(session, repeatedQueries);
  if (byRows.label === "bot") return byRows;
  return byAgent ?? byRows;
}

function buildReport({ rows: rawRows, from, to, agents: rawAgents = [], owner: rawOwner = [], label }) {
  const fromMs = parseTime(from);
  const toMs = parseTime(to);
  const rows = rawRows.map(toRow).filter((r) => r.time >= fromMs && r.time < toMs);
  const agents = rawAgents.map((a) => ({
    time: parseTime(a.timestamp ?? a.datetime),
    userAgent: String(a.userAgent ?? ""),
    method: String(a.method ?? a.clientRequestHTTPMethodName ?? "POST").toUpperCase(),
    preflight: a.preflight === true,
  }));
  const owner = rawOwner.map((w) => ({ from: parseTime(w.from), to: parseTime(w.to) }));

  const counts = new Map();
  for (const r of rows.filter(isSearch)) counts.set(r.query, (counts.get(r.query) ?? 0) + r.weight);
  const sessions = sessionsOf(rows);
  const queriesBySession = sessions.map((s) => new Set(s.rows.filter(isSearch).map((r) => r.query)));
  const repeatedQueries = new Set(
    [...counts].filter(([q, n]) => n >= 3 && queriesBySession.every((set) => !set.has(q) || set.size === 1)).map(([q]) => q),
  );

  const tagged = [];
  let humanSessions = 0;
  sessions.forEach((session, i) => {
    const who = classify(session, { owner, agents, repeatedQueries });
    if (who.label === "human" && queriesBySession[i].size > 0) humanSessions += 1;
    for (const row of session.rows) tagged.push({ ...row, who: who.label, why: who.why, ...foundOf(row) });
  });

  const sum = (list) => list.reduce((n, r) => n + r.weight, 0);
  const searches = tagged.filter(isSearch);
  const by = (who) => searches.filter((r) => r.who === who);
  const people = searches.filter((r) => r.who === "human" || r.who === "unsure");
  const empty = new Map();
  for (const r of people.filter((r) => !r.found)) empty.set(r.query, (empty.get(r.query) ?? 0) + r.weight);
  const topEmpty = [...empty].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_EMPTY);
  const firstRow = rows.length ? Math.min(...rows.map((r) => r.time)) : null;

  return {
    label: label ?? `${new Date(fromMs).toISOString()} to ${new Date(toMs).toISOString()}`,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    firstLoggedCall: firstRow === null ? null : new Date(firstRow).toISOString(),
    toolCalls: sum(tagged),
    malformedSearchCalls: sum(tagged.filter((r) => r.tool === "search_servers" && !isSearch(r))),
    searches: sum(searches),
    bot: sum(by("bot")),
    owner: sum(by("owner")),
    human: sum(by("human")),
    unsure: sum(by("unsure")),
    humanFound: sum(by("human").filter((r) => r.found)),
    humanNotFound: sum(by("human").filter((r) => !r.found)),
    unsureFound: sum(by("unsure").filter((r) => r.found)),
    unsureNotFound: sum(by("unsure").filter((r) => !r.found)),
    unverifiedFound: sum(people.filter((r) => r.found && !r.verified)),
    topEmpty,
    humanSessions,
    killCheck: { needed: KILL_CHECK_HUMAN_SEARCHES, onTrack: sum(by("human")) >= KILL_CHECK_HUMAN_SEARCHES },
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
  if (r.unverifiedFound > 0) lines.push(`- ${r.unverifiedFound} "found" are unverified (logged before the match tier existed; means "returned something")`);
  if (r.firstLoggedCall && r.firstLoggedCall > r.from) lines.push(`- Logs start ${r.firstLoggedCall}, after the week began, so this week is partial`);
  lines.push("", `Top ${TOP_EMPTY} empty searches (likely human or unsure):`);
  if (r.topEmpty.length === 0) lines.push("- none");
  for (const [q, n] of r.topEmpty) lines.push(`- ${q} (${n})`);
  lines.push("", `Kill check: ${r.human} likely-human searches vs ${r.killCheck.needed} a week needed by Mar 1, 2027 (${r.killCheck.onTrack ? "on track" : "not on track"})`);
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

function readJson(path) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args.rows || !args.from || !args.to) {
    process.stderr.write("Usage: node scripts/search-report.mjs --rows rows.json --from ISO --to ISO [--agents f] [--owner f] [--label text] [--json]\n");
    process.exit(2);
  }
  const report = buildReport({
    rows: readJson(args.rows),
    agents: args.agents ? readJson(args.agents) : [],
    owner: args.owner ? readJson(args.owner) : [],
    from: args.from,
    to: args.to,
    label: args.label,
  });
  process.stdout.write(`${args.json ? JSON.stringify(report, null, 2) : toMarkdown(report)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));

export { buildReport, foundOf, isProbeQuery, sessionsOf, toMarkdown };
