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
const iso = (ms) => new Date(ms).toISOString();

function db() {
  const s = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
    s.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
  }
  const prep = (sql) => {
    let args = [];
    const st = {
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
        return { meta: { changes: r.changes } };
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

function env(d, extra = {}) {
  return {
    STATUS_DB: d,
    STRIPE_WEBHOOK_SECRET: "whsec_r1_test",
    STRIPE_ALERTS_API_KEY: "rk_live_r1_test",
    ALERTS_SECRET_KEY: SECRET,
    ALERTS_SENDING: "on",
    ...extra,
  };
}

function form(pathname, fields, headers = {}) {
  return new Request(ORIGIN + pathname, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: {
      origin: ORIGIN,
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
  });
}

function paidSession(extra = {}) {
  return {
    id: "cs_live_r1test123456",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    customer_details: { email: "payer@example.com" },
    livemode: true,
    created: Math.floor(T0 / 1000),
    customer: "cus_r1_1",
    subscription: {
      id: "sub_r1_1",
      status: "active",
      livemode: true,
      customer: "cus_r1_1",
      items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
    },
    line_items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
    ...extra,
  };
}

function stripeFetch(session = paidSession()) {
  return withCleanPayment(async (url) => Response.json(String(url).includes("/subscriptions/") ? session.subscription : session));
}

function seedServer(d, name = "com.example/alpha") {
  d.raw.prepare("INSERT OR IGNORE INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, 0, ?)").run(
    name,
    name.replace("/", "-"),
    iso(T0 - 2 * HOUR),
  );
  d.raw
    .prepare(
      "INSERT OR IGNORE INTO remotes (server_name, url, transport, host, state, next_check_at) VALUES (?, ?, 'streamable-http', 'alpha.example', 'up', ?)",
    )
    .run(name, "https://alpha.example/mcp", iso(T0));
  return d.raw.prepare("SELECT id FROM remotes WHERE server_name = ? LIMIT 1").get(name).id;
}

async function seedTeam(d, { channel = "email", dest = "team@example.com", verified = true, withUnsub = true, claimed = true } = {}) {
  const unsub = withUnsub ? "u".repeat(43) : null;
  const id = Number(
    d.raw
      .prepare(
        "INSERT INTO alert_teams (status, created_at, claimed_at, destination_verified_at, unsubscribe_token_hash) VALUES ('active', ?, ?, ?, ?)",
      )
      .run(iso(T0 - HOUR), claimed ? iso(T0 - HOUR) : null, verified ? iso(T0 - HOUR) : null, unsub ? await sha256Hex(unsub) : null)
      .lastInsertRowid,
  );
  const enc = await encryptDestination(SECRET, id, dest);
  const unsubEnc = unsub ? await encryptDestination(SECRET, id + ":unsub", unsub) : null;
  d.raw.prepare("UPDATE alert_teams SET channel = ?, destination_enc = ?, unsubscribe_token_enc = ? WHERE id = ?").run(
    channel,
    enc,
    unsubEnc,
    id,
  );
  return { id, enc, unsub };
}

function queueRow(d, teamId, remoteId, serverName = "com.example/alpha", summary = "Tool added: ping") {
  d.raw
    .prepare(
      "INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at, status) VALUES (?, ?, ?, ?, 'tool_added', ?, ?, ?, 'pending')",
    )
    .run(teamId, serverName, remoteId, "ev:" + teamId + ":" + Math.random(), summary, iso(T0 - MIN), iso(T0 - MIN));
}

// --- R1-1: Platform/auth/sender/domain/header/validation errors must NOT pause teams and must halt cycle ---
test("r1-1: platform/auth/sender/domain errors halt cycle and retry later without pausing teams", { skip }, async () => {
  for (const err of [
    { code: "E_SENDER_NOT_VERIFIED", status: 400 },
    { code: "E_DOMAIN_NOT_FOUND", status: 400 },
    { code: "E_HEADER_INVALID", status: 400 },
    { code: "E_VALIDATION_FAILED", status: 400 },
    { code: "E_AUTH_FAILED", status: 401 },
    { code: "E_FORBIDDEN", status: 403 },
  ]) {
    const d = db();
    const remoteId = seedServer(d);
    const t1 = await seedTeam(d, { dest: "one@example.com" });
    const t2 = await seedTeam(d, { dest: "two@example.com" });
    d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t1.id, iso(T0 - HOUR));
    d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t2.id, iso(T0 - HOUR));
    queueRow(d, t1.id, remoteId);
    queueRow(d, t2.id, remoteId);

    let calls = 0;
    const binding = {
      async send() {
        calls++;
        throw Object.assign(new Error(err.code), err);
      },
    };
    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
    assert.equal(calls, 1, err.code + " must halt cycle after first team");
    const row1 = d.raw.prepare("SELECT paused_at, pause_reason FROM alert_teams WHERE id = ?").get(t1.id);
    const row2 = d.raw.prepare("SELECT paused_at, pause_reason FROM alert_teams WHERE id = ?").get(t2.id);
    assert.equal(row1.paused_at, null, err.code + " must NOT pause team 1");
    assert.equal(row2.paused_at, null, err.code + " must NOT pause team 2");
    const out1 = d.raw.prepare("SELECT status, attempts FROM alert_outbox WHERE team_id = ?").get(t1.id);
    assert.equal(out1.status, "pending", err.code + " must keep row pending for retry");
    assert.equal(out1.attempts, 1);
  }
});

// --- R1-2: Pause UPDATE must match destination_enc so bounce on old destination cannot pause new destination ---
test("r1-2: permanent recipient bounce on old destination does not pause newly replaced destination", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  const t = await seedTeam(d, { dest: "old-bounce@example.com" });
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t.id, iso(T0 - HOUR));
  queueRow(d, t.id, remoteId);

  const binding = {
    async send() {
      // Simulate customer replacing destination while send is in flight.
      const newEnc = await encryptDestination(SECRET, t.id, "new-good@example.com");
      d.raw.prepare("UPDATE alert_teams SET destination_enc = ? WHERE id = ?").run(newEnc, t.id);
      throw Object.assign(new Error("recipient suppressed"), { code: "E_RECIPIENT_SUPPRESSED", status: 400 });
    },
  };
  await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
  const after = d.raw.prepare("SELECT paused_at, pause_reason FROM alert_teams WHERE id = ?").get(t.id);
  assert.equal(after.paused_at, null, "new destination must not be paused by old destination bounce");
});

// --- R1-3: Record channel on alert_outbox, compute emailsSentToday from email rows only, enforce 80/day cap ---
test("r1-3: alert_outbox records channel, Slack-to-email switch does not eat 80/day email cap, and email-to-Slack cannot bypass it", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  const t = await seedTeam(d, { channel: "slack", dest: "https://hooks.slack.com/services/T1/B1/X1" });
  const tEmail = await seedTeam(d, { channel: "email", dest: "pay@example.com" });
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t.id, iso(T0 - HOUR));
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(tEmail.id, iso(T0 - HOUR));

  // Seed 80 sent Slack batches for team t today.
  for (let i = 0; i < 80; i++) {
    d.raw
      .prepare(
        "INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at, status, sent_at, batch_id, channel) VALUES (?, 'com.example/alpha', ?, ?, 'tool_added', 's', ?, ?, 'sent', ?, ?, 'slack')",
      )
      .run(t.id, remoteId, "slack:" + i, iso(T0 - HOUR), iso(T0 - HOUR), iso(T0 - 30 * MIN), "sb" + i);
  }
  // Switch team t to email. Its 80 Slack sends must NOT consume the 80/day email cap.
  d.raw.prepare("UPDATE alert_teams SET channel = 'email' WHERE id = ?").run(t.id);
  queueRow(d, tEmail.id, remoteId);

  let sentCount = 0;
  const binding = { async send() { sentCount++; return { messageId: "m1" }; } };
  await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
  assert.equal(sentCount, 1, "Slack rows must not block email delivery after channel switch");
  const sentRow = d.raw.prepare("SELECT channel FROM alert_outbox WHERE team_id = ? AND status = 'sent'").get(tEmail.id);
  assert.equal(sentRow.channel, "email", "sent email outbox row must record channel='email'");

  // Now seed 79 more email rows (total 80) for team tEmail, then switch tEmail to Slack.
  // Another email team must still be capped at 80/day.
  for (let i = 0; i < 79; i++) {
    d.raw
      .prepare(
        "INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at, status, sent_at, batch_id, channel) VALUES (?, 'com.example/alpha', ?, ?, 'tool_added', 'e', ?, ?, 'sent', ?, ?, 'email')",
      )
      .run(tEmail.id, remoteId, "em:" + i, iso(T0 - HOUR), iso(T0 - HOUR), iso(T0 - 20 * MIN), "eb" + i);
  }
  d.raw.prepare("UPDATE alert_teams SET channel = 'slack' WHERE id = ?").run(tEmail.id);
  const tEmail2 = await seedTeam(d, { channel: "email", dest: "second@example.com" });
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(tEmail2.id, iso(T0 - HOUR));
  queueRow(d, tEmail2.id, remoteId);
  const res2 = await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0 + 20 * MIN, force: true });
  assert.equal(sentCount, 1, "80/day global email cap must hold even if prior team switched to Slack");
  assert.equal(res2.capped, 1);
});

// --- R1-4: RFC 8058 cross-origin one-click POST unsubscribe + pre-0007 lazy token backfill ---
test("r1-4: RFC 8058 cross-origin POST with ?token= unsubscribes, GET stays read-only, and pre-0007 teams get a token before send", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  // Pre-0007 team: no unsubscribe_token_enc yet.
  const t = await seedTeam(d, { dest: "legacy@example.com", withUnsub: false });
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t.id, iso(T0 - HOUR));
  queueRow(d, t.id, remoteId);

  let sentPayload = null;
  const binding = {
    async send(p) {
      sentPayload = p;
      return { messageId: "m-legacy" };
    },
  };
  await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0, force: true });
  assert.ok(sentPayload, "pre-0007 team should be sent after lazy token backfill");
  const unsubHeader = sentPayload.headers["List-Unsubscribe"];
  const m = unsubHeader.match(/<https:\/\/mcp\.nodewright\.com(\/status\/alerts\/unsubscribe\?token=[A-Za-z0-9_-]{40,50})>/);
  assert.ok(m, "List-Unsubscribe must carry a real token: " + unsubHeader);
  assert.equal(sentPayload.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");

  // GET stays read-only
  const getRes = await handleStatusRequest(new Request(ORIGIN + m[1]), env(d), {}, { now: () => T0 });
  assert.equal(getRes.status, 200);
  assert.equal(d.raw.prepare("SELECT unsubscribed_at FROM alert_teams WHERE id = ?").get(t.id).unsubscribed_at, null);

  // Cross-origin RFC 8058 POST (no same-origin header, token in URL query, body List-Unsubscribe=One-Click)
  const postRes = await handleStatusRequest(
    new Request(ORIGIN + m[1], {
      method: "POST",
      headers: {
        origin: "https://mail.google.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "List-Unsubscribe=One-Click",
    }),
    env(d),
    {},
    { now: () => T0 + 1000 },
  );
  assert.equal(postRes.status, 200, "RFC 8058 cross-origin POST must succeed");
  const after = d.raw.prepare("SELECT status, unsubscribed_at FROM alert_teams WHERE id = ?").get(t.id);
  assert.ok(after.unsubscribed_at, "team must be unsubscribed");
  assert.equal(after.status, "active", "unsubscribe must only stop alerts, never cancel subscription");
});

// --- R1-5: Email confirmation link (2-step GET->POST, max 3/day, gated by ALERTS_SENDING, no self-confirm, reset on change) ---
test("r1-5: email destination requires 2-step confirmation link, max 3/day, gated by ALERTS_SENDING, no self-confirm", { skip }, async () => {
  const d = db();
  const post = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_live_r1test123456", email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch() });
  const cookie = (post.headers.get("set-cookie") ?? "").split(";")[0];
  const claimed = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 });
  const manage = (await claimed.text()).match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1];
  assert.ok(manage);

  // Save email destination
  const saveRes = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "ops@example.com" }), env(d), {}, { now: () => T0 });
  assert.equal(saveRes.status, 200);
  const saveHtml = await saveRes.text();
  assert.doesNotMatch(saveHtml, /Confirm this destination/, "email destination must NOT offer self-confirm button");

  // Direct self-confirm POST must be rejected
  const selfConfirm = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "confirm" }), env(d), {}, { now: () => T0 });
  assert.equal(selfConfirm.status, 400);
  assert.equal(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at, null);

  // Gated behind ALERTS_SENDING
  const sent = [];
  const binding = { async send(p) { sent.push(p); return { messageId: "mc" + sent.length }; } };
  const gated = await handleStatusRequest(
    form("/status/alerts/manage", { token: manage, action: "send_confirm" }),
    env(d, { ALERTS_SENDING: undefined, ALERTS_EMAIL: binding }),
    {},
    { now: () => T0 },
  );
  assert.equal(gated.status, 503);
  assert.equal(sent.length, 0);

  // Send up to 3 confirmation emails per day; 4th is rejected (429)
  for (let i = 0; i < 3; i++) {
    const r = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_EMAIL: binding }), {}, { now: () => T0 + i * 1000 });
    assert.equal(r.status, 200, "confirmation email #" + (i + 1) + " must succeed");
  }
  const fourth = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_EMAIL: binding }), {}, { now: () => T0 + 4000 });
  assert.equal(fourth.status, 429, "4th confirmation email in same day must be rejected");
  assert.equal(sent.length, 3);

  // Extract latest link from 3rd email
  const linkMatch = sent[2].text.match(/https:\/\/mcp\.nodewright\.com(\/status\/alerts\/confirm\?token=[A-Za-z0-9_-]{40,50})/);
  assert.ok(linkMatch, "confirmation email must contain confirm link");

  // GET link must NOT confirm (link scanners open GET links)
  const getConfirm = await handleStatusRequest(new Request(ORIGIN + linkMatch[1]), env(d), {}, { now: () => T0 + 5000 });
  assert.equal(getConfirm.status, 200);
  assert.equal(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at, null);

  // POST confirm verifies destination
  const confirmTok = new URL(ORIGIN + linkMatch[1]).searchParams.get("token");
  const postConfirm = await handleStatusRequest(form("/status/alerts/confirm", { token: confirmTok }), env(d), {}, { now: () => T0 + 6000 });
  assert.equal(postConfirm.status, 200);
  assert.ok(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at);

  // Replacing destination clears verification and invalidates old token
  await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "new-ops@example.com" }), env(d), {}, { now: () => T0 + 7000 });
  assert.equal(d.raw.prepare("SELECT destination_verified_at FROM alert_teams LIMIT 1").get().destination_verified_at, null);
  const replay = await handleStatusRequest(form("/status/alerts/confirm", { token: confirmTok }), env(d), {}, { now: () => T0 + 8000 });
  assert.equal(replay.status, 400, "old confirmation token must not verify new destination");
});

// --- Shift-left: cross-session and cross-team cookie replay, queued rows blocked after pause/cancel/unsub, claimed_at guard ---
test("r1-shiftleft: cross-session and cross-team claim cookie replay are rejected on POST /claim and GET /claimed", { skip }, async () => {
  const d = db();
  const s1 = paidSession({ id: "cs_live_sess1aaaaaaa", subscription: { ...paidSession().subscription, id: "sub_r1_s1" } });
  const s2 = paidSession({ id: "cs_live_sess2bbbbbbb", subscription: { ...paidSession().subscription, id: "sub_r1_s2" } });

  const p1 = await handleStatusRequest(form("/status/alerts/claim", { session_id: s1.id, email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch(s1) });
  assert.equal(p1.status, 303);
  const cookie1 = (p1.headers.get("set-cookie") ?? "").split(";")[0];

  const p2 = await handleStatusRequest(form("/status/alerts/claim", { session_id: s2.id, email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch(s2) });
  assert.equal(p2.status, 303);

  // Cross-team replay: presenting team 1's cookie while re-POSTing team 2's session_id must return 409
  const crossTeam = await handleStatusRequest(
    form("/status/alerts/claim", { session_id: s2.id, email: "payer@example.com" }, { cookie: cookie1 }),
    env(d),
    {},
    { now: () => T0, fetch: stripeFetch(s2) },
  );
  assert.equal(crossTeam.status, 409, "team 1 cookie must not replay team 2 claim");

  // Cross-session replay on same team: mutate team 1's stripe_checkout_session_id to another session;
  // both POST /claim with the other session and GET /claimed with cookie1 must fail!
  d.raw.prepare("UPDATE alert_teams SET stripe_checkout_session_id = 'cs_live_other9999999' WHERE stripe_subscription_id = 'sub_r1_s1'").run();
  const crossSessGet = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie: cookie1 } }), env(d), {}, { now: () => T0 });
  assert.equal(crossSessGet.status, 400, "GET /claimed must verify receipt.sessionId matches team.stripe_checkout_session_id");
  const s1Alt = paidSession({ id: "cs_live_other9999999", subscription: { ...paidSession().subscription, id: "sub_r1_s1" } });
  const crossSessPost = await handleStatusRequest(
    form("/status/alerts/claim", { session_id: s1Alt.id, email: "payer@example.com" }, { cookie: cookie1 }),
    env(d),
    {},
    { now: () => T0, fetch: stripeFetch(s1Alt) },
  );
  assert.equal(crossSessPost.status, 409, "POST /claim must verify receipt.sessionId matches requested sessionId");
});

test("r1-shiftleft: pre-queued outbox rows stay unsent after pause, cancel, unsubscribe, or unclaimed team", { skip }, async () => {
  for (const scenario of ["paused", "canceled", "unsubscribed", "unclaimed"]) {
    const d = db();
    const remoteId = seedServer(d);
    const t = await seedTeam(d, { dest: scenario + "@example.com", claimed: scenario !== "unclaimed" });
    d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(t.id, iso(T0 - HOUR));
    queueRow(d, t.id, remoteId);

    if (scenario === "paused") d.raw.prepare("UPDATE alert_teams SET paused_at = ? WHERE id = ?").run(iso(T0), t.id);
    if (scenario === "canceled") d.raw.prepare("UPDATE alert_teams SET status = 'canceled' WHERE id = ?").run(t.id);
    if (scenario === "unsubscribed") d.raw.prepare("UPDATE alert_teams SET unsubscribed_at = ? WHERE id = ?").run(iso(T0), t.id);

    let sent = 0;
    const binding = { async send() { sent++; return { messageId: "nope" }; } };
    await runAlertBatch(d, env(d, { ALERTS_EMAIL: binding }), { now: () => T0 + MIN, force: true });
    assert.equal(sent, 0, scenario + " team must never send pre-queued rows");
  }
});

test("the shared email cap serves the oldest waiting alert first, not the lowest team id", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d);
  const watch = (id) => d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (?, 'com.example/alpha', ?)").run(id, iso(T0 - HOUR));
  const queue = (id, key, atMs) =>
    d.raw
      .prepare("INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at) VALUES (?, 'com.example/alpha', ?, ?, 'tool_added', 's', ?, ?)")
      .run(id, remoteId, key, iso(atMs), iso(atMs));
  const sent = (id, key, atMs) =>
    d.raw
      .prepare("INSERT INTO alert_outbox (team_id, server_name, remote_id, event_key, kind, summary, event_at, queued_at, status, sent_at, batch_id, channel) VALUES (?, 'com.example/alpha', ?, ?, 'tool_added', 's', ?, ?, 'sent', ?, ?, 'email')")
      .run(id, remoteId, key, iso(atMs), iso(atMs), iso(atMs), key);
  const teams = [];
  for (const name of ["first", "second", "third", "fourth"]) {
    const team = await seedTeam(d, { dest: `${name}@example.com` });
    watch(team.id);
    teams.push(team);
  }
  const [first, second, third, fourth] = teams;
  // 78 emails already went out today, so two are left. Paused filler teams keep
  // the per-team limit out of the way.
  for (let i = 0; i < 78; i++) {
    if (i % 19 === 0) teams.filler = await seedTeam(d, { dest: `filler${i}@example.com` });
    sent(teams.filler.id, "filler:" + i, T0 - 30 * MIN);
  }
  sent(first.id, "earlier", T0 - 24 * HOUR); // yesterday
  queue(first.id, "a", T0 - 10 * MIN);
  queue(second.id, "b", T0 - 10 * MIN);
  queue(third.id, "c", T0 - 5 * MIN);
  queue(fourth.id, "d", T0 - 20 * HOUR);

  const to = [];
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  let result;
  try {
    result = await runAlertBatch(d, env(d, { ALERTS_EMAIL: { async send(m) { to.push(m.to); return { messageId: "m" }; } } }), { now: () => T0, force: true });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(to.flat(), ["fourth@example.com", "second@example.com"], "longest wait first; on a tie, the team not sent to yet");
  assert.equal(result.capped, 2);
  const logged = warnings.filter((w) => w.includes("alert_email_cap_reached"));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /"teams_waiting":2/);
  assert.doesNotMatch(logged[0], /@/, "no destination in the log");
});
