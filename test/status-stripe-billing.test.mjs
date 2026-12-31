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
const READ_VALUE = "test-only-read-value";
const PAYER = "payer@example.com";
const TOKEN = "m".repeat(43);
const SLACK = "https://hooks.slack.com/services/FAKE/FAKE/FAKE";

const env = (db, extra = {}) => ({ STATUS_DB: db, STRIPE_WEBHOOK_SECRET: SIGNING, STRIPE_ALERTS_API_KEY: READ_VALUE, ALERTS_SECRET_KEY: "test-only-destination-key-not-real", ...extra });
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
  return { id: "ch_1", object: "charge", customer: "cus_1", payment_intent: "pi_1", status: "succeeded", created: S0 - 55, refunded: true, ...extra };
}

const list = (data) => ({ object: "list", data, has_more: false });
const newInvoice = (id, sub) => ({ id, object: "invoice", amount_paid: 4900, parent: { type: "subscription_details", subscription_details: { subscription: sub } } });
const oldInvoice = (id, sub, extra = {}) => ({ id, object: "invoice", amount_paid: 4900, subscription: sub, ...extra });

// One mocked Stripe account. By default ch_1 was paid by pi_1 for invoice in_1
// of sub_1. A number in place of a value is returned as that HTTP status.
//   sub, session  the object, or subs: { id: object }
//   charge        ch_1, or charges: [...]
//   links         { payment intent id: [invoice ids] }
//   invoices      [...]
//   disputes      { dispute id: status }; on: { dispute id: charge id }
//   fail          { endpoint: HTTP status }
//   after         runs after a read was answered but before the caller sees it
function stripe(state, calls = []) {
  return async (url) => {
    const u = new URL(String(url));
    calls.push(String(url));
    const [kind, id] = u.pathname.replace("/v1/", "").replace("checkout/sessions", "sessions").split("/").map(decodeURIComponent);
    const q = (name) => u.searchParams.get(name);
    const invoices = state.invoices ?? [newInvoice("in_1", "sub_1")];
    const links = state.links ?? { pi_1: ["in_1"] };
    const charges = state.charges ?? [state.charge ?? charge({ refunded: false })];
    const disputes = Object.entries(typeof state.disputes === "object" ? state.disputes : { dp_1: "needs_response" }).map(([dp, status]) => ({ id: dp, object: "dispute", charge: state.on?.[dp] ?? "ch_1", status }));
    const one = (items) => (typeof items[0] === "number" ? items[0] : items.find((x) => x.id === id) ?? 404);
    let value = 404;
    if (state.fail?.[kind]) value = state.fail[kind];
    else if (kind === "sessions") value = state.session;
    else if (kind === "subscriptions") value = state.subs?.[id] ?? state.sub ?? subscription();
    else if (kind === "charges") value = id ? one(charges) : list(charges.filter((c) => c.payment_intent === q("payment_intent")));
    else if (kind === "disputes") value = id ? one(disputes) : list(state.disputes ? disputes.filter((x) => x.charge === q("charge")) : []);
    else if (kind === "invoices") value = id ? one(invoices) : list(invoices.filter((x) => (x.subscription ?? x.parent.subscription_details.subscription) === q("subscription")));
    else if (kind === "invoice_payments") {
      const all = Object.entries(links).flatMap(([pi, ids]) => ids.map((invoice) => ({ id: "inpay_" + pi + invoice, object: "invoice_payment", invoice, status: "paid", payment: { type: "payment_intent", payment_intent: pi } })));
      if (q("payment[payment_intent]")) assert.equal(q("payment[type]"), "payment_intent");
      value = list(all.filter((x) => (q("invoice") ? x.invoice === q("invoice") : x.payment.payment_intent === q("payment[payment_intent]"))));
    }
    if (state.after) await state.after(kind, id);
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
  assert.equal(team(d).pause_reason, "billing_refund:" + (S0 - 60) + ":ch_1");
  await webhook(d, "customer.subscription.updated", old(S0 + MONTH_S), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "active");
});

test("S-P2-4: partial, earlier-period, and other-customer refunds do not suspend", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ sub: subscription() });
  assert.equal((await webhook(d, "charge.refunded", charge({ refunded: false, amount_refunded: 100 }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ created: S0 - MONTH_S }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ customer: "cus_other" }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ customer: null }), { fetch })).text, "ignored");
  assert.equal(team(d).status, "active");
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
    state.sub = subscription({ start: S0 + MONTH_S });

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

// --- Review round 2 -------------------------------------------------------------

const dispute = (id = "dp_1", status = "needs_response", ch = "ch_1") => ({ id, object: "dispute", charge: ch, status });
const holds = (d, id = 1) => team(d, id).pause_reason;
const REFUND_1 = "billing_refund:" + (S0 - 60) + ":ch_1";

test("R2-1: dispute closed (won) before created does not leave the team suspended", { skip }, async () => {
  for (const outcome of ["won", "warning_closed"]) {
    for (const type of ["charge.dispute.created", "charge.dispute.funds_withdrawn"]) {
      const d = newDb();
      await seed(d);
      const fetch = stripe({ disputes: { dp_1: outcome } });
      assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", outcome), { fetch })).text, "ignored");
      assert.equal((await webhook(d, type, dispute(), { fetch })).text, "ignored");
      assert.equal(team(d).status, "active", type + " after " + outcome);
      assert.equal(holds(d), null);
    }
  }
});

test("R2-1: funds_withdrawn after created and closed (won) does not suspend again", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const state = { disputes: { dp_1: "needs_response" } };
  const fetch = stripe(state);
  assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch })).text, "suspended");
  state.disputes.dp_1 = "won";
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "won"), { fetch })).text, "restored");
  assert.equal((await webhook(d, "charge.dispute.funds_withdrawn", dispute(), { fetch })).text, "ignored");
  assert.equal(team(d).status, "active");
});

test("R2-1: a dispute that closes between the Stripe read and the hold write is released", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const state = { disputes: { dp_1: "needs_response" } };
  let reads = 0;
  state.after = async (kind) => {
    if (kind !== "disputes" || ++reads !== 1) return;
    state.disputes.dp_1 = "won";
    assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "won"), { fetch: stripe(state) })).text, "ignored");
  };
  assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch: stripe(state) })).text, "restored");
  assert.equal(team(d).status, "active");
  assert.equal(holds(d), null);
});

test("R2-1: if the check after the hold write fails, the retry releases a dispute that was won", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const state = { disputes: { dp_1: "needs_response" }, fail: {} };
  state.after = (kind) => { if (kind === "disputes") state.fail = { disputes: 503 }; };
  assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch: stripe(state), id: "evt_again" })).status, 500);
  assert.equal(team(d).status, "inactive");
  const later = stripe({ disputes: { dp_1: "won" } });
  assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch: later, id: "evt_again" })).text, "restored");
  assert.equal(team(d).status, "active");
});

test("R2-1: a lost dispute still suspends when its events arrive out of order", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ disputes: { dp_1: "lost" } });
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "lost"), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch })).text, "suspended");
  assert.equal(team(d).status, "inactive");
});

test("R2-2: refund of an unrelated charge for the same customer does not suspend", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const calls = [];
  const state = { invoices: [newInvoice("in_1", "sub_1"), newInvoice("in_other", "sub_other"), newInvoice("in_one_off", null)], links: { pi_1: ["in_1"], pi_other: ["in_other"], pi_one_off: ["in_one_off"] } };
  const fetch = stripe(state, calls);
  for (const payment_intent of [null, "pi_no_invoice", "pi_other", "pi_one_off"]) {
    assert.equal((await webhook(d, "charge.refunded", charge({ id: "ch_other", payment_intent }), { fetch })).text, "ignored", String(payment_intent));
    assert.equal(team(d).status, "active");
  }
  assert.ok(calls.some((url) => url.includes("/v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_other")));
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch })).text, "suspended", "the subscription's own charge still counts");
  assert.equal(team(d).status, "inactive");
  assert.equal(holds(d), REFUND_1);
});

test("R2-2: dispute on an unrelated charge for the same customer does not suspend", { skip }, async () => {
  const d = newDb();
  await seed(d);
  for (const payment_intent of [null, "pi_no_invoice"]) {
    const fetch = stripe({ charge: charge({ refunded: false, payment_intent }) });
    assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch })).text, "ignored");
    assert.equal(team(d).status, "active");
  }
});

test("R2-2: a customer with several teams loses only the one that was refunded", { skip }, async () => {
  const d = newDb();
  await seed(d);
  await seed(d, { sub: "sub_2" });
  const state = { subs: { sub_2: subscription({ id: "sub_2" }) }, invoices: [newInvoice("in_1", "sub_1"), newInvoice("in_2", "sub_2")], links: { pi_1: ["in_1"], pi_2: ["in_2"] } };
  assert.equal((await webhook(d, "charge.refunded", charge({ id: "ch_2", payment_intent: "pi_2" }), { fetch: stripe(state) })).text, "suspended");
  assert.equal(team(d).status, "active");
  assert.equal(team(d, 2).status, "inactive");
});

test("R2-2: older Stripe API shapes (charge.invoice and invoice.subscription) still work", { skip }, async () => {
  const invoices = [oldInvoice("in_1", "sub_1"), oldInvoice("in_other", "sub_other")];
  const fail = { invoice_payments: 404 };
  const d = newDb();
  await seed(d);
  const fetch = stripe({ invoices, fail, charge: charge({ refunded: false, invoice: "in_1" }) });
  assert.equal((await webhook(d, "charge.refunded", charge({ invoice: "in_other" }), { fetch })).text, "ignored");
  assert.equal((await webhook(d, "charge.refunded", charge({ invoice: null }), { fetch })).text, "ignored");
  assert.equal(team(d).status, "active");
  assert.equal((await webhook(d, "charge.refunded", charge({ invoice: "in_1" }), { fetch })).text, "suspended");

  const d2 = newDb();
  await seed(d2);
  assert.equal((await webhook(d2, "charge.dispute.created", dispute(), { fetch })).text, "suspended");
});

test("R2-2: a failed or malformed lookup answers 500, changes nothing, and is retried", { skip }, async () => {
  const bad = [
    { fail: { invoice_payments: 403 } }, { fail: { invoice_payments: 404 } }, { fail: { invoice_payments: 429 } }, { fail: { invoices: 500 } }, { fail: { invoices: 404 } },
    { links: { pi_1: [undefined] } },
  ];
  for (const state of bad) {
    const d = newDb();
    await seed(d);
    const before = team(d);
    for (const [type, object] of [["charge.refunded", charge()], ["charge.dispute.created", dispute()]]) {
      const id = "evt_lookup_" + type;
      assert.equal((await webhook(d, type, object, { fetch: stripe(state), id })).status, 500, JSON.stringify(state));
      assert.deepEqual(team(d), before);
      assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_stripe_events").get().n, 0);
    }
    assert.equal((await webhook(d, "charge.refunded", charge(), { fetch: stripe({}), id: "evt_lookup_charge.refunded" })).text, "suspended");
  }
  const d = newDb();
  await seed(d);
  const notAList = async (url) => (url.includes("invoice_payments") ? Response.json({ id: "x", data: [] }) : stripe({})(url));
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch: notAList })).status, 500);
  for (const fail of [{ disputes: 403 }, { disputes: 404 }]) {
    assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch: stripe({ fail }) })).status, 500);
  }
  assert.equal(team(d).status, "active");
});

test("R2-2: a list of invoice payments is read past its first page", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const base = stripe({ invoices: [newInvoice("in_1", "sub_1"), newInvoice("in_0", "sub_other")] });
  const payment = (id, invoice) => ({ id, invoice, payment: { type: "payment_intent", payment_intent: "pi_1" } });
  const fetch = async (url) => {
    if (!url.includes("invoice_payments")) return base(url);
    const second = url.includes("starting_after=inpay_0");
    return Response.json({ object: "list", has_more: !second, data: [second ? payment("inpay_1", "in_1") : payment("inpay_0", "in_0")] });
  };
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch })).text, "suspended");
});

test("R2-3: with two disputes, winning one keeps the team suspended until the other is won", { skip }, async () => {
  for (const order of [["dp_1", "dp_2"], ["dp_2", "dp_1"]]) {
    const d = newDb();
    await seed(d);
    const fetch = stripe({ disputes: { dp_1: "needs_response", dp_2: "needs_response" } });
    await webhook(d, "charge.dispute.created", dispute("dp_1"), { fetch });
    await webhook(d, "charge.dispute.created", dispute("dp_2"), { fetch });
    await webhook(d, "charge.dispute.funds_withdrawn", dispute("dp_2"), { fetch });
    assert.equal(holds(d), "billing_dispute:dp_1 billing_dispute:dp_2");
    assert.equal((await webhook(d, "charge.dispute.closed", dispute(order[0], "won"), { fetch })).text, "still_held");
    assert.equal(team(d).status, "inactive");
    assert.equal(holds(d), "billing_dispute:" + order[1]);
    await reconcileAlertTeams(env(d), T0 + DAY, fetch);
    assert.equal(team(d).status, "inactive");
    assert.equal((await webhook(d, "charge.dispute.closed", dispute(order[1], "won"), { fetch })).text, "restored");
    assert.equal(team(d).status, "active");
    assert.equal(holds(d), null);
  }
});

test("R2-3: a refund and a dispute together hold until the dispute is won and a new period starts", { skip }, async () => {
  for (const refundFirst of [true, false]) {
    const d = newDb();
    await seed(d);
    const fetch = stripe({ disputes: { dp_1: "needs_response" } });
    const steps = [() => webhook(d, "charge.refunded", charge(), { fetch }), () => webhook(d, "charge.dispute.created", dispute(), { fetch })];
    for (const step of refundFirst ? steps : steps.reverse()) assert.equal((await step()).text, "suspended");
    assert.deepEqual(holds(d).split(" ").sort(), ["billing_dispute:dp_1", REFUND_1]);

    assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "won"), { fetch })).text, "still_held");
    assert.equal(team(d).status, "inactive");
    assert.equal(holds(d), REFUND_1);
    await webhook(d, "customer.subscription.updated", subscription(), { created: S0 + 10 });
    assert.equal(team(d).status, "inactive");
    await webhook(d, "customer.subscription.updated", subscription({ start: S0 + MONTH_S }), { created: S0 + MONTH_S });
    assert.equal(team(d).status, "active");
    assert.equal(holds(d), null);
  }
});

test("R2-3: winning a dispute in a later period also clears the older refund hold", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const state = { disputes: { dp_1: "needs_response" } };
  await webhook(d, "charge.dispute.created", dispute(), { fetch: stripe(state) });
  await webhook(d, "charge.refunded", charge(), { fetch: stripe(state) });
  state.sub = subscription({ start: S0 + MONTH_S });
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "won"), { fetch: stripe(state) })).text, "restored");
  assert.equal(team(d).status, "active");
});

test("R2-3: a lost dispute keeps its hold when another dispute is won", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ disputes: { dp_1: "needs_response", dp_2: "needs_response" } });
  await webhook(d, "charge.dispute.created", dispute("dp_1"), { fetch });
  await webhook(d, "charge.dispute.created", dispute("dp_2"), { fetch });
  await webhook(d, "charge.dispute.closed", dispute("dp_1", "lost"), { fetch });
  await webhook(d, "charge.dispute.closed", dispute("dp_2", "won"), { fetch });
  await webhook(d, "customer.subscription.updated", subscription({ start: S0 + MONTH_S }), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "inactive");
  assert.equal(holds(d), "billing_dispute:dp_1");
});

test("R2-3: holds stored in the old single-value formats still work and combine with new ones", { skip }, async () => {
  const set = (d, reason) => d.raw.prepare("UPDATE alert_teams SET status = 'inactive', pause_reason = ?").run(reason);
  const d = newDb();
  await seed(d);
  const fetch = stripe({ disputes: { dp_2: "needs_response" } });
  set(d, "billing_refund:" + (S0 - 60));
  await webhook(d, "customer.subscription.updated", subscription(), { created: S0 + 1 });
  assert.equal(team(d).status, "inactive");
  await webhook(d, "charge.dispute.created", dispute("dp_2"), { fetch });
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_2", "won"), { fetch })).text, "still_held");
  await webhook(d, "customer.subscription.updated", subscription({ start: S0 + MONTH_S }), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "active");

  set(d, "billing_dispute:dp_1");
  await webhook(d, "charge.dispute.created", dispute("dp_2"), { fetch });
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_1", "won"), { fetch })).text, "still_held");
  assert.equal((await webhook(d, "charge.dispute.closed", dispute("dp_2", "won"), { fetch })).text, "restored");
});

test("R2-3: webhooks that write at the same time do not lose each other's holds", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const fetch = stripe({ disputes: { dp_1: "needs_response", dp_2: "needs_response" } });
  const results = await Promise.all([
    webhook(d, "charge.dispute.created", dispute("dp_1"), { fetch }),
    webhook(d, "charge.dispute.created", dispute("dp_2"), { fetch }),
    webhook(d, "charge.refunded", charge(), { fetch }),
  ]);
  assert.deepEqual(results.map((r) => r.text), ["suspended", "suspended", "suspended"]);
  assert.deepEqual(holds(d).split(" ").sort(), ["billing_dispute:dp_1", "billing_dispute:dp_2", REFUND_1]);

  // A refund that lands while a won dispute is being released is kept.
  const d2 = newDb();
  await seed(d2);
  await webhook(d2, "charge.dispute.created", dispute(), { fetch });
  const state = {};
  let done = false;
  state.after = async (kind) => {
    if (kind !== "subscriptions" || done) return;
    done = true;
    await webhook(d2, "charge.refunded", charge(), { fetch });
  };
  assert.equal((await webhook(d2, "charge.dispute.closed", dispute("dp_1", "won"), { fetch: stripe(state) })).text, "still_held");
  assert.equal(team(d2).status, "inactive");
  assert.equal(holds(d2), REFUND_1);
});

test("R2-3: stored holds are bounded, and too many disputes fail closed", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const ids = Array.from({ length: 25 }, (_, i) => "dp_n" + i);
  const fetch = stripe({ disputes: Object.fromEntries(ids.map((id) => [id, "needs_response"])) });
  const log = console.error;
  console.error = () => {};
  try {
    for (const id of ids) await webhook(d, "charge.dispute.created", dispute(id), { fetch });
  } finally {
    console.error = log;
  }
  for (let i = 0; i < 10; i++) await webhook(d, "charge.refunded", charge({ id: "ch_n" + i }), { fetch });
  assert.equal(holds(d).split(" ").length, 20 + 1 + 5);
  for (const id of ids) await webhook(d, "charge.dispute.closed", dispute(id, "won"), { fetch });
  await webhook(d, "customer.subscription.updated", subscription({ start: S0 + MONTH_S }), { created: S0 + MONTH_S });
  assert.equal(team(d).status, "inactive");
  assert.equal(holds(d), "billing_dispute:overflow");
});

test("R2-3: pause, resume, and replacing the destination cannot clear billing holds", { skip }, async () => {
  for (const [action, pattern] of [["pause", /^UPDATE alert_teams SET paused_at = COALESCE/], ["resume", /^UPDATE alert_teams SET paused_at = NULL/], ["destination", /^UPDATE alert_teams SET channel/]]) {
    for (const status of ["inactive", "active"]) {
      const d = newDb();
      await seed(d);
      const two = "billing_dispute:dp_1 " + REFUND_1;
      const prepare = d.prepare.bind(d);
      d.prepare = (sql) => {
        if (pattern.test(sql)) d.raw.prepare("UPDATE alert_teams SET status = ?, pause_reason = ?").run(status, two);
        return prepare(sql);
      };
      const res = await post(d, "/status/alerts/manage", { token: TOKEN, action, destination: SLACK });
      assert.equal(res.status, 409, action);
      assert.equal(holds(d), two);
      assert.equal(team(d).channel, null);
      assert.equal(team(d).paused_at, null);
    }
  }
});

test("R2-4: a full refund before the claim refuses the claim", { skip }, async () => {
  const d = newDb();
  const state = { session: session(), charge: charge() };
  assert.equal((await webhook(d, "charge.refunded", charge(), { fetch: stripe(state) })).text, "ignored");
  const res = await claim(d, { email: PAYER }, state);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.match(await res.text(), /refunded or is disputed/);
  assert.equal(teamCount(d), 0);
});

test("R2-4: an open or lost dispute before the claim refuses it; a won dispute or an inquiry does not", { skip }, async () => {
  for (const [status, expected] of [["needs_response", 400], ["under_review", 400], ["lost", 400], ["won", 303], ["warning_closed", 303], ["warning_needs_response", 303]]) {
    const d = newDb();
    const state = { session: session(), disputes: { dp_1: status } };
    if (expected === 400) assert.equal((await webhook(d, "charge.dispute.created", dispute(), { fetch: stripe(state) })).text, "ignored");
    assert.equal((await claim(d, { email: PAYER }, state)).status, expected, status);
    assert.equal(teamCount(d), expected === 303 ? 1 : 0, status);
    if (expected === 303) assert.equal(team(d).status, "active");
  }
});

test("R2-4: a claim refused for an open dispute works after the dispute is won", { skip }, async () => {
  const d = newDb();
  const state = { session: session(), disputes: { dp_1: "needs_response" } };
  assert.equal((await claim(d, { email: PAYER }, state)).status, 400);
  state.disputes.dp_1 = "won";
  assert.equal((await claim(d, { email: PAYER }, state)).status, 303);
});

test("R2-4: normal claims, partial refunds, and other charges of the customer still succeed", { skip }, async () => {
  const other = charge({ id: "ch_other", payment_intent: "pi_other" });
  const cases = [
    {}, { charge: charge({ refunded: false, amount_refunded: 100 }) }, { charges: [charge({ refunded: false }), other], disputes: { dp_1: "lost" }, on: { dp_1: "ch_other" } },
    { invoices: [oldInvoice("in_1", "sub_1", { payment_intent: "pi_1" })], fail: { invoice_payments: 404 } },
    { invoices: [{ ...newInvoice("in_1", "sub_1"), amount_paid: 0 }], links: {} },
  ];
  for (const extra of cases) {
    const d = newDb();
    const res = await claim(d, { email: PAYER }, { session: session(), ...extra });
    assert.equal(res.status, 303, JSON.stringify(extra));
    assert.equal(team(d).status, "active");
  }
  const old = { invoices: [oldInvoice("in_1", "sub_1", { charge: "ch_1" })], fail: { invoice_payments: 404 }, charge: charge() };
  assert.equal((await claim(newDb(), { email: PAYER }, { session: session(), ...old })).status, 400, "older API versions see the refund too");
});

test("R2-4: failed or incomplete Stripe reads at claim answer 503 and leave no team", { skip }, async () => {
  const cases = [
    ...["invoices", "invoice_payments", "charges", "disputes"].flatMap((kind) => [403, 404, 429, 500].map((code) => ({ fail: { [kind]: code } }))),
    { invoices: [] }, { links: {} }, { charges: [] },
  ];
  for (const extra of cases) {
    const d = newDb();
    const res = await claim(d, { email: PAYER }, { session: session(), ...extra });
    assert.equal(res.status, 503, JSON.stringify(extra));
    assert.match(await res.text(), /try again later/);
    assert.equal(teamCount(d), 0);
    assert.equal((await claim(d, { email: PAYER })).status, 303);
  }
});

test("R2-4: a refund that arrives while the claim is being checked is not lost", { skip }, async () => {
  const d = newDb();
  const state = { session: session() };
  let result;
  state.after = async (kind) => {
    if (kind !== "disputes" || result) return;
    result = await webhook(d, "charge.refunded", charge(), { fetch: stripe({}) });
  };
  const res = await claim(d, { email: PAYER }, state);
  assert.equal(result.text, "suspended");
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(team(d).status, "inactive");
  assert.equal(team(d).claimed_at, null);
});

test("R2-5: an empty customer_details.email falls back to customer_email", { skip }, async () => {
  for (const email of ["", "  "]) {
    const d = newDb();
    const res = await claim(d, { email: PAYER }, { session: session({ customer_details: { email }, customer_email: PAYER }) });
    assert.equal(res.status, 303);
    assert.equal(teamCount(d), 1);
  }
});

test("R2-6: add, remove, and Slack confirm do nothing when a suspension lands first", { skip }, async () => {
  const cases = [["add", /^INSERT OR IGNORE INTO alert_watches/], ["remove", /^DELETE FROM alert_watches/], ["confirm", /^UPDATE alert_teams SET destination_verified_at/]];
  for (const [action, pattern] of cases) {
    const d = newDb();
    await seed(d);
    for (const name of ["acme/one", "acme/two"]) {
      d.raw.prepare("INSERT INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, 0, ?)").run(name, name.replace("/", "-"), new Date(T0).toISOString());
      d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', 'acme.example.com', ?)").run(name, "https://acme.example.com/" + name, new Date(T0).toISOString());
    }
    const manage = (fields) => post(d, "/status/alerts/manage", { token: TOKEN, ...fields });
    assert.equal((await manage({ action: "add", server: "acme/one" })).status, 200);
    assert.equal((await manage({ action: "add", server: "acme/one" })).status, 200, "adding twice is not a refusal");
    assert.equal((await manage({ action: "remove", server: "acme/none" })).status, 200);
    assert.equal((await manage({ action: "destination", destination: SLACK })).status, 200);
    const prepare = d.prepare.bind(d);
    d.prepare = (sql) => {
      if (pattern.test(sql)) d.raw.prepare("UPDATE alert_teams SET status = 'inactive', pause_reason = 'billing_dispute:dp_1'").run();
      return prepare(sql);
    };
    const res = await manage({ action, server: action === "add" ? "acme/two" : "acme/one" });
    assert.equal(res.status, 409, action);
    assert.match(await res.text(), /This subscription is not active/);
    assert.deepEqual(d.raw.prepare("SELECT server_name FROM alert_watches").all().map((r) => r.server_name), ["acme/one"]);
    assert.equal(team(d).destination_verified_at, null);
  }
});

test("R2-7: a pause in the same second as an active event applies at once, in both orders", { skip }, async () => {
  const active = subscription();
  const paused = subscription({ pause_collection: { behavior: "void" } });
  for (const [first, second, current, expected] of [
    [active, paused, paused, "inactive"],
    [paused, active, paused, "inactive"],
    [active, paused, active, "active"],
    [paused, active, active, "active"],
  ]) {
    const d = newDb();
    await seed(d);
    await webhook(d, "customer.subscription.updated", first, { created: S0 + 5 });
    assert.equal((await webhook(d, "customer.subscription.updated", second, { created: S0 + 5, fetch: stripe({ sub: current }) })).status, 200);
    assert.equal(team(d).status, expected);
  }
});

test("R2-7: a same-second change is retried when Stripe cannot be read, and an older event stays stale", { skip }, async () => {
  const d = newDb();
  await seed(d);
  const paused = subscription({ pause_collection: { behavior: "void" } });
  await webhook(d, "customer.subscription.updated", subscription(), { created: S0 + 5 });
  assert.equal((await webhook(d, "customer.subscription.updated", paused, { created: S0 + 5, id: "evt_tie", fetch: stripe({ fail: { subscriptions: 503 } }) })).status, 500);
  assert.equal(team(d).status, "active");
  assert.equal((await webhook(d, "customer.subscription.updated", paused, { created: S0 + 5, id: "evt_tie", fetch: stripe({ sub: paused }) })).text, "updated");
  assert.equal(team(d).status, "inactive");
  assert.equal((await webhook(d, "customer.subscription.updated", subscription(), { created: S0 + 4 })).text, "stale");
  assert.equal(team(d).status, "inactive");
});

test("R2-8: the placeholder Slack URL passes the format check", async () => {
  const { isSlackWebhookUrl } = await import("../status/src/alerts.mjs");
  assert.equal(isSlackWebhookUrl(SLACK), true);
});
