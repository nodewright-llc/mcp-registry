// Reviewer round 1 fixes for Team Drift Alerts PR 2. Stripe is mocked.

import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import {
  DRIFT_ALERTS_PRICE_ID,
  DRIFT_ALERTS_PRODUCT_ID,
  deleteCanceledAlertTeams,
  verifyStripeSignature,
  sha256Hex,
} from "../status/src/alerts-setup.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
import { withCleanPayment } from "./fixtures/stripe-mock.mjs";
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
function seed(d, sub = "sub_1", created = null) {
  d.raw.prepare("INSERT INTO alert_teams (stripe_subscription_id, stripe_customer_id, status, created_at, stripe_event_created) VALUES (?, 'cus_1', 'active', ?, ?)").run(sub, iso(T0), created);
}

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
    { now: () => nowMs, fetch: fetchImpl ?? (async () => { throw new Error("no network"); }) },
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
    customer_details: { email: "payer@example.com" },
    livemode: true,
    created: Math.floor(T0 / 1000),
    customer: "cus_1",
    subscription: { id: "sub_1", status: "active", livemode: true, customer: "cus_1", items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] } },
    line_items: { data: [{ price: { id: DRIFT_ALERTS_PRICE_ID, product: DRIFT_ALERTS_PRODUCT_ID } }] },
    ...extra,
  };
}

function form(path, fields, headers = { origin: ORIGIN }) {
  return new Request(ORIGIN + path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  });
}

async function claim(d, session = paidSession(), extraEnv = {}) {
  const post = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d, extraEnv), {}, { now: () => T0, fetch: withCleanPayment(async (url) => Response.json(String(url).includes("/subscriptions/") ? session.subscription : session)) });
  let res = post;
  if (post.status === 303 && post.headers.get("location")) {
    const cookie = (post.headers.get("set-cookie") ?? "").split(";")[0];
    res = await handleStatusRequest(new Request(ORIGIN + post.headers.get("location"), { headers: cookie ? { cookie } : {} }), env(d, extraEnv), {}, { now: () => T0 });
  }
  const html = await res.text();
  return { res, post, html, manage: html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1], unsub: html.match(/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1] };
}

test("1: private pages send Referrer-Policy same-origin, and Origin null is rejected", { skip }, async () => {
  const d = db();
  const res = await handleStatusRequest(new Request(ORIGIN + "/status/alerts"), env(d), {}, { now: () => T0 });
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  const nul = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }, { origin: "null" }), env(d), {}, { now: () => T0, fetch: async () => Response.json(paidSession()) });
  assert.equal(nul.status, 403);
  const ok = await claim(d);
  assert.equal(ok.res.status, 200);
});

test("2: Stripe errors and malformed responses during claim return 503 and create nothing", { skip }, async () => {
  const cases = [
    async () => new Response("slow", { status: 429 }),
    async () => new Response("bad", { status: 502 }),
    async () => { throw new TypeError("network"); },
    async () => Response.json({ error: { message: "soft" } }),
    async () => Response.json({ object: "subscription" }),
  ];
  for (const handler of cases) {
    const d = db();
    const session = paidSession();
    const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, {
      now: () => T0,
      fetch: async (url, init) => String(url).includes("/subscriptions/") ? handler(url, init) : Response.json(session),
    });
    assert.equal(res.status, 503);
    assert.equal(teams(d).length, 0);
    assert.equal((await claim(d, session)).res.status, 200);
  }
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
  // AbortSignal.timeout() does not keep Node alive. A real fetch does; this mock fetch does not.
  const keepAlive = setInterval(() => {}, 1000);
  let res;
  try {
    res = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: fetchImpl });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(sawSignal, true);
  assert.equal(res.status, 503);
  assert.equal(teams(d).length, 0);
  assert.ok(Date.now() - started < 15000);
});

test("2: Stripe 404 during claim refuses the claim", { skip }, async () => {
  const d = db();
  const session = paidSession();
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, {
    now: () => T0,
    fetch: async (url) => String(url).includes("/subscriptions/") ? new Response("missing", { status: 404 }) : Response.json(session),
  });
  assert.equal(res.status, 400);
  assert.equal(teams(d).length, 0);
});

test("3: a $0 price on the Drift Alerts product does not create a team, and test mode is always ignored", { skip }, async () => {
  const d = db();
  seed(d);
  const free = subEvent("customer.subscription.updated", { price: "price_free_0", product: DRIFT_ALERTS_PRODUCT_ID });
  assert.equal(await (await postEvent(d, free)).text(), "product_removed");
  assert.equal(teams(d)[0].status, "inactive");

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
  seed(d, "sub_1", 1000);
  assert.equal(teams(d)[0].status, "active");
  await postEvent(d, subEvent("customer.subscription.updated", { price: "price_other", created: 1001 }));
  assert.equal(teams(d)[0].status, "inactive");

  const same = db();
  seed(same, "sub_1", 2000);
  await postEvent(same, subEvent("customer.subscription.deleted", { status: "canceled", created: 2005 }));
  await postEvent(same, subEvent("customer.subscription.updated", { status: "active", created: 2005 }));
  assert.equal(teams(same)[0].status, "canceled");
  assert.ok(teams(same)[0].canceled_at);

  const order = db();
  seed(order, "sub_1", 3000);
  await postEvent(order, subEvent("customer.subscription.updated", { status: "past_due", created: 3010 }));
  assert.equal(teams(order)[0].status, "inactive");
  await postEvent(order, subEvent("customer.subscription.updated", { status: "active", created: 3005 }));
  assert.equal(teams(order)[0].status, "inactive");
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

test("7: unsubscribe POST supports RFC 8058 cross-origin one-click, bad tokens are 400, and manage POST still fails closed without origin headers", { skip }, async () => {
  const d = db();
  const { unsub } = await claim(d);
  const cross = await handleStatusRequest(new Request(ORIGIN + "/status/alerts/unsubscribe?token=" + unsub, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { origin: "https://mail.example", "content-type": "application/x-www-form-urlencoded" } }), env(d), {}, { now: () => T0 });
  assert.equal(cross.status, 200);
  assert.ok(teams(d)[0].unsubscribed_at);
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
  assert.match(html, /an encrypted email address or Slack webhook URL/);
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
  const noKey = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }), env(d, { STRIPE_ALERTS_API_KEY: "" }), {}, { now: () => T0 });
  assert.equal(noKey.status, 503);
  const down = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: async () => new Response("no", { status: 502 }) });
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
    seed(d, "sub_1", 1000);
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
  const missing = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }), env(d), {}, {
    now: () => T0,
    fetch: async (url) => String(url).includes("/subscriptions/") ? new Response("missing", { status: 404 }) : Response.json(paidSession({ subscription: "sub_1" })),
  });
  assert.equal(missing.status, 400);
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
  seed(d);
  assert.equal(await (await postEvent(d, subEvent("customer.subscription.created"))).text(), "updated");
});

test("r2 4: a same-second change applies what Stripe reports now; canceled is terminal per subscription", { skip }, async () => {
  const d = db();
  seed(d);
  await postEvent(d, subEvent("customer.subscription.updated", { status: "active", created: 4000 }));
  const now = (fields) => ({ fetchImpl: async () => Response.json({ ...subEvent("x", fields).data.object, livemode: true }) });
  await postEvent(d, subEvent("customer.subscription.created", { status: "incomplete", created: 4000 }), now({ status: "active" }));
  assert.equal(teams(d)[0].status, "active");

  await postEvent(d, subEvent("customer.subscription.updated", { status: "past_due", created: 4001 }));
  assert.equal(teams(d)[0].status, "inactive");
  await postEvent(d, subEvent("customer.subscription.resumed", { status: "active", created: 4001 }), now({ status: "active" }));
  assert.equal(teams(d)[0].status, "active");

  await postEvent(d, subEvent("customer.subscription.updated", { status: "active", price: "price_other", created: 4001 }), now({ price: "price_other" }));
  assert.equal(teams(d)[0].status, "inactive");

  await postEvent(d, subEvent("customer.subscription.deleted", { status: "canceled", created: 4002 }));
  assert.equal(teams(d)[0].status, "canceled");
  for (const status of ["active", "past_due"]) {
    await postEvent(d, subEvent("customer.subscription.updated", { status, created: 4003 }), { nowMs: T0 + DAY });
    assert.equal(teams(d)[0].status, "canceled");
    assert.equal(teams(d)[0].canceled_at, iso(T0));
  }
  seed(d, "sub_2");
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


function r5Fetch(state, hook = async () => {}) {
  return withCleanPayment(async (url) => {
    if (String(url).includes("/checkout/sessions/")) return Response.json(paidSession({ subscription: "sub_1" }));
    if (String(url).includes("/subscriptions/")) {
      const snapshot = structuredClone(state.sub);
      await hook();
      if (state.status) return new Response("error", { status: state.status });
      return Response.json(snapshot);
    }
    throw new Error("unexpected URL");
  });
}

async function r5Claim(d, fetchImpl) {
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678", email: "payer@example.com" }), env(d), {}, { now: () => T0, fetch: fetchImpl });
  const html = await res.text();
  return { status: res.status, manage: html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1] };
}

test("r5: every webhook event type for an unknown subscription records only the event id", { skip }, async () => {
  const types = [
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.paused",
    "customer.subscription.resumed",
    "customer.subscription.deleted",
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "invoice.paid",
  ];
  for (const type of types) {
    const d = db();
    let calls = 0;
    const ev = type.startsWith("checkout.") ? checkoutEvent(type) : type.startsWith("customer.subscription.") ? subEvent(type) : { id: "evt_invoice", type, created: Math.floor(T0 / 1000), livemode: true, data: { object: {} } };
    const res = await postEvent(d, ev, { fetchImpl: async (url) => {
      calls++;
      return Response.json(String(url).includes("/subscriptions/") ? paidSession().subscription : paidSession());
    } });
    assert.equal(res.status, 200, type);
    assert.equal(teams(d).length, 0, type);
    assert.equal(events(d), 1, type);
    assert.equal(calls, 0, type);
  }
});

for (const [name, change] of [
  ["canceled", (sub) => { sub.status = "canceled"; }],
  ["wrong-id", (sub) => { sub.id = "sub_other"; }],
  ["wrong-price", (sub) => { sub.items.data = [{ price: { id: "price_other" } }]; }],
  ["test-mode", (sub) => { sub.livemode = false; }],
]) {
  test("r5: claim refuses a fetched " + name + " subscription", { skip }, async () => {
    const d = db();
    const state = { sub: paidSession().subscription };
    change(state.sub);
    const res = await r5Claim(d, r5Fetch(state));
    assert.equal(res.status, 400);
    assert.equal(res.manage, undefined);
    assert.equal(teams(d).length, 0);
  });
}

test("r5: claim records the fetched state at the current time", { skip }, async () => {
  const d = db();
  const state = { sub: { ...paidSession().subscription, status: "trialing", customer: "cus_current" } };
  const res = await r5Claim(d, r5Fetch(state));
  assert.equal(res.status, 303);
  assert.equal(teams(d)[0].status, "active");
  assert.equal(teams(d)[0].stripe_customer_id, "cus_current");
  assert.equal(teams(d)[0].stripe_checkout_session_id, "cs_test_12345678");
  assert.equal(teams(d)[0].stripe_event_created, Math.floor(T0 / 1000));
});

test("r5: cancellation while the claim fetches Stripe ends with a canceled team", { skip }, async () => {
  const d = db();
  const state = { sub: { ...paidSession().subscription } };
  let calls = 0;
  let reached;
  let release;
  const paused = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = r5Claim(d, r5Fetch(state, async () => {
    calls++;
    if (calls === 1) {
      reached();
      await gate;
    }
  }));
  await Promise.race([paused, pending]);
  state.sub.status = "canceled";
  const canceled = await postEvent(d, subEvent("customer.subscription.deleted", { status: "canceled" }));
  release();
  const res = await pending;
  assert.equal(canceled.status, 200);
  assert.equal(res.status, 400);
  assert.equal(res.manage, undefined);
  assert.equal(teams(d).length, 1);
  assert.equal(teams(d)[0].status, "canceled");
  assert.equal(teams(d)[0].canceled_at, iso(T0));
  assert.equal(teams(d)[0].manage_token_hash, null);
});

test("r5: daily reconcile cancels a non-entitled team and skips teams on a Stripe 5xx", { skip }, async () => {
  const { scheduled, DAILY_CRON } = await import("../status/src/cron.mjs");
  const d = db();
  seed(d, "sub_canceled");
  seed(d, "sub_error");
  seed(d, "sub_active");
  const before = teams(d);
  const res = await scheduled({ cron: DAILY_CRON }, env(d), {
    now: () => T0 + DAY,
    fetch: async (url, init) => {
      assert.equal(init?.method ?? "GET", "GET");
      const id = decodeURIComponent(String(url).split("/subscriptions/")[1] ?? "");
      if (id === "sub_error") return new Response("error", { status: 503 });
      return Response.json({ ...paidSession().subscription, id, status: id === "sub_canceled" ? "canceled" : "active" });
    },
  });
  assert.ok(res);
  const after = teams(d);
  assert.equal(after.length, 3);
  assert.equal(after[0].status, "canceled");
  assert.equal(after[0].canceled_at, iso(T0 + DAY));
  assert.deepEqual(after[1], before[1]);
  assert.deepEqual(after[2], before[2]);
});

test("r5: daily reconcile caps one run and covers every team over consecutive days", { skip }, async () => {
  const { reconcileAlertTeams, RECONCILE_MAX_TEAMS } = await import("../status/src/alerts-setup.mjs");
  const run = async (d, nowMs) => {
    const seen = [];
    await reconcileAlertTeams(env(d), nowMs, async (url) => {
      const id = decodeURIComponent(String(url).split("/subscriptions/")[1]);
      seen.push(id);
      return Response.json({ ...paidSession().subscription, id });
    });
    return seen;
  };
  const small = db();
  for (let i = 0; i < 150; i++) seed(small, "sub_small_" + i);
  assert.equal(new Set(await run(small, T0)).size, 150, "every team is checked daily below the cap");

  const d = db();
  const total = RECONCILE_MAX_TEAMS + 25;
  for (let i = 0; i < total; i++) seed(d, "sub_many_" + i);
  const days = [await run(d, T0), await run(d, T0 + DAY)];
  for (const seen of days) assert.ok(seen.length <= RECONCILE_MAX_TEAMS);
  assert.equal(new Set(days.flat()).size, total);
  assert.equal(teams(d).length, total);
});

async function r6Reconcile(d, respond) {
  const { reconcileAlertTeams } = await import("../status/src/alerts-setup.mjs");
  return reconcileAlertTeams(env(d), T0 + DAY, async (url) => {
    const id = decodeURIComponent(String(url).split("/subscriptions/")[1]);
    return respond(id);
  });
}

for (const failure of ["404", "canceled"]) {
  test("r6: daily reconcile cancels an inactive team when Stripe returns " + failure, { skip }, async () => {
    const d = db();
    seed(d, "sub_1");
    seed(d, "sub_terminal");
    d.raw.prepare("UPDATE alert_teams SET status = 'inactive' WHERE stripe_subscription_id = 'sub_1'").run();
    d.raw.prepare("UPDATE alert_teams SET status = 'canceled', canceled_at = ? WHERE stripe_subscription_id = 'sub_terminal'").run(iso(T0));
    const calls = [];
    await r6Reconcile(d, (id) => {
      calls.push(id);
      if (failure === "404") return new Response("missing", { status: 404 });
      return Response.json({ ...paidSession().subscription, id, status: "canceled" });
    });
    assert.deepEqual(calls, ["sub_1"]);
    assert.equal(teams(d)[0].status, "canceled");
    assert.equal(teams(d)[0].canceled_at, iso(T0 + DAY));
    assert.equal(teams(d)[1].status, "canceled");
    assert.equal(teams(d)[1].canceled_at, iso(T0));
  });
}

test("r6: daily reconcile makes past_due inactive without starting deletion, and restores recovered teams", { skip }, async () => {
  const d = db();
  seed(d);
  await r6Reconcile(d, () => Response.json({ ...paidSession().subscription, status: "past_due" }));
  assert.equal(teams(d)[0].status, "inactive");
  assert.equal(teams(d)[0].canceled_at, null);
  assert.equal((await deleteCanceledAlertTeams(d, T0 + 60 * DAY)).deleted, 0);

  await r6Reconcile(d, () => Response.json(paidSession().subscription));
  assert.equal(teams(d)[0].status, "active");
  assert.equal(teams(d)[0].canceled_at, null);
});

for (const failure of [429, 503, "network"]) {
  test("r6: transient claim recheck error " + failure + " deletes the new team and issues no tokens", { skip }, async () => {
    const d = db();
    let calls = 0;
    const retryDb = db();
    const session = paidSession();
    const failed = await r5Claim(retryDb, async (url) => {
      if (String(url).includes("/checkout/sessions/")) return Response.json(session);
      calls++;
      if (calls === 1) return Response.json(session.subscription);
      assert.equal(teams(retryDb).length, 1);
      if (failure === "network") throw new TypeError("network");
      return new Response("error", { status: failure });
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.manage, undefined);
    assert.equal(teams(retryDb).length, 0);
    assert.equal((await claim(retryDb)).res.status, 200);
  });
}

test("r7: a temporarily past_due subscription removes the unclaimed team, and a later active retry succeeds", { skip }, async () => {
  const d = db();
  const session = paidSession();
  let calls = 0;
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, {
    now: () => T0,
    fetch: async (url) => {
      if (String(url).includes("/checkout/sessions/")) return Response.json(session);
      calls++;
      return Response.json({ ...session.subscription, status: calls === 1 ? "active" : "past_due" });
    },
  });
  const html = await res.text();
  assert.equal(res.status, 503);
  assert.match(html, /Please try again later/);
  assert.doesNotMatch(html, /<code>[A-Za-z0-9_-]{40,50}<\/code>/);
  assert.equal(teams(d).length, 0);

  const retry = await claim(d, session);
  assert.equal(retry.res.status, 200);
  assert.ok(retry.manage);
  assert.equal(teams(d).length, 1);
  assert.equal(teams(d)[0].status, "active");
  assert.equal(teams(d)[0].canceled_at, null);
});

test("r7: a cancellation after the recheck and before token issuance prevents issuing tokens", { skip }, async () => {
  const d = db();
  const prepare = d.prepare.bind(d);
  let delivered = false;
  d.prepare = (sql) => {
    const stmt = prepare(sql);
    if (!sql.startsWith("UPDATE alert_teams SET manage_token_hash")) return stmt;
    return {
      bind(...args) {
        const bound = stmt.bind(...args);
        return {
          async run() {
            delivered = true;
            const cancel = await postEvent(d, subEvent("customer.subscription.deleted", { status: "canceled" }));
            assert.equal(await cancel.text(), "updated");
            return bound.run();
          },
        };
      },
    };
  };
  const res = await r5Claim(d, r5Fetch({ sub: paidSession().subscription }));
  assert.equal(delivered, true);
  assert.equal(res.status, 400);
  assert.equal(res.manage, undefined);
  assert.equal(teams(d)[0].status, "canceled");
  assert.equal(teams(d)[0].claimed_at, null);
  assert.equal(teams(d)[0].manage_token_hash, null);
});

test("r7: rolling back a failed claim keeps a concurrent successful claim", { skip }, async () => {
  const d = db();
  const session = paidSession();
  let calls = 0;
  let concurrent;
  const failed = await r5Claim(d, async (url) => {
    if (String(url).includes("/checkout/sessions/")) return Response.json(session);
    calls++;
    if (calls === 1) return Response.json(session.subscription);
    concurrent = await claim(d, session);
    return new Response("unavailable", { status: 503 });
  });
  assert.equal(failed.status, 503);
  assert.equal(failed.manage, undefined);
  assert.ok(concurrent);
  assert.equal(concurrent.res.status, 200);
  assert.ok(concurrent.manage);
  assert.equal(teams(d).length, 1);
  assert.equal(teams(d)[0].status, "active");
  assert.equal(teams(d)[0].manage_token_hash, await sha256Hex(concurrent.manage));
});

for (const [name, status, price, expected] of [
  ["status change", "past_due", DRIFT_ALERTS_PRICE_ID, "inactive"],
  ["newer event with the same status", "active", "price_other", "inactive"],
]) {
  test("r7: daily reconcile does not overwrite a webhook during its fetch: " + name, { skip }, async () => {
    const d = db();
    seed(d, "sub_1", Math.floor(T0 / 1000));
    if (name === "newer event with the same status") {
      d.raw.prepare("UPDATE alert_teams SET status = 'inactive'").run();
    }
    await r6Reconcile(d, async () => {
      const ev = subEvent("customer.subscription.updated", { status, price, created: Math.floor(T0 / 1000) + 10 });
      assert.equal(await (await postEvent(d, ev)).text(), expected === "inactive" && price !== DRIFT_ALERTS_PRICE_ID ? "product_removed" : "updated");
      return Response.json(paidSession().subscription);
    });
    assert.equal(teams(d)[0].status, expected);
    assert.equal(teams(d)[0].stripe_event_created, Math.floor(T0 / 1000) + 10);
    assert.equal(teams(d)[0].canceled_at, null);
  });
}

test("r7: claimed team stores the time of the re-fetch", { skip }, async () => {
  const d = db();
  let clock = T0;
  let calls = 0;
  const session = paidSession();
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id, email: "payer@example.com" }), env(d), {}, {
    now: () => clock,
    fetch: r5Fetch({ sub: session.subscription }, async () => {
      calls++;
      if (calls === 2) clock = T0 + 3000;
    }),
  });
  assert.equal(res.status, 303);
  assert.equal(teams(d)[0].created_at, iso(T0));
  assert.equal(teams(d)[0].stripe_event_created, Math.floor(T0 / 1000) + 3);
});
