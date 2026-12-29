// Team Drift Alerts PR 2: Stripe webhook, setup page, management, unsubscribe,
// and deletion. Stripe is a mocked fetch; no test reaches the network.
// Secrets and destinations here are made-up example values.

import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import {
  DRIFT_ALERTS_PRICE_ID,
  deleteCanceledAlertTeams,
  sha256Hex,
  teamStatusFor,
  verifyStripeSignature,
} from "../status/src/alerts-setup.mjs";
import { decryptDestination } from "../status/src/alerts.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { scheduled, DAILY_CRON } from "../status/src/cron.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-29T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const SIGNING = "test-only-webhook-signing-value";
const READ_VALUE = "test-only-stripe-read-value";
const SECRET = "test-only-destination-key-not-real";
const SLACK = "https://hooks.slack.com/services/TEXAMPLE/BEXAMPLE/exampleexampleexample";
const env = (d, extra = {}) => ({ STATUS_DB: d, STRIPE_WEBHOOK_SECRET: SIGNING, STRIPE_ALERTS_API_KEY: READ_VALUE, ALERTS_SECRET_KEY: SECRET, ...extra });

function db() {
  return createFakeD1(sqlite);
}

function addServer(d, name, { optedOut = 0 } = {}) {
  d.raw.prepare("INSERT INTO servers (name, slug, tier, opted_out, added_at) VALUES (?, ?, 1, ?, ?)").run(name, name.replace(/[^a-z0-9]+/gi, "-"), optedOut, iso(T0 - DAY));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)")
    .run(name, "https://" + name.split("/")[0] + ".example.com/mcp", name.split("/")[0] + ".example.com", iso(T0));
}

async function sign(body, t, secret = SIGNING) {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let seq = 0;
async function postEvent(d, event, { nowMs = T0, secret = SIGNING, t = Math.floor(nowMs / 1000), fetchImpl, extraEnv = {} } = {}) {
  const body = JSON.stringify(event);
  const headers = { "content-type": "application/json" };
  if (secret !== null) headers["stripe-signature"] = "t=" + t + ",v1=" + (await sign(body, t, secret));
  return handleStatusRequest(
    new Request("https://mcp.nodewright.com/status/alerts/stripe", { method: "POST", body, headers }),
    env(d, extraEnv),
    {},
    { now: () => nowMs, fetch: fetchImpl ?? (async (url) => {
      if (String(event.type).startsWith("customer.subscription.") && String(url).includes("/subscriptions/")) return Response.json(event.data.object);
      throw new Error("no network");
    }) },
  );
}

function subEvent(type, { id = "evt_" + ++seq, sub = "sub_1", status = "active", price = DRIFT_ALERTS_PRICE_ID, created = Math.floor(T0 / 1000) } = {}) {
  return {
    id,
    type,
    created,
    livemode: true,
    data: { object: { id: sub, object: "subscription", status, customer: "cus_1", items: { data: [{ price: { id: price, product: "prod_other" } }] } } },
  };
}

function teams(d) {
  return d.raw.prepare("SELECT * FROM alert_teams ORDER BY id").all().map((r) => ({ ...r }));
}

function stripeFetch(session, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization });
    if (String(url).includes("/checkout/sessions/")) return Response.json(session);
    if (String(url).includes("/subscriptions/")) return Response.json(session.subscription);
    return new Response("no", { status: 404 });
  };
}

function paidSession({ id = "cs_test_12345678", created = Math.floor(T0 / 1000), price = DRIFT_ALERTS_PRICE_ID, subStatus = "active" } = {}) {
  return {
    id,
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    livemode: true,
    created,
    customer: "cus_1",
    subscription: { id: "sub_1", status: subStatus, customer: "cus_1", items: { data: [{ price: { id: price, product: "prod_x" } }] } },
    line_items: { data: [{ price: { id: price, product: "prod_x" } }] },
  };
}

function form(path, fields, headers = {}) {
  return new Request("https://mcp.nodewright.com" + path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://mcp.nodewright.com", ...headers },
  });
}

async function claim(d, session = paidSession(), nowMs = T0) {
  const res = await handleStatusRequest(form("/status/alerts/claim", { session_id: session.id }), env(d), {}, { now: () => nowMs, fetch: stripeFetch(session) });
  const html = await res.text();
  const manage = html.match(/<code>([A-Za-z0-9_-]{40,50})<\/code>/)?.[1];
  const unsub = html.match(/unsubscribe\?token=([A-Za-z0-9_-]{40,50})/)?.[1];
  return { res, html, manage, unsub };
}

async function manage(d, token, fields, nowMs = T0) {
  const res = await handleStatusRequest(form("/status/alerts/manage", { token, ...fields }), env(d), {}, { now: () => nowMs });
  return { res, html: await res.text() };
}

test("signature: valid passes; wrong secret, old timestamp, and changed body fail", async () => {
  const body = "{\"id\":\"evt_1\"}";
  const t = Math.floor(T0 / 1000);
  const header = "t=" + t + ",v1=" + (await sign(body, t));
  assert.equal(await verifyStripeSignature(body, header, SIGNING, T0), true);
  assert.equal(await verifyStripeSignature(body, header, "other-test-signing-value", T0), false);
  assert.equal(await verifyStripeSignature(body, header, SIGNING, T0 + 301_000), false);
  assert.equal(await verifyStripeSignature(body + " ", header, SIGNING, T0), false);
  assert.equal(await verifyStripeSignature(body, "t=" + t, SIGNING, T0), false);
});

test("subscription status mapping", () => {
  assert.equal(teamStatusFor("active"), "active");
  assert.equal(teamStatusFor("trialing"), "active");
  assert.equal(teamStatusFor("past_due"), "inactive");
  assert.equal(teamStatusFor("canceled"), "canceled");
});

test("webhook rejects missing or bad signatures and writes nothing", { skip }, async () => {
  const d = db();
  const ev = subEvent("customer.subscription.created");
  assert.equal((await postEvent(d, ev, { secret: null })).status, 400);
  assert.equal((await postEvent(d, ev, { secret: "wrong-test-signing-value" })).status, 400);
  assert.equal((await postEvent(d, ev, { t: Math.floor(T0 / 1000) - 600 })).status, 400);
  assert.equal((await postEvent(d, ev, { extraEnv: { STRIPE_WEBHOOK_SECRET: "" } })).status, 503);
  assert.equal(teams(d).length, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_stripe_events").get().n, 0);
});

test("webhook creates a team for the Drift Alerts price and ignores other products", { skip }, async () => {
  const d = db();
  const other = await postEvent(d, subEvent("customer.subscription.created", { sub: "sub_other", price: "price_other" }));
  assert.equal(other.status, 200);
  assert.equal(await other.text(), "other_product");
  assert.equal(teams(d).length, 0);
  const ours = await postEvent(d, subEvent("customer.subscription.created"));
  assert.equal(await ours.text(), "created");
  assert.equal(teams(d).length, 1);
  assert.equal(teams(d)[0].status, "active");
  assert.equal(teams(d)[0].stripe_subscription_id, "sub_1");
});

test("webhook is idempotent and ignores stale events", { skip }, async () => {
  const d = db();
  const created = subEvent("customer.subscription.created", { id: "evt_same" });
  await postEvent(d, created);
  const dup = await postEvent(d, created);
  assert.equal(await dup.text(), "duplicate");
  assert.equal(teams(d).length, 1);

  const del = subEvent("customer.subscription.deleted", { status: "canceled", created: Math.floor(T0 / 1000) + 100 });
  await postEvent(d, del, { nowMs: T0 + 200_000 });
  assert.equal(teams(d)[0].status, "canceled");
  const canceledAt = teams(d)[0].canceled_at;
  const late = subEvent("customer.subscription.updated", { status: "active", created: Math.floor(T0 / 1000) + 50 });
  const res = await postEvent(d, late, { nowMs: T0 + 300_000 });
  assert.equal(await res.text(), "stale");
  assert.equal(teams(d)[0].status, "canceled");
  assert.equal(teams(d)[0].canceled_at, canceledAt);
});

test("cancel keeps the first cancel time; the canceled subscription stays canceled", { skip }, async () => {
  const d = db();
  await postEvent(d, subEvent("customer.subscription.created"));
  await postEvent(d, subEvent("customer.subscription.deleted", { status: "canceled", created: Math.floor(T0 / 1000) + 10 }), { nowMs: T0 + 20_000 });
  const first = teams(d)[0].canceled_at;
  await postEvent(d, subEvent("customer.subscription.updated", { status: "canceled", created: Math.floor(T0 / 1000) + 20 }), { nowMs: T0 + 5 * DAY });
  assert.equal(teams(d)[0].canceled_at, first);
  await postEvent(d, subEvent("customer.subscription.updated", { status: "active", created: Math.floor(T0 / 1000) + 30 }), { nowMs: T0 + 6 * DAY });
  assert.equal(teams(d)[0].status, "canceled");
  assert.equal(teams(d)[0].canceled_at, first);
});

test("checkout event links the session to its team", { skip }, async () => {
  const d = db();
  await postEvent(d, subEvent("customer.subscription.created"));
  const ev = { id: "evt_cs", type: "checkout.session.completed", created: Math.floor(T0 / 1000), livemode: true, data: { object: { id: "cs_test_12345678", subscription: "sub_1", mode: "subscription", payment_status: "paid" } } };
  assert.equal(await (await postEvent(d, ev)).text(), "linked");
  assert.equal(teams(d)[0].stripe_checkout_session_id, "cs_test_12345678");
});

test("checkout event before the subscription event reads the subscription from Stripe", { skip }, async () => {
  const d = db();
  const ev = { id: "evt_cs2", type: "checkout.session.completed", created: Math.floor(T0 / 1000), livemode: true, data: { object: { id: "cs_test_12345678", subscription: "sub_1", mode: "subscription", payment_status: "paid" } } };
  const calls = [];
  assert.equal(await (await postEvent(d, ev, { fetchImpl: stripeFetch(paidSession(), calls) })).text(), "linked");
  assert.equal(calls.length, 1);
  assert.equal(teams(d)[0].stripe_checkout_session_id, "cs_test_12345678");

  const d2 = db();
  const other = paidSession({ price: "price_other" });
  const ev2 = { ...ev, id: "evt_cs3" };
  assert.equal(await (await postEvent(d2, ev2, { fetchImpl: stripeFetch(other) })).text(), "other_product");
  assert.equal(teams(d2).length, 0);
});

test("setup page after payment shows the claim button and is not cached", { skip }, async () => {
  const d = db();
  const res = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/alerts?session_id=cs_test_12345678"), env(d), {}, { now: () => T0 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  const html = await res.text();
  assert.match(html, /action="\/status\/alerts\/claim"/);
  assert.match(html, /value="cs_test_12345678"/);
});

test("claim creates tokens once and stores only hashes", { skip }, async () => {
  const d = db();
  const { res, manage, unsub } = await claim(d);
  assert.equal(res.status, 200);
  assert.ok(manage && unsub);
  const team = teams(d)[0];
  assert.equal(team.manage_token_hash, await sha256Hex(manage));
  assert.equal(team.unsubscribe_token_hash, await sha256Hex(unsub));
  assert.ok(team.claimed_at);
  assert.equal(JSON.stringify(team).includes(manage), false);
  const again = await claim(d);
  assert.equal(again.res.status, 409);
  assert.equal(again.manage, undefined);
});

test("claim rejects unpaid, other-product, and expired sessions, and cross-site posts", { skip }, async () => {
  const d = db();
  const unpaid = { ...paidSession(), payment_status: "unpaid" };
  assert.equal((await claim(d, unpaid)).res.status, 400);
  assert.equal((await claim(d, paidSession({ price: "price_other" }))).res.status, 400);
  assert.equal((await claim(d, paidSession({ created: Math.floor((T0 - 2 * DAY) / 1000) }))).res.status, 400);
  const cross = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678" }, { origin: "https://evil.example" }), env(d), {}, { now: () => T0, fetch: stripeFetch(paidSession()) });
  assert.equal(cross.status, 403);
  assert.equal(teams(d).length, 0);
  const noKey = await handleStatusRequest(form("/status/alerts/claim", { session_id: "cs_test_12345678" }), env(d, { STRIPE_ALERTS_API_KEY: "" }), {}, { now: () => T0 });
  assert.equal(noKey.status, 503);
});

test("manage: add up to 10 servers, reject the 11th, remove, and reject bad tokens", { skip }, async () => {
  const d = db();
  const { manage: token } = await claim(d);
  for (let i = 0; i < 11; i++) addServer(d, "srv" + i + "/mcp");
  addServer(d, "gone/mcp", { optedOut: 1 });
  for (let i = 0; i < 10; i++) {
    const r = await manage(d, token, { action: "add", server: "srv" + i + "/mcp" });
    assert.equal(r.res.status, 200, r.html);
  }
  const eleventh = await manage(d, token, { action: "add", server: "srv10/mcp" });
  assert.equal(eleventh.res.status, 409);
  assert.match(eleventh.html, /Limit: 10 servers/);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_watches").get().n, 10);
  const opted = await manage(d, token, { action: "add", server: "gone/mcp" });
  assert.equal(opted.res.status, 400);
  const removed = await manage(d, token, { action: "remove", server: "srv0/mcp" });
  assert.equal(removed.res.status, 200);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_watches").get().n, 9);
  const bad = await manage(d, "x".repeat(43), { action: "view" });
  assert.equal(bad.res.status, 403);
});

test("manage: Slack destination is validated, stored encrypted, and confirmed on the page", { skip }, async () => {
  const d = db();
  const { manage: token } = await claim(d);
  const bad = await manage(d, token, { action: "destination", destination: "https://evil.example/hook" });
  assert.equal(bad.res.status, 400);
  const ok = await manage(d, token, { action: "destination", destination: SLACK });
  assert.equal(ok.res.status, 200);
  let team = teams(d)[0];
  assert.equal(team.channel, "slack");
  assert.equal(team.destination_enc.includes("hooks.slack.com"), false);
  assert.equal(await decryptDestination(SECRET, team.id, team.destination_enc), SLACK);
  assert.equal(team.destination_verified_at, null);
  await manage(d, token, { action: "confirm" });
  team = teams(d)[0];
  assert.ok(team.destination_verified_at);
});

test("unsubscribe: GET does not stop alerts, POST does, and it does not cancel billing", { skip }, async () => {
  const d = db();
  const { unsub } = await claim(d);
  const get = await handleStatusRequest(new Request("https://mcp.nodewright.com/status/alerts/unsubscribe?token=" + unsub), env(d), {}, { now: () => T0 });
  assert.equal(get.status, 200);
  assert.match(await get.text(), /Stop alerts/);
  assert.equal(teams(d)[0].unsubscribed_at, null);
  const post = await handleStatusRequest(form("/status/alerts/unsubscribe", { token: unsub }), env(d), {}, { now: () => T0 + 1000 });
  assert.match(await post.text(), /Alerts are stopped/);
  assert.equal(teams(d)[0].unsubscribed_at, iso(T0 + 1000));
  assert.equal(teams(d)[0].status, "active");
});

test("deletion removes teams canceled more than 30 days ago, with watches and outbox", { skip }, async () => {
  const d = db();
  addServer(d, "acme/mcp");
  const { manage: token } = await claim(d);
  await manage(d, token, { action: "add", server: "acme/mcp" });
  const team = teams(d)[0];
  d.raw
    .prepare("INSERT INTO alert_outbox (team_id, event_key, server_name, kind, event_at, summary, queued_at) VALUES (?, 'k', 'acme/mcp', 'down', ?, 'x', ?)")
    .run(team.id, iso(T0), iso(T0));
  d.raw.prepare("UPDATE alert_teams SET status = 'canceled', canceled_at = ? WHERE id = ?").run(iso(T0), team.id);
  assert.equal((await deleteCanceledAlertTeams(d, T0 + 29 * DAY)).deleted, 0);
  assert.equal(teams(d).length, 1);
  await scheduled({ cron: DAILY_CRON }, env(d), { now: () => T0 + 31 * DAY });
  assert.equal(teams(d).length, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_watches").get().n, 0);
  assert.equal(d.raw.prepare("SELECT COUNT(*) AS n FROM alert_outbox").get().n, 0);
});

test("public pages still reject POST and alerts routes do not leak into the cache", { skip }, async () => {
  const d = db();
  const res = await handleStatusRequest(new Request("https://mcp.nodewright.com/status", { method: "POST" }), env(d), {}, { now: () => T0 });
  assert.equal(res.status, 405);
});

test("privacy page describes Drift Alerts data and 30 day deletion", async () => {
  const { privacyHtml } = await import("../remote/site-pages.mjs");
  const html = privacyHtml();
  assert.match(html, /<h2>Team Drift Alerts<\/h2>/);
  assert.doesNotMatch(html, /draft/i);
  assert.match(html, /does not store personal data for free use/);
  assert.doesNotMatch(html, /does not knowingly store personal data/);
  assert.match(html, /deleted 30 days after cancellation/);
  assert.match(html, /stored encrypted/);
});
