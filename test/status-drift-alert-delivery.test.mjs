// Team Drift Alerts batching (status/src/alerts.mjs) on the in-memory D1
// look-alike. Slack is a mocked fetch; no test reaches the network.
// Destinations in this file are made-up example values.

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_MESSAGES_PER_TEAM_PER_DAY,
  UNSUBSCRIBE_PLACEHOLDER,
  alertsSendingEnabled,
  buildMessage,
  decryptDestination,
  encryptDestination,
  isSlackWebhookUrl,
  runAlertBatch,
  slackPayload,
} from "../status/src/alerts.mjs";
import { scheduled } from "../status/src/cron.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-29T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const SECRET = "test-only-destination-key-not-real";
const SLACK = "https://hooks.slack.com/services/TEXAMPLE/BEXAMPLE/exampleexampleexample";

function db() {
  return createFakeD1(sqlite);
}

function addServer(d, name, { optedOut = 0 } = {}) {
  d.raw
    .prepare(
      "INSERT INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, ?, ?)",
    )
    .run(name, name.replace(/[^a-z0-9]+/gi, "-"), optedOut, iso(T0 - 72 * HOUR));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)")
    .run(name, "https://" + name.split("/")[0] + ".example.com/mcp", name.split("/")[0] + ".example.com", iso(T0));
  return d.raw.prepare("SELECT id FROM remotes WHERE server_name = ?").get(name).id;
}

async function addTeam(d, { status = "active", channel = "slack", destination = SLACK, verified = true, unsubscribed = false } = {}) {
  const id = Number(
    d.raw.prepare("INSERT INTO alert_teams (status, created_at, claimed_at) VALUES (?, ?, ?)").run(status, iso(T0 - HOUR), iso(T0 - HOUR)).lastInsertRowid,
  );
  if (channel) {
    const enc = await encryptDestination(SECRET, id, destination);
    d.raw
      .prepare("UPDATE alert_teams SET channel = ?, destination_enc = ?, destination_verified_at = ?, unsubscribed_at = ? WHERE id = ?")
      .run(channel, enc, verified ? iso(T0 - HOUR) : null, unsubscribed ? iso(T0) : null, id);
  }
  return id;
}

function watch(d, teamId, server, addedAt = T0 - HOUR) {
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, ?, ?)").run(teamId, server, iso(addedAt));
}

function toolChange(d, remoteId, server, { at, type = "changed", tool = "search", listHash = "a".repeat(64), fields = null }) {
  d.raw
    .prepare(
      "INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, list_hash, fields_json) VALUES (?, ?, ?, '2025-06-18', ?, ?, ?, ?)",
    )
    .run(remoteId, server, iso(at), type, tool, listHash, fields);
}

function transition(d, remoteId, server, { at, from, to, reason = null }) {
  d.raw
    .prepare("INSERT INTO state_transitions (remote_id, server_name, from_state, to_state, changed_at, failure_reason) VALUES (?, ?, ?, ?, ?, ?)")
    .run(remoteId, server, from, to, iso(at), reason);
}

function outbox(d, teamId) {
  return d.raw.prepare("SELECT * FROM alert_outbox WHERE team_id = ? ORDER BY id").all(teamId).map((r) => ({ ...r }));
}

// Records every fetch. Any call is a send.
function recorder(status = 200, headers = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response("ok", { status, headers });
  };
  fn.calls = calls;
  return fn;
}

const on = { ALERTS_SENDING: "on", ALERTS_SECRET_KEY: SECRET };

// Sets cursors to the current end so later inserted events count as new.
async function prime(d, nowMs = T0) {
  await runAlertBatch(d, on, { now: () => nowMs, fetch: recorder() });
}

test("sending switch is off unless ALERTS_SENDING is exactly on", () => {
  for (const env of [undefined, {}, { ALERTS_SENDING: "" }, { ALERTS_SENDING: "off" }, { ALERTS_SENDING: "ON" }, { ALERTS_SENDING: "true" }, { ALERTS_SENDING: "1" }]) {
    assert.equal(alertsSendingEnabled(env), false, JSON.stringify(env));
  }
  assert.equal(alertsSendingEnabled({ ALERTS_SENDING: "on" }), true);
});

test("switch off: cron and batch make no network call and write nothing", { skip }, async () => {
  const d = db();
  const remote = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  toolChange(d, remote, "acme/mcp", { at: T0 + MIN });
  const before = d.raw.prepare("SELECT COUNT(*) AS n FROM meta").get().n;
  for (const env of [{ STATUS_DB: d }, { STATUS_DB: d, ALERTS_SENDING: "off", ALERTS_SECRET_KEY: SECRET }, { STATUS_DB: d, ALERTS_SECRET_KEY: SECRET }]) {
    const fetch = recorder();
    await scheduled({ cron: "* * * * *" }, env, { now: () => T0 + 20 * MIN, fetch, probe: async () => ({ breaker: { tripped: false } }) });
    assert.equal(await runAlertBatch(d, env, { now: () => T0 + 40 * MIN, fetch }), null);
    assert.equal(fetch.calls.length, 0);
  }
  assert.equal(outbox(d, team).length, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM meta").get().n, before);
});

test("first run starts at the newest events and sends no backlog", { skip }, async () => {
  const d = db();
  const remote = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  toolChange(d, remote, "acme/mcp", { at: T0 - 2 * HOUR });
  const fetch = recorder();
  const r = await runAlertBatch(d, on, { now: () => T0, fetch });
  assert.equal(r.initialized, true);
  assert.equal(fetch.calls.length, 0);
  assert.equal(outbox(d, team).length, 0);
});

test("batches run at most once every 15 minutes", { skip }, async () => {
  const d = db();
  const remote = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  toolChange(d, remote, "acme/mcp", { at: T0 + MIN });
  const fetch = recorder();
  const early = await runAlertBatch(d, on, { now: () => T0 + 10 * MIN, fetch });
  assert.equal(early.skipped, "interval");
  assert.equal(fetch.calls.length, 0);
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 1);
  assert.equal(outbox(d, team)[0].status, "sent");
});

test("tool changes and downtime for watched servers become one Slack message", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const b = addServer(d, "beta/mcp");
  const other = addServer(d, "gamma/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  watch(d, team, "beta/mcp");
  await prime(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN, type: "added", tool: "create_issue" });
  toolChange(d, a, "acme/mcp", { at: T0 + 2 * MIN, type: "changed", tool: "search", fields: JSON.stringify({ inputSchema: { hash: "x" } }) });
  transition(d, b, "beta/mcp", { at: T0 + 3 * MIN, from: "degraded", to: "down", reason: "Timeout" });
  toolChange(d, other, "gamma/mcp", { at: T0 + 4 * MIN });
  transition(d, a, "acme/mcp", { at: T0 + 5 * MIN, from: "up", to: "degraded" });
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, SLACK);
  const text = fetch.calls[0].body.text;
  assert.match(text, /Tool added: create_issue on acme\/mcp/);
  assert.match(text, /Tool changed: search \(inputSchema\) on acme\/mcp/);
  assert.match(text, /Down: beta\/mcp \(Timeout\)/);
  assert.doesNotMatch(text, /gamma/);
  assert.doesNotMatch(text, /degraded/);
  assert.ok(JSON.stringify(fetch.calls[0].body).includes(UNSUBSCRIBE_PLACEHOLDER));
  const rows = outbox(d, team);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.status === "sent" && r.batch_id));
});

test("recovery is sent only to a team that got the down alert", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  transition(d, a, "acme/mcp", { at: T0 + MIN, from: "degraded", to: "up" });
  let fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 0, "no recovery without a sent down alert");
  transition(d, a, "acme/mcp", { at: T0 + 16 * MIN, from: "up", to: "down" });
  transition(d, a, "acme/mcp", { at: T0 + 31 * MIN, from: "down", to: "up" });
  fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch });
  await runAlertBatch(d, on, { now: () => T0 + 45 * MIN, fetch });
  const kinds = outbox(d, team).filter((r) => r.status === "sent").map((r) => r.kind);
  assert.deepEqual(kinds, ["down", "recovered"]);
});

test("dedupe: the same event is never queued or sent twice", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  // Rewind the cursor, as a retried or overlapping run could.
  d.raw.prepare("UPDATE meta SET value = ? WHERE key = 'alerts_cursor_tool_changes'").run(JSON.stringify({ t: "", id: 0 }));
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch });
  await runAlertBatch(d, on, { now: () => T0 + 45 * MIN, fetch });
  assert.equal(outbox(d, team).length, 1);
  assert.equal(fetch.calls.length, 1);
});

test("daily cap: at most 20 messages per team per UTC day, the rest wait", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  const fetch = recorder();
  for (let i = 1; i <= 22; i++) {
    toolChange(d, a, "acme/mcp", { at: T0 + i * MIN, tool: "tool_" + i });
    await runAlertBatch(d, on, { now: () => T0 + i * 15 * MIN, fetch });
  }
  assert.equal(MAX_MESSAGES_PER_TEAM_PER_DAY, 20);
  assert.equal(fetch.calls.length, 20);
  assert.equal(outbox(d, team).filter((r) => r.status === "pending").length, 2);
  // Next UTC day the cap resets.
  const nextDay = Date.parse("2026-12-30T00:05:00Z");
  await runAlertBatch(d, on, { now: () => nextDay, fetch });
  assert.equal(fetch.calls.length, 21);
  assert.equal(outbox(d, team).filter((r) => r.status === "pending").length, 0);
});

test("a team can watch at most 10 servers", { skip }, async () => {
  const d = db();
  const team = await addTeam(d);
  for (let i = 0; i < 11; i++) addServer(d, "s" + i + "/mcp");
  for (let i = 0; i < 10; i++) watch(d, team, "s" + i + "/mcp");
  assert.throws(() => watch(d, team, "s10/mcp"), /at most 10 servers/);
  const other = await addTeam(d);
  watch(d, other, "s10/mcp");
});

test("one destination per team, Slack or email only", { skip }, async () => {
  const d = db();
  const team = await addTeam(d);
  assert.throws(() => d.raw.prepare("UPDATE alert_teams SET channel = 'webhook' WHERE id = ?").run(team), /CHECK/);
  assert.throws(() => d.raw.prepare("UPDATE alert_teams SET channel = NULL WHERE id = ?").run(team), /CHECK/);
  const cols = d.raw.prepare("PRAGMA table_info(alert_teams)").all().map((c) => c.name);
  assert.equal(cols.filter((c) => /destination/.test(c) && c !== "destination_verified_at").length, 1);
});

test("destinations are stored encrypted and bound to their team", { skip }, async () => {
  const enc = await encryptDestination(SECRET, 1, SLACK);
  assert.ok(!enc.includes("hooks.slack.com"));
  assert.equal(await decryptDestination(SECRET, 1, enc), SLACK);
  await assert.rejects(() => decryptDestination(SECRET, 2, enc));
  await assert.rejects(() => decryptDestination("another-test-only-key-000", 1, enc));
  const d = db();
  const team = await addTeam(d);
  const stored = d.raw.prepare("SELECT destination_enc FROM alert_teams WHERE id = ?").get(team).destination_enc;
  assert.ok(!stored.includes("hooks.slack.com"));
});

test("Slack payload shape, escaping, and unsubscribe placeholder", () => {
  const msg = buildMessage([{ summary: "Tool added: <a&b> on acme/mcp", event_at: iso(T0) }]);
  const p = slackPayload(msg);
  assert.equal(p.blocks[0].type, "header");
  assert.equal(p.blocks[1].type, "section");
  assert.equal(p.blocks[1].text.type, "mrkdwn");
  assert.ok(p.blocks[1].text.text.includes("&lt;a&amp;b&gt;"));
  assert.ok(p.blocks[2].elements[0].text.includes(UNSUBSCRIBE_PLACEHOLDER));
  assert.equal(typeof p.text, "string");
  const many = buildMessage(Array.from({ length: 25 }, (_, i) => ({ summary: "s" + i, event_at: iso(T0) })));
  assert.equal(many.more, 5);
});

test("Slack webhook URL check accepts only hooks.slack.com service URLs", () => {
  assert.equal(isSlackWebhookUrl(SLACK), true);
  for (const bad of [
    "http://hooks.slack.com/services/T/B/x",
    "https://hooks.slack.com.example.com/services/T/B/x",
    "https://example.com/services/T/B/x",
    "https://hooks.slack.com/other/T/B/x",
    "https://127.0.0.1/services/T/B/x",
    "https://user@hooks.slack.com/services/T/B/x",
  ]) assert.equal(isSlackWebhookUrl(bad), false, bad);
});

test("inactive, unsubscribed, unverified, and opted-out teams or servers get nothing", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const gone = addServer(d, "gone/mcp", { optedOut: 1 });
  const inactive = await addTeam(d, { status: "inactive" });
  const unsub = await addTeam(d, { unsubscribed: true });
  const unverified = await addTeam(d, { verified: false });
  const ok = await addTeam(d);
  for (const t of [inactive, unsub, unverified, ok]) {
    watch(d, t, "acme/mcp");
    watch(d, t, "gone/mcp");
  }
  await prime(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  toolChange(d, gone, "gone/mcp", { at: T0 + 2 * MIN });
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 1);
  assert.equal(outbox(d, ok).filter((r) => r.status === "sent").length, 1);
  assert.equal(outbox(d, inactive).length, 0);
  assert.equal(outbox(d, unsub).length, 0);
});

test("email channel waits for an email deliverer and never calls Slack", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d, { channel: "email", destination: "alerts@example.com" });
  watch(d, team, "acme/mcp");
  await prime(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 0);
  assert.equal(outbox(d, team)[0].status, "pending");
  const emails = [];
  await runAlertBatch(d, on, {
    now: () => T0 + 30 * MIN,
    fetch,
    deliverers: { email: async (dest, message) => { emails.push({ dest, message }); return { ok: true }; } },
  });
  assert.equal(emails.length, 1);
  assert.equal(emails[0].dest, "alerts@example.com");
  assert.equal(fetch.calls.length, 0);
});

test("failed Slack sends retry later; a removed webhook drops the batch", { skip }, async () => {
  const d = db();
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: recorder(500) });
  let row = outbox(d, team)[0];
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.ok(row.next_attempt_at > iso(T0 + 15 * MIN));
  const ok = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch: ok });
  assert.equal(ok.calls.length, 1);
  assert.equal(outbox(d, team)[0].status, "sent");

  toolChange(d, a, "acme/mcp", { at: T0 + 31 * MIN, tool: "other" });
  await runAlertBatch(d, on, { now: () => T0 + 45 * MIN, fetch: recorder(404) });
  row = outbox(d, team).find((r) => r.status !== "sent");
  assert.equal(row.status, "dropped");
  assert.equal(row.last_error, "http_404");
});

test("missing alert tables: batch skips and status checks still run", { skip }, async () => {
  const d = createFakeD1(sqlite);
  d.raw.exec("DROP TABLE alert_outbox; DROP TABLE alert_watches; DROP TABLE alert_teams;");
  const r = await runAlertBatch(d, on, { now: () => T0, fetch: recorder() });
  assert.equal(r.skipped, "schema");
});

// --- Review round 1 fixes ---------------------------------------------------

function bodyRecorder(status, body, headers = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(body, { status, headers });
  };
  fn.calls = calls;
  return fn;
}

async function setupOne(d) {
  const a = addServer(d, "acme/mcp");
  const team = await addTeam(d);
  watch(d, team, "acme/mcp");
  await prime(d);
  return { a, team };
}

test("r1 concurrent runs: one batch claim, one post, and the daily cap holds", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const fetch = recorder();
  const results = await Promise.all([
    runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch }),
    runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch }),
    runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch }),
  ]);
  assert.equal(fetch.calls.length, 1, "only one run posts");
  assert.equal(results.filter((r) => r?.skipped === "interval").length, 2);
  assert.equal(outbox(d, team).filter((r) => r.status === "sent").length, 1);

  // Near the cap: 19 messages already sent today, two overlapping runs.
  const day = Date.parse("2026-12-29T13:00:00Z");
  for (let i = 0; i < 18; i++) {
    d.raw
      .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, kind, event_at, summary, status, queued_at, sent_at, batch_id) VALUES (?, ?, 'acme/mcp', 'tool_changed', ?, 'x', 'sent', ?, ?, ?)")
      .run(team, "seed-" + i, iso(day), iso(day), iso(day), "seed-batch-" + i);
  }
  assert.equal(d.raw.prepare("SELECT COUNT(DISTINCT batch_id) AS n FROM alert_outbox WHERE status = 'sent'").get().n, 19);
  toolChange(d, a, "acme/mcp", { at: day + MIN, tool: "cap_a" });
  const fetch2 = recorder();
  await Promise.all([
    runAlertBatch(d, on, { now: () => day + 15 * MIN, fetch: fetch2 }),
    runAlertBatch(d, on, { now: () => day + 15 * MIN, fetch: fetch2 }),
  ]);
  assert.equal(fetch2.calls.length, 1);
  toolChange(d, a, "acme/mcp", { at: day + 16 * MIN, tool: "cap_b" });
  await Promise.all([
    runAlertBatch(d, on, { now: () => day + 30 * MIN, fetch: fetch2 }),
    runAlertBatch(d, on, { now: () => day + 30 * MIN, fetch: fetch2 }),
  ]);
  assert.equal(fetch2.calls.length, 1, "20th message sent, 21st held");
  assert.equal(d.raw.prepare("SELECT COUNT(DISTINCT batch_id) AS n FROM alert_outbox WHERE team_id = ? AND status = 'sent'").get(team).n, 20);
});

test("r1 row lease: a row already claimed by another run is not delivered again", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  // Queue the event without delivering: make the destination undecryptable for one run.
  await runAlertBatch(d, { ALERTS_SENDING: "on" }, { now: () => T0 + 15 * MIN, fetch: recorder() });
  assert.equal(outbox(d, team)[0].status, "pending");
  d.raw.prepare("UPDATE alert_outbox SET status = 'sending', claim_id = 'other-run', claimed_at = ? WHERE team_id = ?").run(iso(T0 + 29 * MIN), team);
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch });
  assert.equal(fetch.calls.length, 0, "claimed rows are left to the run that claimed them");
  // An expired claim is released and then delivered.
  await runAlertBatch(d, on, { now: () => T0 + 45 * MIN, fetch });
  assert.equal(fetch.calls.length, 1);
  assert.equal(outbox(d, team)[0].status, "sent");
});

test("r1 Slack success needs 2xx and body ok", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: bodyRecorder(200, '{"ok":false,"error":"invalid_token"}') });
  const row = outbox(d, team)[0];
  assert.equal(row.status, "pending");
  assert.equal(row.last_error, "soft_error");
  assert.equal(row.attempts, 1);
});

test("r1 Slack 429 with Retry-After waits that long, then sends", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: bodyRecorder(429, "rate_limited", { "retry-after": "3600" }) });
  let row = outbox(d, team)[0];
  assert.equal(row.status, "pending");
  assert.equal(row.last_error, "http_429");
  assert.equal(row.next_attempt_at, iso(T0 + 15 * MIN + HOUR));
  const early = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 45 * MIN, fetch: early });
  assert.equal(early.calls.length, 0, "team backoff holds");
  const later = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 75 * MIN, fetch: later });
  assert.equal(later.calls.length, 1);
  assert.equal(outbox(d, team)[0].status, "sent");
});

test("r1 Slack 502 is retried", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: bodyRecorder(502, "bad gateway") });
  const row = outbox(d, team)[0];
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, "http_502");
});

test("r1 Slack 410 drops the batch as permanent", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: bodyRecorder(410, "channel_is_archived") });
  const row = outbox(d, team)[0];
  assert.equal(row.status, "dropped");
  assert.equal(row.last_error, "http_410");
});

test("r1 Slack retries stop after 4 attempts", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const fetch = bodyRecorder(503, "unavailable");
  for (let i = 1; i <= 6; i++) await runAlertBatch(d, on, { now: () => T0 + i * 7 * HOUR, fetch });
  const row = outbox(d, team)[0];
  assert.equal(fetch.calls.length, 4);
  assert.equal(row.status, "dropped");
  assert.equal(row.attempts, 4);
});

test("r1 moving a watch onto a team with 10 servers is rejected", { skip }, async () => {
  const d = db();
  const full = await addTeam(d);
  const other = await addTeam(d);
  for (let i = 0; i < 11; i++) addServer(d, "s" + i + "/mcp");
  for (let i = 0; i < 10; i++) watch(d, full, "s" + i + "/mcp");
  watch(d, other, "s10/mcp");
  assert.throws(() => d.raw.prepare("UPDATE alert_watches SET team_id = ? WHERE team_id = ?").run(full, other), /at most 10 servers/);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_watches WHERE team_id = ?").get(full).n, 10);
});

test("r1 no false Back up after an outage already closed", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  const fetch = recorder();
  transition(d, a, "acme/mcp", { at: T0 + MIN, from: "up", to: "down" });
  transition(d, a, "acme/mcp", { at: T0 + 16 * MIN, from: "down", to: "up" });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch });
  assert.deepEqual(outbox(d, team).filter((r) => r.status === "sent").map((r) => r.kind), ["down", "recovered"]);
  const day5 = T0 + 4 * 24 * HOUR;
  transition(d, a, "acme/mcp", { at: day5, from: "degraded", to: "up" });
  const before = fetch.calls.length;
  await runAlertBatch(d, on, { now: () => day5 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, before, "no Back up without a new down");
  assert.equal(outbox(d, team).filter((r) => r.kind === "recovered").length, 1);
});

test("r1 Slack sections stay within 3,000 characters with 20 long lines", async () => {
  const { slackSections, SLACK_SECTION_MAX } = await import("../status/src/alerts.mjs");
  const long = (i) => "Tool changed: " + ("tool_" + i + "_").repeat(40) + " on " + ("server-" + i + "-").repeat(30) + "&<>";
  const rows = Array.from({ length: 20 }, (_, i) => ({ summary: long(i), event_at: iso(T0) }));
  const message = buildMessage(rows);
  const sections = slackSections(message);
  for (const text of sections) assert.ok(text.length <= SLACK_SECTION_MAX, "section length " + text.length);
  const payload = slackPayload(message);
  for (const block of payload.blocks.filter((b) => b.type === "section")) {
    assert.ok(block.text.text.length <= 3000);
    assert.ok(!/[<>]/.test(block.text.text.replace(/&(amp|lt|gt);/g, "")), "escaped");
  }
  const all = sections.join("\n");
  const shownCount = all.split("\n").filter((l) => l.startsWith("• Tool")).length;
  const moreMatch = all.match(/and (\d+) more/);
  assert.equal(shownCount + (moreMatch ? Number(moreMatch[1]) : 0), 20, "every line is shown or counted");
  const huge = slackSections({ lines: Array.from({ length: 20 }, () => "&".repeat(5000)), more: 0 });
  for (const text of huge) assert.ok(text.length <= 3000);
});

test("r1 mixed-age retry counts attempts per row", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN, tool: "old" });
  for (let i = 0; i < 3; i++) {
    await runAlertBatch(d, on, { now: () => T0 + (15 + i * 7 * 60) * MIN, fetch: bodyRecorder(502, "bad gateway") });
  }
  const old = outbox(d, team).find((r) => r.summary.includes("old"));
  assert.equal(old.attempts, 3);
  const t = T0 + (15 + 3 * 7 * 60) * MIN;
  toolChange(d, a, "acme/mcp", { at: t - MIN, tool: "fresh" });
  await runAlertBatch(d, on, { now: () => t, fetch: bodyRecorder(502, "bad gateway") });
  const rows = outbox(d, team);
  const fresh = rows.find((r) => r.summary.includes("fresh"));
  assert.equal(fresh.attempts, 1, "new row counts its own attempt");
  assert.equal(fresh.status, "pending");
  assert.equal(rows.find((r) => r.summary.includes("old")).status, "dropped");
});

test("r1 tool change with a reused id after an opt-out purge is still queued", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 - 30 * MIN, tool: "one" });
  toolChange(d, a, "acme/mcp", { at: T0 - 20 * MIN, tool: "two" });
  // Move the cursor past them.
  d.raw.prepare("UPDATE meta SET value = ? WHERE key = 'alerts_cursor_tool_changes'").run(
    JSON.stringify({ t: iso(T0 - 20 * MIN), id: d.raw.prepare("SELECT MAX(id) AS m FROM tool_changes").get().m }),
  );
  const maxId = d.raw.prepare("SELECT MAX(id) AS m FROM tool_changes").get().m;
  d.raw.prepare("DELETE FROM tool_changes WHERE id >= ?").run(maxId - 1);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN, tool: "after_purge" });
  const reused = d.raw.prepare("SELECT id FROM tool_changes WHERE tool_name = 'after_purge'").get().id;
  assert.ok(reused <= maxId, "id was reused");
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(fetch.calls.length, 1);
  assert.match(fetch.calls[0].body.text, /after_purge/);
});

test("r1 pending rows older than 48 hours are dropped, and unwatched rows are dropped", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, { ALERTS_SENDING: "on" }, { now: () => T0 + 15 * MIN, fetch: recorder() });
  assert.equal(outbox(d, team)[0].status, "pending");
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN + 49 * HOUR, fetch });
  assert.equal(fetch.calls.length, 0);
  assert.equal(outbox(d, team)[0].status, "dropped");

  const d2 = db();
  const s2 = await setupOne(d2);
  toolChange(d2, s2.a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d2, { ALERTS_SENDING: "on" }, { now: () => T0 + 15 * MIN, fetch: recorder() });
  d2.raw.prepare("DELETE FROM alert_watches WHERE team_id = ?").run(s2.team);
  const fetch2 = recorder();
  await runAlertBatch(d2, on, { now: () => T0 + 30 * MIN, fetch: fetch2 });
  assert.equal(fetch2.calls.length, 0);
  assert.equal(outbox(d2, s2.team)[0].status, "dropped");

  const d3 = db();
  const s3 = await setupOne(d3);
  toolChange(d3, s3.a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d3, { ALERTS_SENDING: "on" }, { now: () => T0 + 15 * MIN, fetch: recorder() });
  d3.raw.prepare("UPDATE alert_teams SET unsubscribed_at = ? WHERE id = ?").run(iso(T0 + 20 * MIN), s3.team);
  const fetch3 = recorder();
  await runAlertBatch(d3, on, { now: () => T0 + 30 * MIN, fetch: fetch3 });
  assert.equal(fetch3.calls.length, 0);
  assert.equal(outbox(d3, s3.team)[0].status, "dropped");
});

test("r1 decrypt failures are counted separately", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const r = await runAlertBatch(d, { ALERTS_SENDING: "on", ALERTS_SECRET_KEY: "different-test-only-key-00" }, { now: () => T0 + 15 * MIN, fetch: recorder() });
  assert.equal(r.decrypt_errors, 1);
  assert.equal(r.skipped, 0);
  assert.equal(outbox(d, team)[0].status, "pending");
});

test("r1 row lease: overlapping forced runs deliver each row once", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const slow = async (url, init) => {
    calls.push(String(url));
    await gate;
    return new Response("ok", { status: 200 });
  };
  const first = runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: slow, force: true });
  // Let the first run reach its Slack post before the second run starts.
  for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  const second = runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: slow, force: true });
  await new Promise((r) => setTimeout(r, 30));
  release();
  await Promise.all([first, second]);
  assert.equal(calls.length, 1, "the second run does not post a row the first run claimed");
  assert.equal(outbox(d, team).filter((r) => r.status === "sent").length, 1);
});

test("r2 in-flight sending rows count toward the 20 per day cap", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  const day = T0 + 15 * MIN;
  for (let i = 0; i < 19; i++) {
    d.raw
      .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, queued_at, sent_at, batch_id) VALUES (?, ?, 'acme/mcp', ?, 'tool_changed', ?, 'x', 'sent', ?, ?, ?)")
      .run(team, "sent-" + i, a, iso(day), iso(day), iso(day), "batch-" + i);
  }
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, queued_at, claimed_at, claim_id) VALUES (?, 'inflight', 'acme/mcp', ?, 'tool_changed', ?, 'x', 'sending', ?, ?, 'claim-inflight')")
    .run(team, a, iso(day), iso(day), iso(day + 14 * MIN));
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, queued_at) VALUES (?, 'waiting', 'acme/mcp', ?, 'tool_changed', ?, 'x', 'pending', ?)")
    .run(team, a, iso(day), iso(day));
  const fetch = recorder();
  const result = await runAlertBatch(d, on, { now: () => day + 15 * MIN, fetch, force: true });
  assert.equal(fetch.calls.length, 0, "19 sent + 1 sending + 1 pending sends nothing");
  assert.equal(result.capped, 1);
  assert.equal(outbox(d, team).find((r) => r.event_key === "waiting").status, "pending");
});

test("r2 host opt-out drops pending alerts and stops new ones", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  await runAlertBatch(d, on, { now: () => T0 + 2 * MIN, fetch: bodyRecorder(503, "unavailable"), force: true });
  assert.equal(outbox(d, team).filter((r) => r.status === "pending").length, 1);
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES (?, ?)").run("example.com", iso(T0));
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  assert.equal(fetch.calls.length, 0, "pending alert for an opted-out host is not sent");
  assert.equal(outbox(d, team)[0].status, "dropped");
  toolChange(d, a, "acme/mcp", { at: T0 + 16 * MIN, tool: "later" });
  transition(d, a, "acme/mcp", { at: T0 + 17 * MIN, from: "up", to: "down" });
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch, force: true });
  assert.equal(outbox(d, team).length, 1, "new events for an opted-out host are not queued");
  assert.equal(fetch.calls.length, 0);
});

test("r2 batch slot stays held when the next clock is 1ms behind", { skip }, async () => {
  const d = db();
  await setupOne(d);
  const t1 = T0 + 15 * MIN;
  const first = await runAlertBatch(d, on, { now: () => t1, fetch: recorder() });
  assert.notEqual(first.skipped, "interval");
  const second = await runAlertBatch(d, on, { now: () => t1 - 1, fetch: recorder() });
  assert.deepEqual(second, { skipped: "interval" });
});

test("r2 stale lease release counts an attempt and drops at 4", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  const stale = iso(T0 - HOUR);
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, attempts, queued_at, claimed_at, claim_id) VALUES (?, 'crash', 'acme/mcp', ?, 'tool_changed', ?, 'x', 'sending', 3, ?, ?, 'dead-claim')")
    .run(team, a, iso(T0), iso(T0), stale);
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  const row = outbox(d, team).find((r) => r.event_key === "crash");
  assert.equal(row.attempts, 4);
  assert.equal(row.status, "dropped");
  assert.equal(fetch.calls.length, 0);
});

test("r2 dropping a down alert at attempt 4 also drops its Back up", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, attempts, queued_at) VALUES (?, 'down-1', 'acme/mcp', ?, 'down', ?, 'down', 'pending', 3, ?)")
    .run(team, a, iso(T0 + MIN), iso(T0 + MIN));
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, remote_id, kind, event_at, summary, status, attempts, queued_at) VALUES (?, 'up-1', 'acme/mcp', ?, 'recovered', ?, 'Back up', 'pending', 0, ?)")
    .run(team, a, iso(T0 + 2 * MIN), iso(T0 + 2 * MIN));
  const fetch = bodyRecorder(503, "unavailable");
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  const rows = Object.fromEntries(outbox(d, team).map((r) => [r.event_key, r]));
  assert.equal(rows["down-1"].status, "dropped");
  assert.equal(rows["up-1"].status, "dropped", "Back up is not left pending after its down alert dropped");
  const later = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 8 * HOUR, fetch: later, force: true });
  assert.equal(later.calls.length, 0);
});

test("r2 Slack line clip happens before escaping", async () => {
  const { slackSections } = await import("../status/src/alerts.mjs");
  const sections = slackSections({ title: "t", lines: ["&".repeat(400)], more: 0 });
  const text = sections.join("\n");
  assert.equal(text.includes("&am...") || /&a?\.\.\./.test(text), false, text.slice(-20));
  assert.match(text, /(&amp;)+\.\.\./);
});

test("r2 non-2xx Slack responses cancel the body", { skip }, async () => {
  const d = db();
  const { a } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  let cancelled = 0;
  const fetch = async () => ({
    status: 503,
    headers: { get: () => null },
    body: { cancel: async () => { cancelled++; } },
  });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  assert.equal(cancelled, 1);
});

test("r2 claim skips a team unsubscribed after it was selected", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  toolChange(d, a, "acme/mcp", { at: T0 + MIN });
  const orig = d.prepare.bind(d);
  d.prepare = (sql) => {
    if (String(sql).includes("SET status = 'sending'")) {
      d.raw.prepare("UPDATE alert_teams SET unsubscribed_at = ? WHERE id = ?").run(iso(T0 + 15 * MIN), team);
    }
    return orig(sql);
  };
  const fetch = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  assert.equal(fetch.calls.length, 0, "unsubscribed team is not claimed");
});

test("r2 host opt-out also blocks a Back up alert", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  const fetch = recorder();
  transition(d, a, "acme/mcp", { at: T0 + MIN, from: "up", to: "down" });
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch });
  assert.equal(outbox(d, team).filter((r) => r.kind === "down" && r.status === "sent").length, 1);
  d.raw.prepare("INSERT INTO optouts (host, added_at) VALUES (?, ?)").run("acme.example.com", iso(T0));
  transition(d, a, "acme/mcp", { at: T0 + 16 * MIN, from: "down", to: "up" });
  const before = fetch.calls.length;
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch });
  assert.equal(outbox(d, team).filter((r) => r.kind === "recovered").length, 0, "no Back up queued for an opted-out host");
  assert.equal(fetch.calls.length, before);
});

test("r2 same-timestamp tool changes are read in bounded pages", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  const at = T0 + MIN;
  for (let i = 0; i < 1100; i++) toolChange(d, a, "acme/mcp", { at, tool: "t" + i });
  const fetch = bodyRecorder(503, "unavailable");
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch, force: true });
  const first = outbox(d, team).length;
  assert.ok(first <= 1000, "one run reads at most two pages of 500, got " + first);
  assert.ok(first >= 500, "one run still reads a full page, got " + first);
  await runAlertBatch(d, on, { now: () => T0 + 30 * MIN, fetch, force: true });
  assert.equal(outbox(d, team).length, 1100, "later runs finish the same timestamp");
});

test("r3 Back up is sent when an earlier down was sent and a later down was dropped", { skip }, async () => {
  const d = db();
  const { a, team } = await setupOne(d);
  transition(d, a, "acme/mcp", { at: T0 + MIN, from: "up", to: "down" });
  const first = recorder();
  await runAlertBatch(d, on, { now: () => T0 + 15 * MIN, fetch: first });
  assert.equal(first.calls.length, 1);

  transition(d, a, "acme/mcp", { at: T0 + 16 * MIN, from: "degraded", to: "down" });
  const failing = bodyRecorder(503, "unavailable");
  for (let i = 1; i <= 4; i++) {
    await runAlertBatch(d, on, { now: () => T0 + 15 * MIN + i * 7 * HOUR, fetch: failing, force: true });
  }
  assert.equal(failing.calls.length, 4);
  assert.deepEqual(outbox(d, team).map((r) => [r.kind, r.status]), [["down", "sent"], ["down", "dropped"]]);
  assert.equal(outbox(d, team)[1].attempts, 4);

  const end = T0 + 15 * MIN + 28 * HOUR;
  transition(d, a, "acme/mcp", { at: end + MIN, from: "down", to: "up" });
  const final = recorder();
  await runAlertBatch(d, on, { now: () => end + 15 * MIN, fetch: final, force: true });
  const recovery = outbox(d, team).find((r) => r.kind === "recovered");
  assert.equal(recovery.status, "sent");
  assert.equal(final.calls.length, 1);
  assert.match(JSON.stringify(final.calls[0].body), /Back up: acme\/mcp/);
});
