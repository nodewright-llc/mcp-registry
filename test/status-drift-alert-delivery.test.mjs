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
    d.raw.prepare("INSERT INTO alert_teams (status, created_at) VALUES (?, ?)").run(status, iso(T0 - HOUR)).lastInsertRowid,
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
  d.raw.prepare("UPDATE meta SET value = '0' WHERE key = 'alerts_cursor_tool_changes'").run();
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
