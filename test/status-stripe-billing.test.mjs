// Stripe billing hardening for Team Drift Alerts: payer check on claim,
// signature before database, refunds, disputes, paused collection, quantity,
// and inactive teams. Stripe is a mocked fetch; all values are made up.

import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { DRIFT_ALERTS_PRICE_ID, reconcileAlertTeams, sha256Hex } from "../status/src/alerts-setup.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const ORIGIN = "https://mcp.nodewright.com";
const T0 = Date.parse("2026-12-29T12:00:00Z");
const S0 = T0 / 1000;
const DAY = 24 * 60 * 60_000;
const MONTH_S = 30 * 24 * 60 * 60;
const SIGNING = "test-only-webhook-signing-value";
const PAYER = "payer@example.com";
const TOKEN = "m".repeat(43);
const SLACK = "https://hooks.slack.com/services/TEXAMPLE/BEXAMPLE/exampleexampleexample";

const env = (db, extra = {}) => ({ STATUS_DB: db, STRIPE_WEBHOOK_SECRET: SIGNING, STRIPE_ALERTS_API_KEY: "test-only-read-value", ALERTS_SECRET_KEY: "test-only-destination-key-not-real", ...extra });
const newDb = () => createFakeD1(sqlite);
const team = (d, id = 1) => ({ ...d.raw.prepare("SELECT * FROM alert_teams WHERE id = ?").get(id) });
const noNetwork = async () => { throw new Error("no network"); };

function subscription({ id = "sub_1", status = "active", start = S0 - 60, quantity = 1, ...extra } = {}) {
  return { id, object: "subscription", status, livemode: true, customer: "cus_1", items: { data: [{ quantity, current_period_start: start, price: { id: DRIFT_ALERTS_PRICE_ID } }] }, ...extra };
}

function session(extra = {}) {
  return {
    id: "cs_test_12345678", object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", livemode: true,
    created: S0, customer: "cus_1", customer_details: { email: PAYER }, subscription: "sub_1",
    line_items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID } }] }, ...extra,
  };
}

function charge(extra = {}) {
  return { id: "ch_1", object: "charge", customer: "cus_1", created: S0 - 55, refunded: true, ...extra };
}

// state: { sub, session, charge }. A number is returned as that HTTP status.
function stripe(state, calls = []) {
  return async (url) => {
    calls.push(String(url));
    const value = url.includes("/checkout/sessions/") ? state.session : url.includes("/charges/") ? state.charge : state.sub;
    return typeof value === "number" ? new Response("no", { status: value }) : Response.json(value);
  };
}

async function seed(d, { sub = "sub_1", customer = "cus_1", status = "active" } = {}) {
  d.raw
    .prepare("INSERT INTO alert_teams (stripe_subscription_id, stripe_customer_id, status, created_at, claimed_at, manage_token_hash) VALUES (?, ?, ?, ?, ?, ?)")
    .run(sub, customer, status, new Date(T0).toISOString(), new Date(T0).toISOString(), sub === "sub_1" ? await sha256Hex(TOKEN) : null);
}

let seq = 0;
async function webhook(db, type, object, { created = S0, nowMs = T0, fetch = noNetwork, header, body, id = "evt_b" + ++seq } = {}) {
  const raw = body ?? JSON.stringify({ id, type, created, livemode: true, data: { object } });
  const t = Math.floor(nowMs / 1000);
  const sig = header === undefined ? "t=" + t + ",v1=" + createHmac("sha256", SIGNING).update(t + "." + raw).digest("hex") : header;
  const res = await handleStatusRequest(
    new Request(ORIGIN + "/status/alerts/stripe", { method: "POST", body: raw, headers: sig === null ? {} : { "stripe-signature": sig } }),
    env(db), {}, { now: () => nowMs, fetch },
  );
  return { status: res.status, text: await res.text() };
}

function post(d, path, fields, fetch = noNetwork) {
  return handleStatusRequest(
    new Request(ORIGIN + path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN } }),
    env(d), {}, { now: () => T0, fetch },
  );
}
const claim = (d, fields, state = { session: session(), sub: subscription() }, calls) => post(d, "/status/alerts/claim", { session_id: "cs_test_12345678", ...fields }, stripe(state, calls));
const teamCount = (d) => d.raw.prepare("SELECT COUNT(*) AS n FROM alert_teams").get().n;

// --- S-P2-1 -------------------------------------------------------------------

test("S-P2-1: the setup link alone cannot claim a team, and the payer can still finish after a refusal", { skip }, async () => {
  const d = newDb();
  const calls = [];
  const missing = await claim(d, {}, undefined, calls);
  assert.equal(missing.status, 403);
  assert.equal(calls.length, 0, "no Stripe read without an email address");

  const wrong = await claim(d, { email: "other@example.com" });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get("set-cookie"), null);
  const html = await wrong.text();
  assert.match(html, /name="email"/);
  assert.match(html, /value="cs_test_12345678"/);
  assert.equal(html.includes(PAYER), false, "the payer's address is never shown");
  assert.equal(teamCount(d), 0);

  const ok = await claim(d, { email: "  Payer@Example.com " });
  assert.equal(ok.status, 303);
  assert.match(ok.headers.get("set-cookie"), /nw_alerts_claim=/);
  assert.equal(teamCount(d), 1);
});

test("S-P2-1: a wrong email does not reveal that a team was already claimed", { skip }, async () => {
  const d = newDb();
  assert.equal((await claim(d, { email: PAYER })).status, 303);
  assert.equal((await claim(d, { email: "other@example.com" })).status, 403);
  assert.equal((await claim(d, { email: PAYER })).status, 409);
});

test("S-P2-1: customer_email is the fallback, and a session with no email fails closed", { skip }, async () => {
  const d = newDb();
  const none = await claim(d, { email: PAYER }, { session: session({ customer_details: null }), sub: subscription() });
  assert.equal(none.status, 400);
  assert.match(await none.text(), /support@nodewright\.com/);
  assert.equal(teamCount(d), 0);
  const fallback = await claim(d, { email: PAYER }, { session: session({ customer_details: null, customer_email: PAYER }), sub: subscription() });
  assert.equal(fallback.status, 303);
});

test("S-P2-1: the setup page asks for the checkout email", { skip }, async () => {
  const res = await handleStatusRequest(new Request(ORIGIN + "/status/alerts?session_id=cs_test_12345678"), env(newDb()), {}, { now: () => T0 });
  assert.match(await res.text(), /type="email" name="email"/);
});

// --- S-P2-2 -------------------------------------------------------------------

test("S-P2-2: a bad signature is refused before any database work", { skip }, async () => {
  let queries = 0;
  const count = () => { queries++; throw new Error("database used"); };
  const spy = { prepare: count, batch: count, exec: count };
  for (const header of [null, "", "nonsense", "t=" + S0, "t=" + (S0 - 600) + ",v1=aa", "t=" + S0 + ",v1=" + "a".repeat(64)]) {
    assert.deepEqual(await webhook(spy, "customer.subscription.updated", subscription(), { header }), { status: 400, text: "bad signature" });
  }
  assert.equal(queries, 0);
  assert.equal((await webhook(spy, "customer.subscription.updated", subscription())).status, 503);
  assert.ok(queries > 0, "a signed event does reach the database");
});

test("S-P2-2: a malformed signature header is refused without reading the body", { skip }, async () => {
  let read = false;
  const request = new Request(ORIGIN + "/status/alerts/stripe", { method: "POST", body: "{}" });
  request.arrayBuffer = async () => { read = true; return new ArrayBuffer(0); };
  const { handleStripeWebhook } = await import("../status/src/alerts-setup.mjs");
  assert.equal((await handleStripeWebhook(request, env(null), { nowMs: T0 })).status, 400);
  assert.equal(read, false);
});

test("S-P2-2: many bad signatures never cause a signed event to be refused", { skip }, async () => {
  const d = newDb();
  await seed(d);
  for (let i = 0; i < 300; i++) await webhook(d, "x", {}, { header: "t=" + S0 + ",v1=" + "a".repeat(64) });
  assert.equal((await webhook(d, "customer.subscription.updated", subscription())).text, "updated");
});

// --- S-P2-4 -------------------------------------------------------------------

test("S-P2-4: a full refund suspends the team until a later billing period", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const state = { sub: subscription() };
  const fetch = stripe(state);
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch })).text, "suspended");
  assert.equal(team(d).status, "inactive");
  assert.equal(team(d).canceled_at, null, "a refund does not start deletion");

  // Neither a later event nor the reconcile undoes it in the same period.
  await webhook(d, "customer.subscription.updated", state.sub, { created: S0 + 10 });
  assert.equal(team(d).status, "inactive");
  await reconcileAlertTeams(env(d), T0 + DAY, fetch);
  assert.equal(team(d).status, "inactive");

  // Still billed next month: access comes back.
  await webhook(d, "customer.subscription.updated", subscription({ start: S0 - 60 + MONTH_S }), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "active");
  assert.equal(team(d).pause_reason, null);
});

test("S-P2-4: the reconcile also lifts a refund hold in a new period, and keeps a manual pause", { skip }, async () => {
  const d = newDb();
  await seed(d);
  d.raw.prepare("UPDATE alert_teams SET paused_at = ?, pause_reason = 'manual'").run(new Date(T0).toISOString());
  await webhook(d, "charge.refunded", charge(), { fetch: stripe({ sub: subscription() }) });
  await reconcileAlertTeams(env(d), T0 + 31 * DAY, stripe({ sub: subscription({ start: S0 + MONTH_S }) }));
  assert.equal(team(d).status, "active");
  assert.equal(team(d).pause_reason, "manual");
  assert.ok(team(d).paused_at);
});

test("S-P2-4: the period start is also read from the subscription (older Stripe API versions)", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const old = (start) => { const s = subscription({ current_period_start: start }); delete s.items.data[0].current_period_start; return s; };
  await webhook(d, "charge.refunded", charge(), { fetch: stripe({ sub: old(S0 - 60) }) });
  assert.equal(team(d).pause_reason, "billing_refund:" + (S0 - 60));
  await webhook(d, "customer.subscription.updated", old(S0 + MONTH_S), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "active");
});

test("S-P2-4: partial, earlier-period, other-customer, and ambiguous refunds do not suspend", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ sub: subscription() });
  assert.equal((await webhook(d, "charge.refunded", charge({ refunded: false, amount_refunded: 100 }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ created: S0 - MONTH_S }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ customer: "cus_other" }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ customer: null }), { fetch })).text, "ignored");
  await seed(d, { sub: "sub_2" });
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch })).text, "ignored");
  assert.equal(team(d).status, "active");
  assert.equal(team(d, 2).status, "active");
});

test("S-P2-4: a chargeback suspends until it is won; a new period or refund does not lift it", { skip }, async () => {
  for (const type of ["charge.dispute.created", "charge.dispute.funds_withdrawn"]) {
    const d = newDb();
    await seed(d);
    const state = { sub: subscription(), charge: charge({ refunded: false }) };
    const fetch = stripe(state);
    const dispute = { id: "dp_1", charge: "ch_1", status: "needs_response" };
    assert.equal((await webhook(d, type, dispute, { fetch })).text, "suspended");
    assert.equal(team(d).status, "inactive");
    await webhook(d, "charge.refunded", charge(), { fetch });
    await webhook(d, "customer.subscription.updated", subscription({ start: S0 + MONTH_S }), { created: S0 + MONTH_S });
    assert.equal(team(d).status, "inactive");
    assert.equal(team(d).pause_reason, "billing_dispute:dp_1");

    assert.equal((await webhook(d, "charge.dispute.closed", { ...dispute, status: "lost" }, { fetch })).text, "ignored");
    assert.equal((await webhook(d, "charge.dispute.closed", { ...dispute, id: "dp_2", status: "won" }, { fetch })).text, "ignored");
    assert.equal(team(d).status, "inactive");
    assert.equal((await webhook(d, "charge.dispute.closed", { ...dispute, status: "won" }, { fetch })).text, "restored");
    assert.equal(team(d).status, "active");
    assert.equal(team(d).pause_reason, null);
  }
});

test("S-P2-4: a dispute inquiry does not suspend", { skip }, async () => {
  const d = newDb();
  await seed(d);
  assert.equal((await webhook(d, "charge.dispute.created", { id: "dp_1", charge: "ch_1", status: "warning_needs_response" })).text, "ignored");
  assert.equal(team(d).status, "active");
});

test("S-P2-4: a failed Stripe read answers 500 and is not recorded, so the retry works", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const dispute = { id: "dp_1", charge: "ch_1", status: "needs_response" };
  const failed = await webhook(d, "charge.dispute.created", dispute, { id: "evt_retry", fetch: stripe({ charge: 403 }) });
  assert.equal(failed.status, 500);
  assert.equal(team(d).status, "active");
  const retry = await webhook(d, "charge.dispute.created", dispute, { id: "evt_retry", fetch: stripe({ charge: charge() }) });
  assert.equal(retry.text, "suspended");
});

test("S-P2-4: cancel still wins over a hold, and a hold never reopens a canceled team", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ sub: subscription(), charge: charge() });
  await webhook(d, "charge.refunded", charge(), { fetch });
  await webhook(d, "customer.subscription.deleted", subscription({ status: "canceled" }), { created: S0 + 5 });
  assert.equal(team(d).status, "canceled");
  assert.ok(team(d).canceled_at);
  assert.equal((await webhook(d, "charge.dispute.created", { id: "dp_1", charge: "ch_1", status: "needs_response" }, { fetch })).text, "ignored");
  assert.equal(team(d).status, "canceled");
});

test("S-P2-4: paused collection and quantity 0 are not entitled, and both recover", { skip }, async () => {
  for (const bad of [{ pause_collection: { behavior: "void" } }, { quantity: 0 }]) {
    const d = newDb();
    await seed(d);
    await webhook(d, "customer.subscription.updated", subscription(bad), { created: S0 + 1 });
    assert.equal(team(d).status, "inactive");
    await webhook(d, "customer.subscription.updated", subscription({ pause_collection: null, quantity: 3 }), { created: S0 + 2 });
    assert.equal(team(d).status, "active");
    await reconcileAlertTeams(env(d), T0 + DAY, stripe({ sub: subscription(bad) }));
    assert.equal(team(d).status, "inactive");

    const fresh = newDb();
    assert.equal((await claim(fresh, { email: PAYER }, { session: session(), sub: subscription(bad) })).status, 400);
    assert.equal(teamCount(fresh), 0);
  }
});

// --- S-P2-5 -------------------------------------------------------------------

test("S-P2-5: an inactive team can view but not change settings, until it is active again", { skip }, async () => {
  const d = newDb();
  await seed(d, { status: "inactive" });
  const before = team(d);
  const manage = (fields) => post(d, "/status/alerts/manage", { token: TOKEN, ...fields });
  const view = await manage({ action: "view" });
  assert.equal(view.status, 200);
  assert.match(await view.text(), /Subscription: not active/);
  for (const action of ["add", "remove", "destination", "confirm", "send_confirm", "pause", "resume"]) {
    const res = await manage({ action, server: "acme/mcp", destination: SLACK });
    assert.equal(res.status, 409, action);
    const html = await res.text();
    assert.match(html, /This subscription is not active/);
    assert.match(html, /billing\.stripe\.com/);
  }
  assert.deepEqual(team(d), before);
  await webhook(d, "customer.subscription.updated", subscription());
  assert.equal((await manage({ action: "destination", destination: SLACK })).status, 200);
});

test("S-P2-5: a settings change racing a refund does not clear the hold", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const prepare = d.prepare.bind(d);
  d.prepare = (sql) => {
    if (sql.startsWith("UPDATE alert_teams SET paused_at = NULL")) {
      d.raw.prepare("UPDATE alert_teams SET status = 'inactive', pause_reason = 'billing_dispute:dp_1'").run();
    }
    return prepare(sql);
  };
  assert.equal((await post(d, "/status/alerts/manage", { token: TOKEN, action: "resume" })).status, 409);
  assert.equal(team(d).pause_reason, "billing_dispute:dp_1");
});
