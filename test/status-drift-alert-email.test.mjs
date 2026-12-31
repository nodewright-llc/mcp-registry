// Team Drift Alerts PR 3: email delivery via Cloudflare Email Service binding,
// destination pausing on permanent 4xx, aggregate analytics, and fixes for #108, #125, #126.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webcrypto } from "node:crypto";

import * as alertsMod from "../status/src/alerts.mjs";
const { BATCH_INTERVAL_MS, MAX_ATTEMPTS, encryptDestination, runAlertBatch, runAlertsAfterProbe } = alertsMod;
import { DRIFT_ALERTS_PRICE_ID, DRIFT_ALERTS_PRODUCT_ID, sha256Hex } from "../status/src/alerts-setup.mjs";
import { scheduled } from "../status/src/cron.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
import { withCleanPayment } from "./fixtures/stripe-mock.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-29T16:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const ORIGIN = "https://mcp.nodewright.com";
const SIGNING = "test-only-webhook-signing-value";
const READ_VALUE = "test-only-stripe-read-value";
const SECRET = "test-only-destination-key-not-real";

const db = () => createFakeD1(sqlite);
const env = (d, extra = {}) => ({
  STATUS_DB: d,
  STRIPE_WEBHOOK_SECRET: SIGNING,
  STRIPE_ALERTS_API_KEY: READ_VALUE,
  ALERTS_SECRET_KEY: SECRET,
  ...extra,
});

function form(path, fields, headers = { origin: ORIGIN }) {
  return new Request(ORIGIN + path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  });
}

function paidSession(extra = {}) {
  return {
    id: "cs_test_12345678",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    customer_details: { email: "payer@example.com" },
    livemode: true,
    created: Math.floor(T0 / 1000),
    customer: "cus_1",
    subscription: {
      id: "sub_1",
      status: "active",
      livemode: true,
      customer: "cus_1",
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

function addToolChange(d, remoteId, serverName, toolName, atMs) {
  d.raw
    .prepare(
      "INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, list_hash, fields_json) VALUES (?, ?, ?, '2025-03-26', 'added', ?, 'h1', NULL)",
    )
    .run(remoteId, serverName, iso(atMs), toolName);
}

async function sign(body, t, secret = SIGNING) {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie") ?? "";
  return raw.split(";")[0];
}

// --- #108: /claim refresh and double-submit preserve one-time tokens --------

test("#108: /claim uses 303 + HttpOnly SameSite=Strict cookie so refresh and double-submit keep tokens", { skip }, async () => {
  const d = db();
  const session = paidSession();
  const postRes = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch(session) });
  assert.equal(postRes.status, 303);
  assert.equal(postRes.headers.get("location"), "/status/alerts/claimed");
  const setCookie = postRes.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /nw_alerts_claim=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/status\/alerts/i);

  const cookie = extractCookie(postRes);
  const firstView = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 });
  assert.equal(firstView.status, 200);
  const html1 = await firstView.text();
  const manage1 = html1.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1];
  const unsub1 = html1.match(/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(manage1, "management token shown");
  assert.ok(unsub1, "unsubscribe token shown");

  // Browser refresh on /status/alerts/claimed still shows the exact same tokens.
  const refreshed = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 + 2 * MIN });
  assert.equal(refreshed.status, 200);
  const html2 = await refreshed.text();
  assert.ok(html2.includes(manage1));
  assert.ok(html2.includes(unsub1));

  // Double-submit of POST /status/alerts/claim with the same cookie redirects cleanly instead of 409.
  const doubleSubmit = await handleStatusRequest(
    form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }, { origin: ORIGIN, cookie }),
    env(d),
    {},
    { now: () => T0 + MIN, fetch: stripeFetch(session) },
  );
  assert.equal(doubleSubmit.status, 303);
  assert.equal(doubleSubmit.headers.get("location"), "/status/alerts/claimed");

  // A different browser without the cookie still gets 409.
  const stranger = await handleStatusRequest(
    form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }),
    env(d),
    {},
    { now: () => T0 + MIN, fetch: stripeFetch(session) },
  );
  assert.equal(stranger.status, 409);

  // After the short window expires, the cookie no longer shows tokens.
  const expired = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 + 15 * MIN });
  assert.equal(expired.status, 400);
  assert.ok(!(await expired.text()).includes(manage1));
});

// --- #125: neutral heading before Stripe lookup succeeds --------------------

test("#125: /status/alerts?session_id never says Thanks for subscribing before Stripe lookup", { skip }, async () => {
  const d = db();
  const bad = await handleStatusRequest(new Request(ORIGIN + "/status/alerts?session_id=not-a-valid-session"), env(d), {}, { now: () => T0 });
  assert.equal(bad.status, 400);
  const badHtml = await bad.text();
  assert.doesNotMatch(badHtml, /Thanks for subscribing/i);

  const plausible = await handleStatusRequest(new Request(ORIGIN + "/status/alerts?session_id=cs_test_99999999"), env(d), {}, { now: () => T0 });
  assert.equal(plausible.status, 200);
  const okHtml = await plausible.text();
  assert.doesNotMatch(okHtml, /Thanks for subscribing/i);
  assert.match(okHtml, /Continue Team Drift Alerts setup/i);
  assert.match(okHtml, /Limit:/i);
});

// --- #126: 390 px input box-sizing and non-pill styling ---------------------

test("#126: /status/alerts uses border-box inputs with no pill radius so 390 px stays inside padding", { skip }, async () => {
  const d = db();
  const res = await handleStatusRequest(new Request(ORIGIN + "/status/alerts"), env(d), {}, { now: () => T0 });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /box-sizing\s*:\s*border-box/);
  assert.doesNotMatch(html, /border-radius\s*:\s*(999|50%|1\dpx|2\dpx)/);
});

// --- Email delivery via Cloudflare Email Service binding --------------------

test("wrangler.toml declares the ALERTS_EMAIL send_email binding", () => {
  const toml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /\[\[send_email\]\]/);
  assert.match(toml, /name\s*=\s*"ALERTS_EMAIL"/);
});

test("email address validation accepts normal addresses and rejects malformed or header-injection values", () => {
  assert.equal(alertsMod.isEmailAddress("ops@example.com"), true);
  assert.equal(alertsMod.isEmailAddress("team+alerts@sub.example.org"), true);
  assert.equal(alertsMod.isEmailAddress("bad\r\nBcc:evil@example.com"), false);
  assert.equal(alertsMod.isEmailAddress("not an email"), false);
  assert.equal(alertsMod.isEmailAddress("<ops@example.com>"), false);
  assert.equal(alertsMod.isEmailAddress("a@b"), false);
});

test("email delivery sends via ALERTS_EMAIL binding with unsubscribe link, headers, clean logs, and aggregate analytics", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d, "com.example/alpha");
  const unsubToken = "u".repeat(43);
  const emailAddr = "alerts-target@example.com";
  d.raw
    .prepare(
      "INSERT INTO alert_teams (stripe_subscription_id, status, channel, destination_enc, destination_verified_at, unsubscribe_token_hash, unsubscribe_token_enc, created_at, claimed_at) VALUES ('sub_em', 'active', 'email', ?, ?, ?, ?, ?, '2026-12-29T17:00:00.000Z')",
    )
    .run(
      await encryptDestination(SECRET, 1, emailAddr),
      iso(T0 - HOUR),
      await sha256Hex(unsubToken),
      await encryptDestination(SECRET, "1:unsub", unsubToken),
      iso(T0 - HOUR),
    );
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (1, 'com.example/alpha', ?)").run(iso(T0 - HOUR));

  const sentMessages = [];
  const emailBinding = {
    async send(msg) {
      sentMessages.push(msg);
      return { delivered: [msg.to], permanent_bounces: [], queued: [] };
    },
  };
  const metricPoints = [];
  const metrics = {
    writeDataPoint(point) {
      metricPoints.push(point);
    },
  };

  // Hard gate: ALERTS_SENDING unset sends nothing.
  const off = await runAlertBatch(d, env(d, { ALERTS_EMAIL: emailBinding, STATUS_METRICS: metrics }), { now: () => T0 });
  assert.equal(off, null);
  assert.equal(sentMessages.length, 0);

  // Initialize cursors.
  const onEnv = env(d, { ALERTS_SENDING: "on", ALERTS_EMAIL: emailBinding, STATUS_METRICS: metrics });
  await runAlertBatch(d, onEnv, { now: () => T0, force: true });
  addToolChange(d, remoteId, "com.example/alpha", "search_docs", T0 + MIN);

  // Capture logs during delivery to ensure no email address, token, or message body leaks.
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  let summary;
  try {
    summary = await runAlertsAfterProbe(d, onEnv, { now: () => T0 + BATCH_INTERVAL_MS + MIN });
  } finally {
    console.log = origLog;
  }

  assert.equal(summary.sent, 1);
  assert.equal(sentMessages.length, 1);
  const msg = sentMessages[0];
  assert.equal(msg.to, emailAddr);
  assert.deepEqual(msg.from, { email: alertsMod.ALERTS_FROM_EMAIL, name: alertsMod.ALERTS_FROM_NAME });
  assert.match(msg.subject, /1 change/);
  assert.doesNotMatch(msg.subject, /[—–-]/);
  assert.ok(msg.text.includes("search_docs"));
  assert.ok(msg.html.includes("search_docs"));
  const expectedUnsub = ORIGIN + "/status/alerts/unsubscribe?token=" + unsubToken;
  assert.ok(msg.text.includes(expectedUnsub));
  assert.ok(msg.html.includes(expectedUnsub));
  assert.equal(msg.headers["List-Unsubscribe"], "<" + expectedUnsub + ">");
  assert.equal(msg.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.ok(msg.headers["X-NodeWright-Delivery-Id"]);

  // Logs carry delivery id and status code only, never email, token, or body.
  const joinedLogs = logs.join("\n");
  assert.ok(joinedLogs.includes(msg.headers["X-NodeWright-Delivery-Id"]));
  assert.ok(!joinedLogs.includes(emailAddr), "email must never be logged");
  assert.ok(!joinedLogs.includes(unsubToken), "unsubscribe token must never be logged");
  assert.ok(!joinedLogs.includes("search_docs"), "message body must never be logged");

  // Analytics receive aggregate counters only.
  assert.ok(metricPoints.length >= 1);
  const pt = metricPoints[metricPoints.length - 1];
  assert.equal(pt.blobs[0], "alerts");
  const ptJson = JSON.stringify(pt);
  assert.ok(!ptJson.includes(emailAddr));
  assert.ok(!ptJson.includes("com.example/alpha"));
  assert.ok(!ptJson.includes(unsubToken));
});

test("permanent 4xx pauses destination, skips future sends, and Stripe renewal does not unpause it", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d, "com.example/alpha");
  const unsubToken = "v".repeat(43);
  d.raw
    .prepare(
      "INSERT INTO alert_teams (stripe_subscription_id, status, channel, destination_enc, destination_verified_at, unsubscribe_token_hash, unsubscribe_token_enc, created_at, claimed_at) VALUES ('sub_pause', 'active', 'email', ?, ?, ?, ?, ?, '2026-12-29T17:00:00.000Z')",
    )
    .run(
      await encryptDestination(SECRET, 1, "bounced@example.com"),
      iso(T0 - HOUR),
      await sha256Hex(unsubToken),
      await encryptDestination(SECRET, "1:unsub", unsubToken),
      iso(T0 - HOUR),
    );
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (1, 'com.example/alpha', ?)").run(iso(T0 - HOUR));

  let attempts = 0;
  const bounceBinding = {
    async send(msg) {
      attempts++;
      return { delivered: [], permanent_bounces: [msg.to], queued: [] };
    },
  };
  const onEnv = env(d, { ALERTS_SENDING: "on", ALERTS_EMAIL: bounceBinding });
  await runAlertBatch(d, onEnv, { now: () => T0, force: true });
  addToolChange(d, remoteId, "com.example/alpha", "tool_one", T0 + MIN);

  const r1 = await runAlertBatch(d, onEnv, { now: () => T0 + BATCH_INTERVAL_MS + MIN });
  assert.equal(r1.failed, 1);
  assert.equal(attempts, 1);

  const team = d.raw.prepare("SELECT paused_at, pause_reason FROM alert_teams WHERE id = 1").get();
  assert.ok(team.paused_at, "destination must be paused on permanent bounce");
  assert.ok(team.pause_reason);

  // Stripe subscription updated webhook must NOT clear paused_at.
  const evtBody = JSON.stringify({
    id: "evt_renew_1",
    type: "customer.subscription.updated",
    created: Math.floor((T0 + 20 * MIN) / 1000),
    livemode: true,
    data: {
      object: {
        id: "sub_pause",
        object: "subscription",
        status: "active",
        customer: "cus_1",
        items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
      },
    },
  });
  const tSec = Math.floor((T0 + 20 * MIN) / 1000);
  const wh = await handleStatusRequest(
    new Request(ORIGIN + "/status/alerts/stripe", {
      method: "POST",
      body: evtBody,
      headers: { "content-type": "application/json", "stripe-signature": "t=" + tSec + ",v1=" + (await sign(evtBody, tSec)) },
    }),
    onEnv,
    {},
    { now: () => T0 + 20 * MIN },
  );
  assert.equal(wh.status, 200);
  const stillPaused = d.raw.prepare("SELECT paused_at FROM alert_teams WHERE id = 1").get();
  assert.ok(stillPaused.paused_at, "Stripe update must not unpause destination");

  // New event does not send while paused.
  addToolChange(d, remoteId, "com.example/alpha", "tool_two", T0 + 25 * MIN);
  const r2 = await runAlertBatch(d, onEnv, { now: () => T0 + 2 * BATCH_INTERVAL_MS + 25 * MIN });
  assert.equal(r2.sent, 0);
  assert.equal(attempts, 1);
});

test("email retryable errors retry up to 4 attempts and honor Retry-After", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d, "com.example/alpha");
  const unsubToken = "w".repeat(43);
  d.raw
    .prepare(
      "INSERT INTO alert_teams (stripe_subscription_id, status, channel, destination_enc, destination_verified_at, unsubscribe_token_hash, unsubscribe_token_enc, created_at, claimed_at) VALUES ('sub_retry', 'active', 'email', ?, ?, ?, ?, ?, '2026-12-29T17:00:00.000Z')",
    )
    .run(
      await encryptDestination(SECRET, 1, "retry@example.com"),
      iso(T0 - HOUR),
      await sha256Hex(unsubToken),
      await encryptDestination(SECRET, "1:unsub", unsubToken),
      iso(T0 - HOUR),
    );
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (1, 'com.example/alpha', ?)").run(iso(T0 - HOUR));

  let calls = 0;
  const retryBinding = {
    async send() {
      calls++;
      const err = new Error("E_RATE_LIMIT_EXCEEDED");
      err.code = "E_RATE_LIMIT_EXCEEDED";
      err.retryAfter = 1800; // 30 minutes
      throw err;
    },
  };
  const onEnv = env(d, { ALERTS_SENDING: "on", ALERTS_EMAIL: retryBinding });
  await runAlertBatch(d, onEnv, { now: () => T0, force: true });
  addToolChange(d, remoteId, "com.example/alpha", "tool_retry", T0 + MIN);

  // Attempt 1
  await runAlertBatch(d, onEnv, { now: () => T0 + BATCH_INTERVAL_MS + MIN });
  assert.equal(calls, 1);
  // 16 min later: still inside 30 min Retry-After window, so no send.
  await runAlertBatch(d, onEnv, { now: () => T0 + 2 * BATCH_INTERVAL_MS + 2 * MIN });
  assert.equal(calls, 1);
  // Attempts 2, 3, 4 after Retry-After passes.
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    await runAlertBatch(d, onEnv, { now: () => T0 + (i + 1) * 40 * MIN });
  }
  assert.equal(calls, MAX_ATTEMPTS);
  const row = d.raw.prepare("SELECT status, attempts FROM alert_outbox LIMIT 1").get();
  assert.equal(row.status, "dropped");
  assert.equal(row.attempts, MAX_ATTEMPTS);
});

test("cron runs email delivery even when probe cycle throws, and catches its own errors", { skip }, async () => {
  const d = db();
  const remoteId = seedServer(d, "com.example/alpha");
  const unsubToken = "x".repeat(43);
  d.raw
    .prepare(
      "INSERT INTO alert_teams (stripe_subscription_id, status, channel, destination_enc, destination_verified_at, unsubscribe_token_hash, unsubscribe_token_enc, created_at, claimed_at) VALUES ('sub_cron', 'active', 'email', ?, ?, ?, ?, ?, '2026-12-29T17:00:00.000Z')",
    )
    .run(
      await encryptDestination(SECRET, 1, "cron@example.com"),
      iso(T0 - HOUR),
      await sha256Hex(unsubToken),
      await encryptDestination(SECRET, "1:unsub", unsubToken),
      iso(T0 - HOUR),
    );
  d.raw.prepare("INSERT INTO alert_watches (team_id, server_name, added_at) VALUES (1, 'com.example/alpha', ?)").run(iso(T0 - HOUR));

  const sent = [];
  const onEnv = env(d, {
    ALERTS_SENDING: "on",
    ALERTS_EMAIL: { async send(m) { sent.push(m); return { delivered: [m.to], permanent_bounces: [], queued: [] }; } },
  });
  await runAlertBatch(d, onEnv, { now: () => T0, force: true });
  addToolChange(d, remoteId, "com.example/alpha", "tool_cron", T0 + MIN);

  // Probe throws, but alerts still deliver.
  const res = await scheduled(
    { cron: "0-6,8-16,18-21,23-36,38-51,53-59 * * * *" },
    onEnv,
    { now: () => T0 + BATCH_INTERVAL_MS + MIN, probe: async () => { throw new Error("probe boom"); } },
  );
  assert.equal(res, null);
  assert.equal(sent.length, 1);
});

test("manage page saves, confirms, pauses, and resumes an email destination; unsubscribe token only stops alerts", { skip }, async () => {
  const d = db();
  const session = paidSession();
  const postRes = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: stripeFetch(session) });
  assert.equal(postRes.status, 303);
  const cookie = extractCookie(postRes);
  const claimed = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/claimed", { headers: { cookie } }), env(d), {}, { now: () => T0 });
  const html = await claimed.text();
  const manage = html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1];
  const unsub = html.match(/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(manage && unsub);

  // Save email destination
  const saved = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "destination", destination: "team@example.com" }), env(d), {}, { now: () => T0 });
  assert.equal(saved.status, 200);
  const savedHtml = await saved.text();
  assert.match(savedHtml, /Email destination saved/i);
  assert.doesNotMatch(savedHtml, /team@example\.com/);

  // Confirm email destination via 2-step confirmation link
  let confirmMail = null;
  const confirmBinding = { async send(p) { confirmMail = p; return { messageId: "mc1" }; } };
  const sentConfirm = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "send_confirm" }), env(d, { ALERTS_SENDING: "on", ALERTS_EMAIL: confirmBinding }), {}, { now: () => T0 });
  assert.equal(sentConfirm.status, 200);
  assert.ok(confirmMail);
  const confirmTok = confirmMail.text.match(/\/status\/alerts\/confirm\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  assert.ok(confirmTok);
  const confirmed = await handleStatusRequest(form("/status/alerts/confirm", { token: confirmTok }), env(d), {}, { now: () => T0 });
  assert.equal(confirmed.status, 200);
  assert.match(await confirmed.text(), /Email destination confirmed/i);

  // Pause and resume
  const paused = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "pause" }), env(d), {}, { now: () => T0 });
  assert.equal(paused.status, 200);
  assert.match(await paused.text(), /Delivery is paused/i);
  const resumed = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "resume" }), env(d), {}, { now: () => T0 });
  assert.equal(resumed.status, 200);
  assert.match(await resumed.text(), /Alerts resumed/i);

  // Unsubscribe token cannot open manage page, only stops alerts
  const badManage = await handleStatusRequest(form("/status/alerts/manage", { token: unsub, action: "view" }), env(d), {}, { now: () => T0 });
  assert.equal(badManage.status, 403);
  const stop = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: unsub }), env(d), {}, { now: () => T0 });
  assert.equal(stop.status, 200);
  assert.match(await stop.text(), /Alerts are stopped/i);
});
