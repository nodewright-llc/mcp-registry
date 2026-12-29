// Reviewer round 1 fixes for Team Drift Alerts PR 2. Stripe is mocked.

import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import {
  DRIFT_ALERTS_PRICE_ID,
  DRIFT_ALERTS_PRODUCT_ID,
  deleteCanceledAlertTeams,
  verifyStripeSignature,
} from "../status/src/alerts-setup.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
import { privacyHtml } from "../remote/site-pages.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-29T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const SIGNING = "test-only-webhook-signing-value";
const READ_VALUE = "test-only-stripe-read-value";
const SECRET = "test-only-destination-key-not-real";
const ORIGIN = "https://mcp.nodewright.com";

const env = (d, extra = {}) => ({ STATUS_DB: d, STRIPE_WEBHOOK_SECRET: SIGNING, STRIPE_ALERTS_API_KEY: READ_VALUE, ALERTS_SECRET_KEY: SECRET, ...extra });
const db = () => createFakeD1(sqlite);
const teams = (d) => d.raw.prepare("SELECT * FROM alert_teams ORDER BY id").all().map((r) => ({ ...r }));
const events = (d) => d.raw.prepare("SELECT COUNT(*) AS n FROM alert_stripe_events").get().n;

async function sign(body, t, secret = SIGNING) {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let seq = 0;
async function postEvent(d, event, { nowMs = T0, fetchImpl, extraEnv = {} } = {}) {
  const body = JSON.stringify(event);
  const t = Math.floor(nowMs / 1000);
  return handleStatusRequest(
    new Request(ORIGIN + "/status/alerts/stripe", { method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": "t=" + t + ",v1=" + (await sign(body, t)) } }),
    env(d, extraEnv),
    {},
    { now: () => nowMs, fetch: fetchImpl ?? (async (url) => {
      if (String(event.type).startsWith("customer.subscription.") && String(url).includes("/subscriptions/")) return Response.json(event.data.object);
      throw new Error("no network");
    }) },
  );
}

function subEvent(type, { id = "evt_r" + ++seq, sub = "sub_1", status = "active", price = DRIFT_ALERTS_PRICE_ID, product = "prod_other", created = Math.floor(T0 / 1000), livemode = true } = {}) {
  return { id, type, created, livemode, data: { object: { id: sub, object: "subscription", status, customer: "cus_1", items: { data: [{ price: { id: price, product } }] } } } };
}

function checkoutEvent(type, { id = "evt_c" + ++seq, payment_status = "paid", livemode = true, created = Math.floor(T0 / 1000) } = {}) {
  return { id, type, created, livemode, data: { object: { id: "cs_test_12345678", subscription: "sub_1", mode: "subscription", payment_status } } };
}

function paidSession(extra = {}) {
  return {
    id: "cs_test_12345678",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    livemode: true,
    created: Math.floor(T0 / 1000),
    customer: "cus_1",
    subscription: { id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] } },
    line_items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
    ...extra,
  };
}

function stripeFetch(handler) {
  return async (url, init) => handler(String(url), init);
}

function form(path, fields, headers = { origin: ORIGIN }) {
  return new Request(ORIGIN + path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  });
}

async function claim(d, session = paidSession(), extraEnv = {}) {
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id }), env(d, extraEnv), {}, { now: () => T0, fetch: async () => Response.json(session) });
  const html = await res.text();
  return { res, html, manage: html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1], unsub: html.match(/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1] };
}

test("1: private pages send Referrer-Policy same-origin, and Origin null is rejected", { skip }, async () => {
  const d = db();
  const res = await handleStatusRequest(new Request(ORIGIN + "/status/alerts"), env(d), {}, { now: () => T0 });
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  const nul = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678" }, { origin: "null" }), env(d), {}, { now: () => T0, fetch: async () => Response.json(paidSession()) });
  assert.equal(nul.status, 403);
  const ok = await claim(d);
  assert.equal(ok.res.status, 200);
});

test("2: Stripe 429, 502, network errors, soft errors, and timeouts return 500 and do not record the event", { skip }, async () => {
  const cases = [
    async () => new Response("slow", { status: 429 }),
    async () => new Response("bad", { status: 502 }),
    async () => { throw new TypeError("network"); },
    async () => Response.json({ error: { message: "soft" } }),
    async () => Response.json({ object: "subscription" }),
  ];
  for (const handler of cases) {
    const d = db();
    const ev = checkoutEvent("checkout.session.completed");
    const res = await postEvent(d, ev, { fetchImpl: stripeFetch(handler) });
    assert.equal(res.status, 500);
    assert.equal(events(d), 0);
    assert.equal(teams(d).length, 0);
    const retry = await postEvent(d, ev, { fetchImpl: async (url) => Response.json(String(url).includes("/subscriptions/") ? paidSession().subscription : paidSession()) });
    assert.equal(await retry.text(), "linked");
    assert.equal(events(d), 1);
    assert.equal(teams(d)[0].stripe_checkout_session_id, "cs_test_12345678");
  }
  const missing = db();
  const res = await postEvent(missing, checkoutEvent("checkout.session.completed"), { extraEnv: { STRIPE_ALERTS_API_KEY: "" } });
  assert.equal(res.status, 503);
  assert.equal(events(missing), 0);
});

test("2: stripeGet aborts a hung Stripe request", { skip }, async () => {
  const d = db();
  let sawSignal = false;
  const fetchImpl = async (_url, init) => {
    sawSignal = Boolean(init?.signal);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
    });
  };
  const started = Date.now();
  const res = await postEvent(d, checkoutEvent("checkout.session.completed"), { fetchImpl });
  assert.equal(sawSignal, true);
  assert.equal(res.status, 500);
  assert.equal(events(d), 0);
  assert.ok(Date.now() - started < 15000);
});

test("2: Stripe 404 is final and the event is recorded", { skip }, async () => {
  const d = db();
  const res = await postEvent(d, checkoutEvent("checkout.session.completed"), { fetchImpl: async () => new Response("missing", { status: 404 }) });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "not_found");
  assert.equal(events(d), 1);
});

test("3: a $0 price on the Drift Alerts product does not create a team, and test mode is always ignored", { skip }, async () => {
  const d = db();
  const free = subEvent("customer.subscription.created", { price: "price_free_0", product: DRIFT_ALERTS_PRODUCT_ID });
  assert.equal(await (await postEvent(d, free)).text(), "other_product");
  assert.equal(teams(d).length, 0);

  const testMode = db();
  const ev = subEvent("customer.subscription.created", { livemode: false });
  assert.equal(await (await postEvent(testMode, ev)).text(), "livemode ignored");
  assert.equal(teams(testMode).length, 0);
  assert.equal(await (await postEvent(testMode, ev, { extraEnv: { ALERTS_STRIPE_TEST_MODE: "on" } })).text(), "livemode ignored");
  assert.equal(teams(testMode).length, 0);

  const claimDb = db();
  const productOnly = paidSession({ line_items: { data: [{ price: { id: "price_free_0", product: DRIFT_ALERTS_PRODUCT_ID } }] } });
  assert.equal((await claim(claimDb, productOnly)).res.status, 400);
  assert.equal((await claim(claimDb, paidSession({ livemode: false }))).res.status, 400);
  assert.equal(teams(claimDb).length, 0);
  assert.equal((await claim(claimDb, paidSession({ livemode: false }), { ALERTS_STRIPE_TEST_MODE: "on" })).res.status, 400);
});

test("4: product switch revokes access, same-second cancel stays canceled, older events do not win", { skip }, async () => {
  const d = db();
  await postEvent(d, subEvent("customer.subscription.created", { created: 1000 }));
  assert.equal(teams(d)[0].status, "active");
  await postEvent(d, subEvent("customer.subscription.updated", { price: "price_other", created: 1001 }));
  assert.equal(teams(d)[0].status, "inactive");

  const same = db();
  await postEvent(same, subEvent("customer.subscription.created", { created: 2000 }));
  await postEvent(same, subEvent("customer.subscription.deleted", { status: "canceled", created: 2005 }));
  await postEvent(same, subEvent("customer.subscription.updated", { status: "active", created: 2005 }));
  assert.equal(teams(same)[0].status, "canceled");
  assert.ok(teams(same)[0].canceled_at);

  const order = db();
  await postEvent(order, subEvent("customer.subscription.created", { created: 3000 }));
  await postEvent(order, subEvent("customer.subscription.updated", { status: "past_due", created: 3010 }));
  assert.equal(teams(order)[0].status, "inactive");
  await postEvent(order, subEvent("customer.subscription.updated", { status: "active", created: 3005 }));
  assert.equal(teams(order)[0].status, "inactive");
});

test("5: unpaid checkout.session.completed does not link; async_payment_succeeded does once paid", { skip }, async () => {
  const d = db();
  await postEvent(d, subEvent("customer.subscription.created"));
  assert.equal(await (await postEvent(d, checkoutEvent("checkout.session.completed", { payment_status: "unpaid" }))).text(), "unpaid");
  assert.equal(teams(d)[0].stripe_checkout_session_id, null);
  assert.equal(await (await postEvent(d, checkoutEvent("checkout.session.async_payment_succeeded", { payment_status: "paid" }))).text(), "linked");
  assert.equal(teams(d)[0].stripe_checkout_session_id, "cs_test_12345678");
});

test("6: deletion keeps active and reactivated teams, and deletes at most 100", { skip }, async () => {
  const d = db();
  const old = iso(T0 - 40 * DAY);
  d.raw.prepare("INSERT INTO alert_teams (stripe_subscription_id, status, created_at, canceled_at) VALUES ('sub_active', 'active', ?, ?)").run(iso(T0), old);
  d.raw.prepare("INSERT INTO alert_teams (stripe_subscription_id, status, created_at, canceled_at) VALUES ('sub_old', 'canceled', ?, ?)").run(iso(T0), old);
  assert.equal((await deleteCanceledAlertTeams(d, T0)).deleted, 1);
  assert.deepEqual(teams(d).map((t) => t.stripe_subscription_id), ["sub_active"]);

  const race = db();
  race.raw.prepare("INSERT INTO alert_teams (stripe_subscription_id, status, created_at, canceled_at) VALUES ('sub_race', 'canceled', ?, ?)").run(iso(T0), old);
  const realBatch = race.batch.bind(race);
  race.batch = async (stmts) => {
    race.raw.prepare("UPDATE alert_teams SET status = 'active', canceled_at = NULL WHERE stripe_subscription_id = 'sub_race'").run();
    return realBatch(stmts);
  };
  assert.equal((await deleteCanceledAlertTeams(race, T0)).deleted, 0);
  assert.equal(teams(race).length, 1);

  const many = db();
  for (let i = 0; i < 101; i++) {
    many.raw.prepare("INSERT INTO alert_teams (stripe_subscription_id, status, created_at, canceled_at) VALUES (?, 'canceled', ?, ?)").run("sub_m" + i, iso(T0), old);
  }
  assert.equal((await deleteCanceledAlertTeams(many, T0)).deleted, 100);
  assert.equal(teams(many).length, 1);
});

test("7: unsubscribe POST fails closed without origin headers, rejects cross-site posts, and bad tokens are 400", { skip }, async () => {
  const d = db();
  const { unsub } = await claim(d);
  const bare = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: unsub }, {}), env(d), {}, { now: () => T0 });
  assert.equal(bare.status, 403);
  const cross = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: unsub }, { origin: "https://evil.example" }), env(d), {}, { now: () => T0 });
  assert.equal(cross.status, 403);
  assert.equal(teams(d)[0].unsubscribed_at, null);
  const site = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: unsub }, { "sec-fetch-site": "same-origin" }), env(d), {}, { now: () => T0 });
  assert.equal(site.status, 200);
  const badGet = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + "a".repeat(43)), env(d), {}, { now: () => T0 });
  assert.equal(badGet.status, 400);
  const badPost = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: "a".repeat(43) }), env(d), {}, { now: () => T0 });
  assert.equal(badPost.status, 400);
  const manageBare = await handleStatusRequest(form("/status/alerts/manage", { token: "a".repeat(43), action: "view" }, {}), env(d), {}, { now: () => T0 });
  assert.equal(manageBare.status, 403);
});

test("8: privacy has no draft markers, and cancel copy links the portal, support, and /terms#paid", { skip }, async () => {
  const html = privacyHtml();
  assert.doesNotMatch(html, /\(draft\)/);
  assert.doesNotMatch(html, /Draft wording for review/);
  assert.match(html, /does not store personal data for free use/);
  assert.doesNotMatch(html, /does not knowingly store personal data/);
  assert.doesNotMatch(html, /email address/);
  assert.doesNotMatch(html, /[\u2013\u2014]/);
  const d = db();
  const { html: manageHtml, unsub } = await claim(d);
  for (const page of [manageHtml, await (await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + unsub), env(d), {}, { now: () => T0 })).text()]) {
    assert.match(page, /href="\/terms#paid"/);
    assert.match(page, /support@nodewright.com/);
    assert.match(page, /billing\.stripe\.com\/p\/login\/7sY8wO59H4DQc5dekxf7i00/);
    assert.doesNotMatch(page, /receipt email/);
  }
});

test("9: a canceled team can view the manage page but cannot change settings", { skip }, async () => {
  const d = db();
  const { manage } = await claim(d);
  d.raw.prepare("UPDATE alert_teams SET status = 'canceled', canceled_at = ?").run(iso(T0));
  const view = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "view" }), env(d), {}, { now: () => T0 });
  assert.equal(view.status, 200);
  assert.match(await view.text(), /Subscription: canceled/);
  const change = await handleStatusRequest(form("/status/alerts/manage", { token: manage, action: "add", server: "x" }), env(d), {}, { now: () => T0 });
  assert.equal(change.status, 409);
});

test("10: landing token input is type=password", { skip }, async () => {
  const d = db();
  const html = await (await handleStatusRequest(new Request(ORIGIN + "/status/alerts"), env(d), {}, { now: () => T0 })).text();
  assert.match(html, /<input type="password" name="token"/);
});

test("11: claim returns 503 when secrets are missing or Stripe fails", { skip }, async () => {
  const d = db();
  const noKey = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678" }), env(d, { STRIPE_ALERTS_API_KEY: "" }), {}, { now: () => T0 });
  assert.equal(noKey.status, 503);
  const down = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678" }), env(d), {}, { now: () => T0, fetch: async () => new Response("no", { status: 502 }) });
  assert.equal(down.status, 503);
});

test("12: NaN tolerance fails closed, and oversized multibyte form bodies return 413", { skip }, async () => {
  const body = "{\"id\":\"evt_1\"}";
  const t = Math.floor(T0 / 1000);
  const header = "t=" + t + ",v1=" + (await sign(body, t));
  assert.equal(await verifyStripeSignature(body, header, SIGNING, T0, Number.NaN), false);
  const d = db();
  const big = "destination=" + "é".repeat(140 * 1024);
  const res = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/manage", { method: "POST", body: big, headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN } }), env(d), {}, { now: () => T0 });
  assert.equal(res.status, 413);
});

test("r2 1: a subscription switched to another price and then canceled is deleted after 30 days", { skip }, async () => {
  for (const type of ["customer.subscription.deleted", "customer.subscription.updated"]) {
    const d = db();
    await postEvent(d, subEvent("customer.subscription.created", { created: 1000 }));
    await postEvent(d, subEvent("customer.subscription.updated", { price: "price_other", created: 1001 }));
    assert.equal(teams(d)[0].status, "inactive");
    await postEvent(d, subEvent(type, { status: "canceled", price: "price_other", created: 1002 }));
    assert.equal(teams(d)[0].status, "canceled");
    assert.equal(teams(d)[0].canceled_at, iso(T0));
    assert.equal((await deleteCanceledAlertTeams(d, T0 + 29 * DAY)).deleted, 0);
    assert.equal((await deleteCanceledAlertTeams(d, T0 + 31 * DAY)).deleted, 1);
    assert.equal(teams(d).length, 0);
  }
});

test("r2 2: claim requires the current subscription to have the Drift Alerts price", { skip }, async () => {
  const d = db();
  const session = paidSession();
  session.subscription.items.data = [{ price: { id: "price_other", product: DRIFT_ALERTS_PRODUCT_ID } }];
  const res = await claim(d, session);
  assert.equal(res.res.status, 400);
  assert.equal(res.manage, undefined);
  assert.equal(teams(d).length, 0);
  assert.equal((await claim(d, paidSession({ subscription: "sub_1" }))).res.status, 400);
  assert.equal((await claim(d, paidSession())).res.status, 200);
});

test("r2 3: live mode is always required and the removed test-mode flag has no effect", { skip }, async () => {
  const source = await (await import("node:fs/promises")).readFile(new URL("../status/src/alerts-setup.mjs", import.meta.url), "utf8");
  assert.equal(source.includes("ALERTS_STRIPE_TEST_MODE"), false);
  const d = db();
  for (const livemode of [false, null, undefined]) {
    const ev = subEvent("customer.subscription.created", { livemode: false });
    ev.livemode = livemode;
    assert.equal(await (await postEvent(d, ev, { extraEnv: { ALERTS_STRIPE_TEST_MODE: "on" } })).text(), "livemode ignored");
    assert.equal((await claim(d, paidSession({ livemode }), { ALERTS_STRIPE_TEST_MODE: "on" })).res.status, 400);
  }
  assert.equal(teams(d).length, 0);
  assert.equal(await (await postEvent(d, subEvent("customer.subscription.created"))).text(), "created");
});

test("r2 4: same-second inactive does not replace active unless the price changed; canceled is terminal per subscription", { skip }, async () => {
  const d = db();
  await postEvent(d, subEvent("customer.subscription.updated", { status: "active", created: 4000 }));
  await postEvent(d, subEvent("customer.subscription.created", { status: "incomplete", created: 4000 }));
  assert.equal(teams(d)[0].status, "active");

  await postEvent(d, subEvent("customer.subscription.updated", { status: "past_due", created: 4001 }));
  assert.equal(teams(d)[0].status, "inactive");
  await postEvent(d, subEvent("customer.subscription.resumed", { status: "active", created: 4001 }));
  assert.equal(teams(d)[0].status, "active");

  await postEvent(d, subEvent("customer.subscription.updated", { status: "active", price: "price_other", created: 4001 }));
  assert.equal(teams(d)[0].status, "inactive");

  await postEvent(d, subEvent("customer.subscription.deleted", { status: "canceled", created: 4002 }));
  assert.equal(teams(d)[0].status, "canceled");
  for (const status of ["active", "past_due"]) {
    await postEvent(d, subEvent("customer.subscription.updated", { status, created: 4003 }), { nowMs: T0 + DAY });
    assert.equal(teams(d)[0].status, "canceled");
    assert.equal(teams(d)[0].canceled_at, iso(T0));
  }
  await postEvent(d, subEvent("customer.subscription.created", { sub: "sub_2", status: "active", created: 4004 }));
  assert.deepEqual(teams(d).map((t) => [t.stripe_subscription_id, t.status]), [["sub_1", "canceled"], ["sub_2", "active"]]);
});

test("r2 5: daily job prunes Stripe events older than 30 days in multiple batches", { skip }, async () => {
  const { scheduled, DAILY_CRON } = await import("../status/src/cron.mjs");
  const d = db();
  const ins = d.raw.prepare("INSERT INTO alert_stripe_events (id, received_at) VALUES (?, ?)");
  for (let i = 0; i < 1201; i++) ins.run("evt_old_" + i, iso(T0 - 31 * DAY));
  ins.run("evt_boundary", iso(T0 - 30 * DAY));
  ins.run("evt_recent", iso(T0 - 29 * DAY));
  await scheduled({ cron: DAILY_CRON }, env(d), { now: () => T0 });
  assert.deepEqual(d.raw.prepare("SELECT id FROM alert_stripe_events ORDER BY id").all().map((r) => r.id), ["evt_boundary", "evt_recent"]);
});

for (const [name, type, status, currentStatus] of [
  ["price-removal update first", "customer.subscription.updated", "active", "active"],
  ["deleted event with another price first", "customer.subscription.deleted", "canceled", "deleted"],
  ["updated(canceled) event with another price first", "customer.subscription.updated", "canceled", "canceled"],
]) {
  test("r3: " + name + " followed by an older created event creates no team", { skip }, async () => {
    const d = db();
    const t = Math.floor(T0 / 1000);
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), signal: init?.signal });
      if (currentStatus === "deleted") return new Response("missing", { status: 404 });
      const current = paidSession().subscription;
      current.status = currentStatus;
      current.items.data = [{ price: { id: "price_other", product: DRIFT_ALERTS_PRODUCT_ID } }];
      return Response.json(current);
    };
    const first = await postEvent(d, subEvent(type, { status, price: "price_other", created: t + 10 }), { fetchImpl });
    assert.equal(first.status, 200);
    assert.equal(teams(d).length, 0);

    const older = await postEvent(d, subEvent("customer.subscription.created", { status: "active", created: t }), { fetchImpl });
    assert.equal(older.status, 200);
    assert.equal(teams(d).length, 0);
    assert.equal(events(d), 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.stripe.com/v1/subscriptions/sub_1");
    assert.ok(calls[0].signal);
  });
}

test("r3: Stripe 5xx before creating a new team returns 500 and does not record the event", { skip }, async () => {
  const d = db();
  const ev = subEvent("customer.subscription.created");
  const failed = await postEvent(d, ev, { fetchImpl: async () => new Response("unavailable", { status: 503 }) });
  assert.equal(failed.status, 500);
  assert.equal(events(d), 0);
  assert.equal(teams(d).length, 0);

  const retry = await postEvent(d, ev, { fetchImpl: async () => Response.json(paidSession().subscription) });
  assert.equal(retry.status, 200);
  assert.equal(await retry.text(), "created");
  assert.equal(events(d), 1);
  assert.equal(teams(d)[0].status, "active");
});
