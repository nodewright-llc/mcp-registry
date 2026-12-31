import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { encryptDestination, runAlertBatch } from "../status/src/alerts.mjs";
import { DRIFT_ALERTS_PRICE_ID, DRIFT_ALERTS_PRODUCT_ID, sha256Hex } from "../status/src/alerts-setup.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { withCleanPayment } from "./fixtures/stripe-mock.mjs";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  // Skipped on Node < 22 where node:sqlite is absent.
}

const skip = !DatabaseSync ? "node:sqlite unavailable on this Node version" : false;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(ROOT, "status", "migrations");
const ORIGIN = "https://mcp.nodewright.com";
const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const T0 = Date.UTC(2026, 11, 29, 18, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const SLACK = "https://hooks.slack.com/services/T000/B000/XXXXXXXX";

function db() {
  const s = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
    s.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
  }
  const prep = (sql) => {
    let args = [];
    const st = {
      sql,
      bind(...v) {
        args = v.map((x) => (x === undefined ? null : x));
        return st;
      },
      async first() {
        return s.prepare(sql).get(...args) ?? null;
      },
      async all() {
        return { results: s.prepare(sql).all(...args) };
      },
      async run() {
        const r = s.prepare(sql).run(...args);
        return { meta: { changes: Number(r.changes) } };
      },
    };
    return st;
  };
  return {
    raw: s,
    prepare: prep,
    async batch(stmts) {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
  };
}

// Runs hook(sql) right before the first statement whose SQL matches pattern.
function beforeStatement(d, pattern, hook) {
  const orig = d.prepare;
  let done = false;
  d.prepare = (sql) => {
    const st = orig.call(d, sql);
    if (!done && pattern.test(sql)) {
      const run = st.run;
      st.run = async () => {
        done = true;
        await hook();
        return run.call(st);
      };
    }
    return st;
  };
}

function env(d, extra = {}) {
  return {
    STATUS_DB: d,
    STRIPE_WEBHOOK_SECRET: "whsec_r2_test",
    STRIPE_ALERTS_API_KEY: "rk_live_r2_test",
    ALERTS_SECRET_KEY: SECRET,
    ALERTS_SENDING: "on",
    ...extra,
  };
}

function form(pathname, fields, headers = {}) {
  return new Request(ORIGIN + pathname, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers },
  });
}

function paidSession() {
  return {
    id: "cs_live_r2test123456",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    customer_details: { email: "payer@example.com" },
    livemode: true,
    created: Math.floor(T0 / 1000),
    customer: "cus_r2_1",
    subscription: {
      id: "sub_r2_1",
      status: "active",
      livemode: true,
      customer: "cus_r2_1",
      items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
    },
    line_items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
  };
}

const stripeFetch = withCleanPayment(async (url) => Response.json(String(url).includes("/subscriptions/") ? paidSession().subscription : paidSession()));

async function claimedManageToken(d) {
  const post = await handleStatusRequest(form("/status/alerts/claim", { session_id: paidSession().id, email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch });
  const cookie = (post.headers.get("set-cookie") ?? "").split(";")[0];
  const claimed = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 });
  const html = await claimed.text();
  return { manage: html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1], html };
}

function seedServer(d, name = "com.example/alpha") {
  d.raw.prepare("INSERT OR IGNORE INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, 0, ?)").run(name, name.replace("/", "-"), iso(T0 - 2 * HOUR));
  d.raw
    .prepare("INSERT OR IGNORE INTO remotes (server_name, url, transport, host, state, next_check_at) VALUES (?, ?, 'streamable-http', 'alpha.example', 'up', ?)")
    .run(name, "https://alpha.example/mcp", iso(T0));
  return d.raw.prepare("SELECT id FROM remotes WHERE server_name = ? LIMIT 1").get(name).id;
}

async function seedTeam(d, { channel = "email", dest = "team@example.com", unsub = "u".repeat(43), unsubEnc = true } = {}) {
  const id = Number(
    d.raw
      .prepare("INSERT INTO alert_teams (status, created_at, claimed_at, destination_verified_at, unsubscribe_token_hash) VALUES ('active', ?, ?, ?, ?)")
      .run(iso(T0 - HOUR), iso(T0 - HOUR), iso(T0 - HOUR), unsub ? await sha256Hex(unsub) : null).lastInsertRowid,
  );
  const enc = await encryptDestination(SECRET, id, dest);
  const encUnsub = unsub && unsubEnc ? await encryptDestination(SECRET, id + ":unsub", unsub) : null;
  d.raw.prepare("UPDATE alert_teams SET channel = ?, destination_enc = ?, unsubscribe_token_enc = ? WHERE id = ?").run(channel, enc, encUnsub, id);
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(id, iso(T0 - HOUR));
  return { id, enc };
}

function queueRow(d, teamId, remoteId) {
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at, status) VALUES (?, 'com.example/alpha', ?, ?, 'tool_added', 'Tool added: ping', ?, ?, 'pending')")
    .run(teamId, remoteId, "ev:" + teamId + ":" + Math.random(), iso(T0 - MIN), iso(T0 - MIN));
}

async function slackResponds(status, body) {
  const d = db();
  const remoteId = seedServer(d);
  const t = await seedTeam(d, { channel: "slack", dest: SLACK });
  queueRow(d, t.id, remoteId);
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response(body, { status });
  };
  await runAlertBatch(d, env(d), { now: () => T0, force: true, fetch: fetchImpl });
  const team = d.raw.prepare("SELECT paused_at FROM alert_teams WHERE id = ?").get(t.id);
  const row = d.raw.prepare("SELECT status FROM alert_outbox WHERE team_id = ?").get(t.id);
  return { paused: team.paused_at !== null, rowStatus: row.status, calls };
}

// --- r2-1: Slack pauses only on dead webhook responses ---
test("r2-1: Slack pauses only on dead webhook responses; other 4xx drop or halt without pausing", { skip }, async () => {
  for (const [status, body] of [
    [404, "no_service"],
    [410, "channel_is_archived"],
    [403, "action_prohibited"],
    [404, "invalid_token"],
    [404, "no_team"],
    [410, "no_active_hooks"],
    [404, "team_disabled"],
  ]) {
    const r = await slackResponds(status, body);
    assert.equal(r.paused, true, status + " " + body + " is a dead webhook and must pause");
  }
  for (const [status, body] of [
    [400, "invalid_payload"],
    [400, "no_text"],
    [400, "user_not_found"],
    [404, "channel_not_found"],
    [400, "too_many_attachments"],
    [403, "posting_to_general_channel_denied"],
    [400, ""],
    [403, ""],
    [404, ""],
  ]) {
    const r = await slackResponds(status, body);
    assert.equal(r.paused, false, status + " " + (body || "(empty)") + " must NOT pause the Slack destination");
  }
});

// --- expiry: confirmation link expiry enforced on GET and POST ---
test("r2-expiry: an expired confirmation link cannot confirm on GET or POST", { skip }, async () => {
  const d = db();
  const { manage } = await claimedManageToken(d);
  assert.ok(manage);
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "ops@example.com" }), env(d), {}, { now: () => T0 });
  const sent = [];
  const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
  const r = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_EMAIL: binding }), {}, { now: () => T0 });
  assert.equal(r.status, 200);
  const tok = sent[0].text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(tok);
  const later = T0 + DAY + MIN;
  const g = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/confirm?token=" + tok), env(d), {}, { now: () => later });
  assert.equal(g.status, 400, "expired GET must be rejected");
  assert.doesNotMatch(await g.text(), /Confirm email destination<\/button>/);
  const p = await handleStatusRequest(form("/status/alerts/confirm", { token: tok }), env(d), {}, { now: () => later });
  assert.equal(p.status, 400, "expired POST must be rejected");
  assert.equal(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at, null);
});

// --- guards ---
test("r2-guard-a: Slack confirm racing a change to email does not verify the new email destination", { skip }, async () => {
  const d = db();
  const { manage } = await claimedManageToken(d);
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: SLACK }), env(d), {}, { now: () => T0 });
  const team = d.raw.prepare("SELECT id FROM alert_teams LIMIT 1").get();
  const emailEnc = await encryptDestination(SECRET, team.id, "victim@example.com");
  beforeStatement(d, /UPDATE alert_teams SET destination_verified_at = \?.* WHERE id = \? AND destination_verified_at IS NULL/, () => {
    d.raw.prepare("UPDATE alert_teams SET channel = 'email', destination_enc = ?, destination_verified_at = NULL WHERE id = ?").run(emailEnc, team.id);
  });
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "confirm" }), env(d), {}, { now: () => T0 + 1000 });
  const after = d.raw.prepare("SELECT channel, destination_verified_at FROM alert_teams WHERE id = ?").get(team.id);
  assert.equal(after.channel, "email");
  assert.equal(after.destination_verified_at, null, "email destination must not be verified by a Slack confirm");
});

test("r2-guard-b: send_confirm racing a destination change does not mail a link for a different destination", { skip }, async () => {
  const d = db();
  const { manage } = await claimedManageToken(d);
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "attacker@example.com" }), env(d), {}, { now: () => T0 });
  const team = d.raw.prepare("SELECT id FROM alert_teams LIMIT 1").get();
  const victimEnc = await encryptDestination(SECRET, team.id, "victim@example.com");
  beforeStatement(d, /UPDATE alert_teams SET email_confirm_token_hash = \?/, () => {
    d.raw.prepare("UPDATE alert_teams SET destination_enc = ?, destination_verified_at = NULL WHERE id = ?").run(victimEnc, team.id);
  });
  const sent = [];
  const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_EMAIL: binding }), {}, { now: () => T0 + 1000 });
  assert.equal(sent.length, 0, "no confirmation email when the destination changed before the token was stored");
  assert.equal(d.raw.prepare("SELECT email_confirm_token_hash FROM alert_teams WHERE id = ?").get(team.id).email_confirm_token_hash, null);
});

test("r2-guard-c: pre 0007 backfill keeps the unsubscribe link shown at claim working", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  const oldToken = "k".repeat(43);
  const t = await seedTeam(d, { dest: "legacy@example.com", unsub: oldToken, unsubEnc: false });
  queueRow(d, t.id, remoteId);
  let payload = null;
  const binding = { async send(p) { payload = p; return { messageId: "m" }; } };
  await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
  assert.ok(payload, "legacy team gets its email");
  const emailed = payload.headers["List-Unsubscribe"].match(/token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(emailed);
  const oldGet = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + oldToken), env(d), {}, { now: () => T0 });
  assert.equal(oldGet.status, 200, "old claim unsubscribe link must still work after backfill");
  const newGet = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + emailed), env(d), {}, { now: () => T0 });
  assert.equal(newGet.status, 200, "emailed unsubscribe link must work");
  const stop = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + oldToken, { method: "POST", body: "List-Unsubscribe=One-Click" }), env(d), {}, { now: () => T0 });
  assert.equal(stop.status, 200);
  assert.ok(d.raw.prepare("SELECT unsubscribed_at FROM alert_teams WHERE id = ?").get(t.id).unsubscribed_at);
});

test("r2-guard-d: confirm POST that loses a race does not say confirmed", { skip }, async () => {
  const d = db();
  const { manage } = await claimedManageToken(d);
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "ops@example.com" }), env(d), {}, { now: () => T0 });
  const sent = [];
  const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_EMAIL: binding }), {}, { now: () => T0 });
  const tok = sent[0].text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(tok);
  beforeStatement(d, /UPDATE alert_teams SET destination_verified_at = \?, email_confirm_token_hash = NULL/, () => {
    d.raw.prepare("UPDATE alert_teams SET email_confirm_token_hash = NULL, email_confirm_expires_at = NULL").run();
  });
  const p = await handleStatusRequest(form("/status/alerts/confirm", { token: tok }), env(d), {}, { now: () => T0 + 1000 });
  const html = await p.text();
  assert.equal(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at, null);
  assert.doesNotMatch(html, /Email destination confirmed\./, "losing race must not claim the destination is confirmed");
  assert.notEqual(p.status, 200);
});

// --- Ryan 4:49 PM: unconfirmed email destinations get zero alert sends ---
test("r2-confirm-gate: an unconfirmed email destination gets zero alert sends, including pre 0007 backfill teams, until the link is confirmed", { skip }, async () => {
  for (const legacy of [false, true]) {
    const d = db();
    const remoteId = seedServer(d);
    const t = await seedTeam(d, { dest: "pending@example.com", unsubEnc: !legacy });
    d.raw.prepare("UPDATE alert_teams SET destination_verified_at = NULL WHERE id = ?").run(t.id);
    queueRow(d, t.id, remoteId);
    const sent = [];
    const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0 + 20 * MIN, force: true });
    assert.equal(sent.length, 0, "unconfirmed email destination must get zero sends (legacy=" + legacy + ")");
    assert.equal(d.raw.prepare("SELECT status FROM alert_outbox WHERE team_id = ?").get(t.id).status, "pending");
  }
});

test("r2-confirm-gate: changing a confirmed email address resets it to unconfirmed and needs a new confirmation", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  const { manage } = await claimedManageToken(d);
  const team = d.raw.prepare("SELECT id FROM alert_teams LIMIT 1").get();
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(team.id, iso(T0 - HOUR));
  const sent = [];
  const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
  const e = env(d, { ALERTS_EMAIL: binding });

  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "first@example.com" }), e, {}, { now: () => T0 });
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), e, {}, { now: () => T0 });
  const tok1 = sent.at(-1).text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.equal((await handleStatusRequest(form("/status/alerts/confirm", { token: tok1 }), e, {}, { now: () => T0 + 1000 })).status, 200);
  assert.ok(d.raw.prepare("SELECT destination_verified_at FROM alert_teams WHERE id = ?").get(team.id).destination_verified_at);

  // Change the address.
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "second@example.com" }), e, {}, { now: () => T0 + 2000 });
  const after = d.raw.prepare("SELECT destination_verified_at, email_confirm_token_hash FROM alert_teams WHERE id = ?").get(team.id);
  assert.equal(after.destination_verified_at, null, "changing the email resets confirmation");
  assert.equal(after.email_confirm_token_hash, null, "old confirmation link is cleared");
  assert.equal((await handleStatusRequest(form("/status/alerts/confirm", { token: tok1 }), e, {}, { now: () => T0 + 3000 })).status, 400, "old link cannot confirm the new address");

  const before = sent.length;
  queueRow(d, team.id, remoteId);
  await runAlertBatch(d, e, { now: () => T0 + 20 * MIN, force: true });
  assert.equal(sent.length, before, "changed email gets zero alert sends until confirmed again");

  // New confirmation to the new address, then alerts flow.
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), e, {}, { now: () => T0 + 21 * MIN });
  assert.equal(sent.at(-1).to, "second@example.com");
  const tok2 = sent.at(-1).text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.notEqual(tok2, tok1);
  assert.equal((await handleStatusRequest(form("/status/alerts/confirm", { token: tok2 }), e, {}, { now: () => T0 + 22 * MIN })).status, 200);
  const n = sent.length;
  await runAlertBatch(d, e, { now: () => T0 + 40 * MIN, force: true });
  assert.equal(sent.length, n + 1, "after the new confirmation the alert is sent");
  assert.equal(sent.at(-1).to, "second@example.com");
});

// --- bundle matches the confirmation email strings in code ---
test("r2-bundle: pr3-ryan-bundle.md section 3 lists the exact confirmation email subject and body strings", { skip }, async () => {
  const bundlePath = "/workspace/drift-alerts/pr3-ryan-bundle.md";
  if (!fs.existsSync(bundlePath)) return;
  const bundle = fs.readFileSync(bundlePath, "utf8");
  const s3 = bundle.slice(bundle.indexOf("## 3."), bundle.indexOf("## 4."));
  const { emailConfirmPayload } = await import("../status/src/alerts.mjs");
  const tok = "c".repeat(43);
  const url = "https://mcp.nodewright.com/status/alerts/confirm?token=" + tok;
  const norm = (l) => l.split(tok).join("<confirm_token>");
  const p = emailConfirmPayload(url, "bid");
  assert.ok(s3.includes("`" + p.subject + "`"), "subject in bundle");
  for (const line of p.text.split("\n").filter((l) => l.trim())) {
    assert.ok(s3.includes(norm(line)), "text line in bundle: " + line);
  }
  const htmlText = p.html.replace(/<[^>]+>/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of htmlText) assert.ok(s3.includes(norm(line)), "html text in bundle: " + line);
});

test("r4-1: a destination swapped and verified mid batch never receives the batch loaded for the old destination", { skip }, async () => {
  for (const [channel, dest] of [["email", "new@example.com"], ["slack", SLACK]]) {
    const d = db();
    const remoteId = seedServer(d);
    const t = await seedTeam(d, { dest: "old@example.com" });
    queueRow(d, t.id, remoteId);
    const newEnc = await encryptDestination(SECRET, t.id, dest);
    beforeStatement(d, /UPDATE alert_outbox SET status = 'sending'/, () => {
      d.raw.prepare("UPDATE alert_teams SET channel = ?, destination_enc = ?, destination_verified_at = ? WHERE id = ?").run(channel, newEnc, iso(T0), t.id);
    });
    const sent = [];
    const binding = { async send(p) { sent.push(p.to); return { messageId: "m" }; } };
    const fetchImpl = async (url) => { sent.push(String(url)); return new Response("ok", { status: 200 }); };
    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true, fetch: fetchImpl });
    assert.deepEqual(sent, [], "the old destination must not receive alerts after a swap to " + channel);
    assert.equal(d.raw.prepare("SELECT status FROM alert_outbox WHERE team_id = ?").get(t.id).status, "pending");

    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0 + 20 * MIN, force: true, fetch: fetchImpl });
    assert.deepEqual(sent, [dest], "the next batch delivers to the new verified destination");
  }
});

test("r4-2: changing the destination invalidates old unsubscribe links, and confirming the new destination restores alerts", { skip }, async () => {
  for (const next of ["new@example.com", SLACK]) {
    const d = db();
    const remoteId = seedServer(d);
    const { manage } = await claimedManageToken(d);
    const team = d.raw.prepare("SELECT id, unsubscribe_token_hash FROM alert_teams LIMIT 1").get();
    d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(team.id, iso(T0 - HOUR));
    const sent = [];
    const slack = [];
    const binding = { async send(p) { sent.push(p); return { messageId: "m" }; } };
    const fetchImpl = async (url, init) => { slack.push({ url: String(url), body: init.body }); return new Response("ok", { status: 200 }); };
    const e = env(d, { ALERTS_EMAIL: binding });
    const save = (destination, at) => handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination }), e, {}, { now: () => at });

    await save("old@example.com", T0);
    const unsub = "k".repeat(43);
    const alt = "m".repeat(43);
    const enc = await encryptDestination(SECRET, team.id + ":unsub", alt);
    d.raw.prepare("UPDATE alert_teams SET destination_verified_at = ?, unsubscribe_token_hash = ?, unsubscribe_token_hash_alt = ?, unsubscribe_token_enc = ? WHERE id = ?")
      .run(iso(T0), await sha256Hex(unsub), await sha256Hex(alt), enc, team.id);

    // The old recipient stops alerts before the team replaces the destination.
    const stop = async (token, at) => handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + token, { method: "POST", body: "List-Unsubscribe=One-Click" }), e, {}, { now: () => at });

    await save(next, T0 + 1000);
    const changed = d.raw.prepare("SELECT * FROM alert_teams WHERE id = ?").get(team.id);
    for (const old of [unsub, alt]) {
      assert.equal((await stop(old, T0 + 2000)).status, 400, "a link issued to the old destination must not unsubscribe the new one");
    }
    assert.equal(changed.unsubscribe_token_hash_alt, null);
    assert.ok(changed.unsubscribe_token_enc);
    assert.notEqual(changed.unsubscribe_token_hash, await sha256Hex(unsub));

    // Recover teams that the former recipient had already unsubscribed.
    d.raw.prepare("UPDATE alert_teams SET unsubscribed_at = ? WHERE id = ?").run(iso(T0 + 2500), team.id);

    if (next === SLACK) {
      const c = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "confirm" }), e, {}, { now: () => T0 + 3000 });
      assert.equal(c.status, 200);
    } else {
      await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), e, {}, { now: () => T0 + 3000 });
      const tok = sent.at(-1).text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
      assert.ok(tok);
      assert.ok(d.raw.prepare("SELECT unsubscribed_at FROM alert_teams WHERE id = ?").get(team.id).unsubscribed_at, "still stopped before confirmation");
      const c = await handleStatusRequest(form("/status/alerts/confirm", { token: tok }), e, {}, { now: () => T0 + 4000 });
      assert.equal(c.status, 200);
    }
    assert.equal(d.raw.prepare("SELECT unsubscribed_at FROM alert_teams WHERE id = ?").get(team.id).unsubscribed_at, null, "confirming the new destination restores alerts");

    const n = sent.length + slack.length;
    queueRow(d, team.id, remoteId);
    await runAlertBatch(d, e, { now: () => T0 + 20 * MIN, force: true, fetch: fetchImpl });
    assert.equal(sent.length + slack.length, n + 1);
    const delivered = next === SLACK ? slack.at(-1).body : sent.at(-1).text;
    const current = delivered.match(/\/status\/alerts\/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
    assert.ok(current, "the new destination gets a working unsubscribe link");
    assert.equal((await stop(current, T0 + 21 * MIN)).status, 200);
    assert.ok(d.raw.prepare("SELECT unsubscribed_at FROM alert_teams WHERE id = ?").get(team.id).unsubscribed_at);
  }
});

test("r4-3: Slack confirm that loses a race does not say confirmed", { skip }, async () => {
  const d = db();
  const { manage } = await claimedManageToken(d);
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: SLACK }), env(d), {}, { now: () => T0 });
  const team = d.raw.prepare("SELECT id FROM alert_teams LIMIT 1").get();
  const other = await encryptDestination(SECRET, team.id, SLACK + "2");
  beforeStatement(d, /UPDATE alert_teams SET destination_verified_at = \?.* WHERE id = \? AND destination_verified_at IS NULL/, () => {
    d.raw.prepare("UPDATE alert_teams SET destination_enc = ?, destination_verified_at = NULL WHERE id = ?").run(other, team.id);
  });
  const r = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "confirm" }), env(d), {}, { now: () => T0 + 1000 });
  assert.doesNotMatch(await r.text(), /Destination confirmed\./);
  assert.equal(r.status, 409);
});
