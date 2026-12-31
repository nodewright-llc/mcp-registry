import { webcrypto } from "node:crypto";
// Team Drift Alerts setup: Stripe webhook, setup page after payment,
// management page, unsubscribe, and deletion 30 days after cancel.
//
// These routes are private. They run before the public cache, are never
// cached, and do not send anything. Alert sending stays controlled by
// ALERTS_SENDING in alerts.mjs and is not changed here.
//
// Secrets read from env, never logged: STRIPE_WEBHOOK_SECRET (verify Stripe
// signatures), STRIPE_ALERTS_API_KEY (read-only Stripe key used to read the
// Checkout Session after payment), ALERTS_SECRET_KEY (encrypt destinations).
// Logs carry status codes only.

import { ORIGIN } from "./config.mjs";
import { OPTOUT_HOST_SQL } from "./db.mjs";
import { ACTIVE_REMOTE_SQL } from "./endpoints.mjs";
import { MAX_SERVERS_PER_TEAM, alertsSendingEnabled, decryptDestination, encryptDestination, isEmailAddress, isSlackWebhookUrl, sendConfirmationEmail } from "./alerts.mjs";

export const DRIFT_ALERTS_PRICE_ID = "price_1UrqDeChoFzQyE95B2Uf6sKk";
export const DRIFT_ALERTS_PRODUCT_ID = "prod_VtdUd7pb1RZdh1";
export const STRIPE_TOLERANCE_S = 300;
export const CLAIM_WINDOW_MS = 24 * 60 * 60_000;
export const DELETE_AFTER_CANCEL_MS = 30 * 24 * 60 * 60_000;
const MAX_BODY_BYTES = 256 * 1024;
const CLAIM_COOKIE_NAME = "nw_alerts_claim";
const CLAIM_COOKIE_MAX_AGE_S = 600;
const MAX_CONFIRM_EMAILS_PER_DAY = 3;
const CONFIRM_TTL_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
// Teams re-read from Stripe per daily run. Keeps the cron inside its
// subrequest budget; larger lists rotate by day (see reconcileAlertTeams).
export const RECONCILE_MAX_TEAMS = 300;
// Refunds of a charge made this long before the current period do not count
// against the current period.
const REFUND_PERIOD_SLACK_S = 3600;

const te = new TextEncoder();
const iso = (ms) => new Date(ms).toISOString();

// --- helpers ----------------------------------------------------------------

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text) {
  return hex(await webcrypto.subtle.digest("SHA-256", te.encode(text)));
}

function randomToken() {
  const bytes = webcrypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret, text) {
  const key = await webcrypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await webcrypto.subtle.sign("HMAC", key, te.encode(text)));
}

// Parses a Stripe-Signature header. Returns null when it is malformed or its
// timestamp is outside the tolerance, so such a request can be refused before
// its body is read.
function parseStripeSignature(header, nowMs, toleranceS) {
  if (typeof header !== "string") return null;
  let t = null;
  const v1 = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || !v1.length) return null;
  if (!(Math.abs(nowMs / 1000 - Number(t)) <= toleranceS)) return null;
  return { t, v1 };
}

// Verifies a Stripe-Signature header against the raw body.
export async function verifyStripeSignature(rawBody, header, secret, nowMs, toleranceS = STRIPE_TOLERANCE_S) {
  if (typeof secret !== "string" || secret.length < 8) return false;
  const parsed = parseStripeSignature(header, nowMs, toleranceS);
  if (!parsed) return false;
  const expected = await hmacHex(secret, parsed.t + "." + rawBody);
  return parsed.v1.some((sig) => timingSafeEqualHex(sig.toLowerCase(), expected));
}

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PRIVATE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function page(title, body, status = 200, extraHeaders = null) {
  const html =
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<meta name=\"robots\" content=\"noindex, nofollow\"><title>" + esc(title) + "</title>" +
    "<style>*,*::before,*::after{box-sizing:border-box}" +
    "body{font-family:system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#111}" +
    "code{word-break:break-all}label{display:block;margin:.5rem 0}" +
    "input[type=text],input[type=password],input[type=url],input[type=email]{display:block;width:100%;max-width:100%;padding:.45rem .5rem;margin-top:.25rem;border:1px solid #888;border-radius:0;font:inherit}" +
    "button{padding:.45rem .85rem;margin:.3rem 0;border:1px solid #444;border-radius:0;background:#f7f7f7;color:#111;font:inherit;cursor:pointer}" +
    ".note{color:#444}</style></head><body>" +
    body +
    "<p class=\"note\"><a href=\"/status\">Status</a> · <a href=\"/privacy\">Privacy</a></p></body></html>";
  return new Response(html, { status, headers: extraHeaders ? { ...PRIVATE_HEADERS, ...extraHeaders } : PRIVATE_HEADERS });
}

function getCookie(request, name) {
  const raw = request.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function encodeClaimCookie(secret, payload) {
  const enc = await encryptDestination(secret, "claim-cookie", JSON.stringify(payload));
  return (
    CLAIM_COOKIE_NAME +
    "=" +
    encodeURIComponent(enc) +
    "; HttpOnly; Secure; SameSite=Strict; Path=/status/alerts; Max-Age=" +
    CLAIM_COOKIE_MAX_AGE_S
  );
}

async function decodeClaimCookie(secret, request, nowMs) {
  if (typeof secret !== "string" || secret.length < 16) return null;
  const raw = getCookie(request, CLAIM_COOKIE_NAME);
  if (!raw) return null;
  try {
    const dec = await decryptDestination(secret, "claim-cookie", decodeURIComponent(raw));
    const parsed = JSON.parse(dec);
    if (
      parsed &&
      Number.isInteger(parsed.teamId) &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.manage === "string" &&
      typeof parsed.unsub === "string" &&
      Number.isFinite(parsed.exp) &&
      parsed.exp > nowMs
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function text(body, status) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

async function readBody(request) {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > MAX_BODY_BYTES) return null;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) return null;
  return new TextDecoder().decode(bytes);
}

// Fails closed: the request must carry Origin equal to this site, or, when
// Origin is absent, Sec-Fetch-Site: same-origin.
function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === ORIGIN;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

async function setupReady(db) {
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('alert_teams', 'alert_watches', 'alert_stripe_events')")
      .first();
    if (Number(row?.n) !== 3) return false;
    await db.prepare("SELECT manage_token_hash, canceled_at, paused_at, unsubscribe_token_enc, email_confirm_token_hash FROM alert_teams LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

// --- Stripe webhook ---------------------------------------------------------

const idOf = (v) => (typeof v === "string" ? v : v && typeof v.id === "string" ? v.id : null);

// The Drift Alerts item. Quantity 0 bills nothing, so it does not count. A
// quantity above 1 still gives one team.
function driftAlertsItem(sub) {
  const items = sub?.items?.data;
  if (!Array.isArray(items)) return null;
  return items.find((it) => it?.price?.id === DRIFT_ALERTS_PRICE_ID && it.quantity !== 0) ?? null;
}

function subscriptionMatches(sub) {
  return driftAlertsItem(sub) !== null;
}

// While collection is paused Stripe takes no payment, but the status can stay active.
const collectionPaused = (sub) => Boolean(sub?.pause_collection);

// Start of the current billing period in unix seconds, or 0 when unknown.
// Newer Stripe API versions put it on the item, older ones on the subscription.
function periodStart(sub) {
  const start = driftAlertsItem(sub)?.current_period_start ?? sub?.current_period_start;
  return Number.isInteger(start) ? start : 0;
}

// --- billing holds ------------------------------------------------------------
//
// A refund or dispute does not change the subscription status in Stripe, so a
// later "active" event or the daily reconcile would undo a plain status change.
// Holds are therefore kept in pause_reason, separated by one space, which needs
// no migration:
//   billing_refund:<period start>:<charge id>  ends when a later period starts
//   billing_dispute:<dispute id>               ends when that dispute is won or withdrawn
// The older "billing_refund:<period start>" is still read. The team is active
// again only when no hold is left. A held team is 'inactive', and inactive teams
// cannot change settings, so the manage page cannot clear a hold. alerts.mjs
// keeps any value that starts with "billing_". paused_at is left alone.
const REFUND_HOLD = "billing_refund:";
const DISPUTE_HOLD = "billing_dispute:";
const NOT_HELD_SQL = "(pause_reason IS NULL OR pause_reason NOT GLOB 'billing_*')";
// Only the newest refund holds matter: they end when a later period starts, so
// the one with the latest start always outlives the others.
const MAX_REFUND_HOLDS = 5;
const MAX_DISPUTE_HOLDS = 20;
// Stands for every dispute above the limit. No Stripe id matches it, so it
// stays until someone checks the team by hand.
const DISPUTE_OVERFLOW = DISPUTE_HOLD + "overflow";
const WRITE_ATTEMPTS = 5;

const holdsOf = (reason) => (typeof reason === "string" && reason.startsWith("billing_") ? reason.split(" ").filter(Boolean) : []);

// Period start of a refund hold, or null for any other hold. A refund hold
// that cannot be read counts as "other", so it never ends by itself.
function refundHoldStart(hold) {
  const m = /^billing_refund:(\d+)(?::[A-Za-z0-9_]*)?$/.exec(hold);
  return m ? Number(m[1]) : null;
}

function addHold(holds, hold) {
  if (holds.includes(hold)) return holds;
  if (hold.startsWith(REFUND_HOLD)) {
    const others = holds.filter((h) => refundHoldStart(h) === null);
    const refunds = holds.filter((h) => refundHoldStart(h) !== null).concat(hold);
    refunds.sort((a, b) => refundHoldStart(b) - refundHoldStart(a));
    return [...others, ...refunds.slice(0, MAX_REFUND_HOLDS)];
  }
  if (holds.filter((h) => h.startsWith(DISPUTE_HOLD)).length < MAX_DISPUTE_HOLDS) return [...holds, hold];
  console.error("mcp-status: alerts team has too many disputes; check by hand");
  return holds.includes(DISPUTE_OVERFLOW) ? holds : [...holds, DISPUTE_OVERFLOW];
}

// The team state for what Stripe reports now, after holds. Refund holds of an
// earlier period end only while Stripe reports the subscription as active.
function withHolds(status, start, holds) {
  if (status !== "active") return { status, holds };
  const left = holds.filter((h) => refundHoldStart(h) === null || refundHoldStart(h) >= start);
  return { status: left.length ? "inactive" : "active", holds: left };
}

// Writes status and holds only if the row is unchanged since it was read, so
// two webhooks at once cannot drop each other's holds. Returns false when the
// row changed; the caller reads it again.
async function writeTeamState(db, row, next, nowMs, { customer = null, eventCreated = row.stripe_event_created } = {}) {
  const had = holdsOf(row.pause_reason).length > 0;
  const mode = next.holds.length ? "set" : had ? "clear" : "keep";
  const res = await db
    .prepare(
      "UPDATE alert_teams SET status = ?1," +
        " pause_reason = CASE ?2 WHEN 'set' THEN ?3 WHEN 'clear' THEN CASE WHEN paused_at IS NULL THEN NULL ELSE 'manual' END ELSE pause_reason END," +
        " stripe_customer_id = COALESCE(?4, stripe_customer_id)," +
        " stripe_event_created = ?5," +
        " canceled_at = CASE WHEN ?1 = 'canceled' THEN COALESCE(canceled_at, ?6) ELSE NULL END" +
        " WHERE id = ?7 AND status = ?8 AND pause_reason IS ?9 AND stripe_event_created IS ?10",
    )
    .bind(next.status, mode, next.holds.join(" "), customer, eventCreated, iso(nowMs), row.id, row.status, row.pause_reason, row.stripe_event_created)
    .run();
  return Number(res?.meta?.changes ?? 0) === 1;
}

const teamById = (db, id) => db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(id).first();

// Maps a Stripe subscription status to alert_teams.status.
export function teamStatusFor(subStatus) {
  if (subStatus === "active" || subStatus === "trialing") return "active";
  if (subStatus === "canceled" || subStatus === "incomplete_expired") return "canceled";
  return "inactive";
}

// Updates an existing team only. Webhooks never create teams.
// - A subscription that no longer has the Drift Alerts price loses access.
// - An event older than the newest applied event is ignored.
// - Events of the same event.created second have no known order. When one would
//   change the stored status, Stripe is read and its current state is applied.
// - A canceled subscription stays canceled.
// - A refund or dispute hold keeps the team inactive (see billing holds).
async function applySubscription(db, env, sub, eventCreated, nowMs, fetchImpl, { deleted = false } = {}) {
  const subId = typeof sub?.id === "string" ? sub.id : null;
  if (!subId) return "ignored";
  const reported =
    deleted || teamStatusFor(sub.status) === "canceled" ? "canceled" : !subscriptionMatches(sub) || collectionPaused(sub) ? "inactive" : teamStatusFor(sub.status);
  for (let i = 0; i < WRITE_ATTEMPTS; i++) {
    const row = await db.prepare("SELECT * FROM alert_teams WHERE stripe_subscription_id = ?").bind(subId).first();
    if (!row) return "ignored";
    if (row.status === "canceled" && reported !== "canceled") return "stale";
    if (row.stripe_event_created !== null && row.stripe_event_created > eventCreated) return "stale";
    const holds = holdsOf(row.pause_reason);
    let used = sub;
    let next = withHolds(reported, periodStart(sub), holds);
    if (row.stripe_event_created === eventCreated && reported !== "canceled" && next.status !== row.status) {
      const current = await readTeamStatus(env, row, fetchImpl);
      used = current.sub;
      next = withHolds(current.status, periodStart(used), holds);
      if (next.status === row.status) return "stale";
    }
    if (await writeTeamState(db, row, next, nowMs, { customer: idOf(used?.customer), eventCreated })) {
      return next.status === "canceled" || subscriptionMatches(used) ? "updated" : "product_removed";
    }
  }
  throw stripeError("stripe_retry");
}

// Like stripeGet, for an object that must exist: a 404 or another object is a
// failed read, so the webhook answers 500 and Stripe retries.
async function stripeRead(env, kind, id, fetchImpl) {
  const obj = await stripeGet(env, kind + "/" + encodeURIComponent(id), fetchImpl);
  if (!obj || obj.id !== id) throw stripeError("stripe_retry");
  return obj;
}

// The subscription an invoice bills. Newer Stripe API versions put it under
// parent, older ones on the invoice.
const invoiceSubscription = (invoice) => idOf(invoice?.parent?.subscription_details?.subscription) ?? idOf(invoice?.subscription);

// Ids of the subscriptions a charge paid for. Empty for a one-off charge. Older
// Stripe API versions name the invoice on the charge; newer ones link it
// through invoice payments.
async function subscriptionsOfCharge(env, charge, fetchImpl) {
  const invoiceIds = new Set();
  const direct = idOf(charge?.invoice);
  const intent = idOf(charge?.payment_intent);
  if (direct) {
    invoiceIds.add(direct);
  } else if (intent) {
    const payments = await stripeList(env, "invoice_payments?payment[type]=payment_intent&payment[payment_intent]=" + encodeURIComponent(intent), fetchImpl);
    if (!payments) {
      // Old API versions have no invoice payments, and say invoice: null.
      if (charge.invoice === null) return new Set();
      throw stripeError("stripe_retry");
    }
    for (const payment of payments) {
      const invoice = idOf(payment?.invoice);
      const paidBy = idOf(payment?.payment?.payment_intent);
      if (!invoice || (paidBy && paidBy !== intent)) throw stripeError("stripe_retry");
      invoiceIds.add(invoice);
    }
  }
  const subs = new Set();
  for (const id of invoiceIds) {
    const subId = invoiceSubscription(await stripeRead(env, "invoices", id, fetchImpl));
    if (subId) subs.add(subId);
  }
  return subs;
}

// The teams whose own subscription a charge paid for. The customer narrows the
// search, so charges of other customers cause no Stripe reads.
async function teamsForCharge(db, env, charge, fetchImpl) {
  const customer = idOf(charge?.customer);
  if (!customer) return [];
  const rows = (await db.prepare("SELECT id, stripe_subscription_id FROM alert_teams WHERE stripe_customer_id = ? AND status <> 'canceled'").bind(customer).all()).results;
  if (!rows.length) return [];
  const subs = await subscriptionsOfCharge(env, charge, fetchImpl);
  return rows.filter((row) => subs.has(row.stripe_subscription_id));
}

// True when a charge belongs to the current period, or when that is unknown.
const inPeriod = (charge, start) => !(start && Number.isInteger(charge.created) && charge.created < start - REFUND_PERIOD_SLACK_S);

// Adds a hold and suspends the team. holdFor(row) returns the hold, or null to
// leave the team alone. It runs again when the row changed under the write.
async function suspendTeam(db, teamId, holdFor, nowMs) {
  for (let i = 0; i < WRITE_ATTEMPTS; i++) {
    const row = await teamById(db, teamId);
    if (!row || row.status === "canceled") return false;
    const hold = await holdFor(row);
    if (!hold) return false;
    if (await writeTeamState(db, row, { status: "inactive", holds: addHold(holdsOf(row.pause_reason), hold) }, nowMs)) return true;
  }
  throw stripeError("stripe_retry");
}

// A full refund of the current period suspends the team. Partial refunds and
// refunds of an earlier period do not.
async function applyRefund(db, env, charge, nowMs, fetchImpl) {
  if (charge?.refunded !== true) return "ignored";
  const chargeId = stripeIdOrThrow(charge.id);
  let outcome = "ignored";
  for (const team of await teamsForCharge(db, env, charge, fetchImpl)) {
    const holdFor = async (row) => {
      const { sub } = await readTeamStatus(env, row, fetchImpl);
      const start = periodStart(sub);
      if (!inPeriod(charge, start)) return null;
      return REFUND_HOLD + (start || (Number.isInteger(charge.created) ? charge.created : 0)) + ":" + chargeId;
    };
    if (await suspendTeam(db, team.id, holdFor, nowMs)) outcome = "suspended";
  }
  return outcome;
}

// Ids are stored in a space-separated list, so their characters are checked.
function stripeIdOrThrow(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_]{1,100}$/.test(id)) throw stripeError("bad_id");
  return id;
}

// What a dispute status means for access:
//   "cleared"  won, or an inquiry that closed without a chargeback
//   "inquiry"  no money has been taken back
//   "held"     everything else, including lost and any new status
function disputeEffect(status) {
  if (typeof status !== "string" || !status) throw stripeError("stripe_retry");
  if (status === "won" || status === "warning_closed") return "cleared";
  return status.startsWith("warning_") ? "inquiry" : "held";
}

const readDisputeEffect = async (env, id, fetchImpl) => disputeEffect((await stripeRead(env, "disputes", id, fetchImpl)).status);

// A chargeback suspends the team. An inquiry (warning_*) has taken no money
// back, so it does not; if it becomes a chargeback, funds_withdrawn follows.
//
// Stripe does not send events in order, so the dispute may already be closed.
// It is read before the hold is written, and again after. A close handled
// before the write is seen by the second read, and a close handled after the
// write finds the hold, so no order leaves the team suspended.
async function applyDispute(db, env, dispute, nowMs, fetchImpl) {
  const chargeId = idOf(dispute?.charge);
  if (typeof dispute?.id !== "string" || !chargeId) return "ignored";
  if (String(dispute.status ?? "").startsWith("warning_") || dispute.status === "won") return "ignored";
  const disputeId = stripeIdOrThrow(dispute.id);
  const charge = await stripeRead(env, "charges", chargeId, fetchImpl);
  const teams = await teamsForCharge(db, env, charge, fetchImpl);
  if (!teams.length) return "ignored";
  const before = await readDisputeEffect(env, disputeId, fetchImpl);
  // An earlier try may have written the hold and then failed, so release it.
  if (before === "cleared") return releaseDispute(db, env, disputeId, nowMs, fetchImpl);
  if (before === "inquiry") return "ignored";
  let suspended = false;
  for (const team of teams) {
    if (await suspendTeam(db, team.id, () => DISPUTE_HOLD + disputeId, nowMs)) suspended = true;
  }
  if (!suspended) return "ignored";
  if ((await readDisputeEffect(env, disputeId, fetchImpl)) === "cleared") return releaseDispute(db, env, disputeId, nowMs, fetchImpl);
  return "suspended";
}

// A won or withdrawn dispute lifts its own hold. A lost dispute keeps it.
async function applyDisputeClosed(db, env, dispute, nowMs, fetchImpl) {
  if (typeof dispute?.id !== "string" || (dispute.status !== "won" && dispute.status !== "warning_closed")) return "ignored";
  return releaseDispute(db, env, stripeIdOrThrow(dispute.id), nowMs, fetchImpl);
}

// Removes one dispute hold. The team gets what Stripe reports now, unless
// another hold is left.
async function releaseDispute(db, env, disputeId, nowMs, fetchImpl) {
  const hold = DISPUTE_HOLD + disputeId;
  const find = "SELECT * FROM alert_teams WHERE pause_reason GLOB 'billing_*' AND instr(' ' || pause_reason || ' ', ?) > 0 AND status <> 'canceled' ORDER BY id LIMIT 1";
  let outcome = "ignored";
  for (let i = 0; i < WRITE_ATTEMPTS; i++) {
    const row = await db.prepare(find).bind(" " + hold + " ").first();
    if (!row) return outcome;
    const { sub, status } = await readTeamStatus(env, row, fetchImpl);
    const next = withHolds(status, periodStart(sub), holdsOf(row.pause_reason).filter((h) => h !== hold));
    if (await writeTeamState(db, row, next, nowMs)) outcome = next.holds.length ? "still_held" : "restored";
  }
  // The row kept changing during the reads. Fail so Stripe retries.
  throw stripeError("stripe_retry");
}

// True when the payment for the current period was fully refunded, or when any
// payment of the subscription has an open or lost chargeback. Used at claim,
// because refund and dispute events that arrive before a team exists are not
// stored. Throws when Stripe does not give a clear answer.
async function paymentTakenBack(env, sub, fetchImpl) {
  const start = periodStart(sub);
  const invoices = await stripeListRequired(env, "invoices?subscription=" + encodeURIComponent(sub.id), fetchImpl);
  // A paid Checkout subscription always has an invoice.
  if (!invoices.length) throw stripeError("stripe_retry");
  for (const invoice of invoices) {
    if (typeof invoice?.id !== "string" || (invoiceSubscription(invoice) ?? sub.id) !== sub.id) throw stripeError("stripe_retry");
    for (const charge of await chargesOfInvoice(env, invoice, fetchImpl)) {
      if (typeof charge?.id !== "string") throw stripeError("stripe_retry");
      if (charge.status === "failed") continue;
      if (charge.refunded === true && inPeriod(charge, start)) return true;
      const disputes = await stripeListRequired(env, "disputes?charge=" + encodeURIComponent(charge.id), fetchImpl);
      if (disputes.some((dispute) => disputeEffect(dispute?.status) === "held")) return true;
    }
  }
  return false;
}

// Every charge made for an invoice. Older Stripe API versions name the payment
// on the invoice; newer ones list invoice payments.
async function chargesOfInvoice(env, invoice, fetchImpl) {
  const intents = new Set();
  const chargeIds = new Set();
  let external = false;
  if (idOf(invoice.payment_intent)) intents.add(idOf(invoice.payment_intent));
  else if (idOf(invoice.charge)) chargeIds.add(idOf(invoice.charge));
  else {
    const payments = await stripeList(env, "invoice_payments?invoice=" + encodeURIComponent(invoice.id), fetchImpl);
    // Old API versions have no invoice payments, and say payment_intent: null.
    if (!payments && invoice.payment_intent !== null) throw stripeError("stripe_retry");
    for (const item of payments ?? []) {
      const intent = idOf(item?.payment?.payment_intent);
      const charge = idOf(item?.payment?.charge);
      if (intent) intents.add(intent);
      else if (charge) chargeIds.add(charge);
      else if (item?.payment?.type === "payment_record") external = true;
      else throw stripeError("stripe_retry");
    }
  }
  const charges = [];
  for (const id of intents) charges.push(...(await stripeListRequired(env, "charges?payment_intent=" + encodeURIComponent(id), fetchImpl)));
  for (const id of chargeIds) charges.push(await stripeRead(env, "charges", id, fetchImpl));
  // Money was collected, so a missing charge means the answer is incomplete.
  if (!charges.length && !external && invoice.amount_paid > 0) throw stripeError("stripe_retry");
  return charges;
}

// The signature is checked before any database work, and a missing, malformed,
// or old signature header is refused before the body is read. There is no
// request limit here: a bad signature is only known after the check itself, so
// a limit would save nothing, and refusing by address could drop a real event.
export async function handleStripeWebhook(request, env, { nowMs, fetchImpl = (...args) => fetch(...args) }) {
  const secret = env?.STRIPE_WEBHOOK_SECRET;
  if (typeof secret !== "string" || !secret) return text("webhook not configured", 503);
  const signature = request.headers.get("stripe-signature");
  if (!parseStripeSignature(signature, nowMs, STRIPE_TOLERANCE_S)) return text("bad signature", 400);
  const raw = await readBody(request);
  if (raw === null) return text("too large", 413);
  if (!(await verifyStripeSignature(raw, signature, secret, nowMs))) return text("bad signature", 400);
  const db = env?.STATUS_DB;
  if (!db || !(await setupReady(db))) return text("not ready", 503);
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return text("bad json", 400);
  }
  if (typeof event?.id !== "string" || typeof event?.type !== "string") return text("bad event", 400);
  if (event.livemode !== true) {
    // Only live-mode events are applied.
    return text("livemode ignored", 200);
  }

  const seen = await db.prepare("SELECT id FROM alert_stripe_events WHERE id = ?").bind(event.id).first();
  if (seen) return text("duplicate", 200);

  const obj = event?.data?.object ?? {};
  const created = Number.isInteger(event.created) ? event.created : Math.floor(nowMs / 1000);
  let outcome = "ignored";
  try {
    switch (event.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        outcome = await applySubscription(db, env, obj, created, nowMs, fetchImpl);
        break;
      case "customer.subscription.deleted":
        outcome = await applySubscription(db, env, obj, created, nowMs, fetchImpl, { deleted: true });
        break;
      case "charge.refunded":
        outcome = await applyRefund(db, env, obj, nowMs, fetchImpl);
        break;
      case "charge.dispute.created":
      case "charge.dispute.funds_withdrawn":
        outcome = await applyDispute(db, env, obj, nowMs, fetchImpl);
        break;
      case "charge.dispute.closed":
        outcome = await applyDisputeClosed(db, env, obj, nowMs, fetchImpl);
        break;
      default:
        outcome = "ignored";
    }
    // Record the event only after it was handled, so Stripe retries failures.
    await db.prepare("INSERT OR IGNORE INTO alert_stripe_events (id, received_at) VALUES (?, ?)").bind(event.id, iso(nowMs)).run();
  } catch (err) {
    console.error("mcp-status: alerts webhook failed:", err instanceof Error ? err.code ?? err.name : "error");
    return text("error", 500);
  }
  return text(outcome, 200);
}

export const STRIPE_TIMEOUT_MS = 8000;

function stripeError(code) {
  const err = new Error("stripe " + code);
  err.code = code;
  return err;
}

// Reads from Stripe. Returns null only for 404 (final). Throws
// stripe_unavailable when the key is missing, and stripe_retry for timeouts,
// network errors, 429, 5xx, other non-2xx, and malformed or error payloads,
// so the caller can fail without recording the event.
async function stripeFetchJson(env, path, fetchImpl) {
  const key = env?.STRIPE_ALERTS_API_KEY;
  if (typeof key !== "string" || !key) throw stripeError("stripe_unavailable");
  let res;
  try {
    res = await fetchImpl("https://api.stripe.com/v1/" + path, {
      headers: { authorization: "Bearer " + key },
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
  } catch {
    throw stripeError("stripe_retry");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw stripeError("stripe_retry");
  let data;
  try {
    data = await res.json();
  } catch {
    throw stripeError("stripe_retry");
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error) {
    throw stripeError("stripe_retry");
  }
  return data;
}

// Reads one object, which must have an id.
async function stripeGet(env, path, fetchImpl) {
  const data = await stripeFetchJson(env, path, fetchImpl);
  if (data && typeof data.id !== "string") throw stripeError("stripe_retry");
  return data;
}

const MAX_LIST_PAGES = 5;

// Reads every item of a list. path must have a query string. A list that is
// malformed or longer than MAX_LIST_PAGES throws, so it is never half read.
async function stripeList(env, path, fetchImpl) {
  const items = [];
  let after = "";
  for (let i = 0; i < MAX_LIST_PAGES; i++) {
    const page = await stripeFetchJson(env, path + "&limit=100" + after, fetchImpl);
    if (page === null && i === 0) return null;
    if (page?.object !== "list" || !Array.isArray(page.data)) throw stripeError("stripe_retry");
    items.push(...page.data);
    if (page.has_more !== true) return items;
    const last = page.data.at(-1)?.id;
    if (typeof last !== "string") break;
    after = "&starting_after=" + encodeURIComponent(last);
  }
  throw stripeError("stripe_retry");
}

async function stripeListRequired(env, path, fetchImpl) {
  const items = await stripeList(env, path, fetchImpl);
  if (!items) throw stripeError("stripe_retry");
  return items;
}

// A subscription gives access only when it is live, has the Drift Alerts price
// with a quantity above 0, is active or trialing, and collection is not paused.
function entitled(sub, subId) {
  return Boolean(
    sub &&
      sub.id === subId &&
      sub.deleted !== true &&
      sub.livemode === true &&
      subscriptionMatches(sub) &&
      !collectionPaused(sub) &&
      (sub.status === "active" || sub.status === "trialing"),
  );
}

// Re-reads Stripe for an existing team. A payment or account error throws.
// A successful recheck cancels the team when it is no longer entitled.
async function recheckTeam(db, env, team, nowMs, fetchImpl, clock = () => nowMs) {
  let sub = await stripeGet(env, "subscriptions/" + encodeURIComponent(team.stripe_subscription_id), fetchImpl);
  if (sub && (sub.id !== team.stripe_subscription_id || typeof sub.status !== "string" || !Array.isArray(sub.items?.data))) {
    throw stripeError("stripe_retry");
  }
  team.refetchedAt = clock();
  team.sub = sub;
  if (entitled(sub, team.stripe_subscription_id)) return true;
  if (!sub || sub.deleted === true || sub.status === "canceled" || sub.status === "incomplete_expired") {
    await db
      .prepare("UPDATE alert_teams SET status = 'canceled', canceled_at = COALESCE(canceled_at, ?) WHERE id = ? AND status <> 'canceled'")
      .bind(iso(nowMs), team.id)
      .run();
    return false;
  }
  await db.prepare("DELETE FROM alert_teams WHERE id = ? AND claimed_at IS NULL").bind(team.id).run();
  return "retry";
}

// --- setup claim ------------------------------------------------------------

const normalizeEmail = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

// The session id travels in a URL, so holding it does not prove payment. The
// caller must also give the email address used at checkout. That address is
// never shown, and a wrong one is refused before any database work.
async function claimFromSession(db, env, sessionId, email, nowMs, fetchImpl, clock = () => nowMs) {
  if (!/^cs_[A-Za-z0-9_]{8,200}$/.test(sessionId)) return { error: "This setup link is not valid." };
  if (typeof env?.STRIPE_ALERTS_API_KEY !== "string" || !env.STRIPE_ALERTS_API_KEY) {
    return { error: "Setup is not available yet. Please try again later.", unavailable: true };
  }
  if (typeof env?.ALERTS_SECRET_KEY !== "string" || env.ALERTS_SECRET_KEY.length < 16) {
    return { error: "Setup is not available yet. Please try again later.", unavailable: true };
  }
  if (!normalizeEmail(email)) return { error: "Enter the email address used at checkout.", askEmail: true };
  let session;
  try {
    session = await stripeGet(
      env,
      "checkout/sessions/" + encodeURIComponent(sessionId) + "?expand[]=line_items",
      fetchImpl,
    );
  } catch {
    return { error: "This setup link could not be checked. Please try again later.", unavailable: true };
  }
  if (!session) return { error: "This setup link is not valid." };
  const refused = { error: "This setup link is not for a paid Team Drift Alerts subscription." };
  if (session.livemode !== true) return refused;
  const lines = session?.line_items?.data ?? [];
  const ours = lines.some((l) => l?.price?.id === DRIFT_ALERTS_PRICE_ID);
  if (!ours || session.mode !== "subscription" || session.status !== "complete" || session.payment_status !== "paid") {
    return refused;
  }
  if (!Number.isFinite(session.created) || nowMs - session.created * 1000 > CLAIM_WINDOW_MS) {
    return { error: "This setup link has expired. Contact support@nodewright.com to get access." };
  }
  const payerEmail = normalizeEmail(session.customer_details?.email) || normalizeEmail(session.customer_email);
  if (!payerEmail) return { error: "This setup link could not be matched to a payer. Contact support@nodewright.com to get access." };
  if (normalizeEmail(email) !== payerEmail) {
    return { error: "That is not the email address used at checkout. Check your Stripe receipt, or contact support@nodewright.com.", askEmail: true };
  }
  const subId = idOf(session.subscription);
  if (!subId) return { error: "This setup link is not for a subscription." };

  let sub;
  try {
    sub = await stripeGet(env, "subscriptions/" + encodeURIComponent(subId), fetchImpl);
  } catch {
    return { error: "This setup link could not be checked. Please try again later.", unavailable: true };
  }
  if (!entitled(sub, subId)) return refused;

  let team = await db.prepare("SELECT * FROM alert_teams WHERE stripe_subscription_id = ?").bind(subId).first();
  let inserted = false;
  if (!team) {
    const insertedResult = await db
      .prepare(
        "INSERT OR IGNORE INTO alert_teams (stripe_subscription_id, stripe_customer_id, stripe_checkout_session_id, status, created_at, canceled_at, stripe_event_created)" +
          " VALUES (?, ?, ?, 'active', ?, NULL, ?)",
      )
      .bind(subId, idOf(sub.customer) ?? idOf(session.customer), sessionId, iso(nowMs), Math.floor(nowMs / 1000))
      .run();
    inserted = Number(insertedResult?.meta?.changes ?? 0) === 1;
    team = await db.prepare("SELECT * FROM alert_teams WHERE stripe_subscription_id = ?").bind(subId).first();
  }
  if (!team) return { error: "Setup failed. Please try again later." };
  if (team.stripe_checkout_session_id && team.stripe_checkout_session_id !== sessionId) {
    return { error: "This setup link is not valid." };
  }
  if (team.claimed_at) return { error: "This subscription was already set up. Open the manage page with your private token.", claimed: true, teamId: team.id };

  // A cancellation may have arrived before the insert, when webhooks had no team to update.
  try {
    const checked = await recheckTeam(db, env, team, nowMs, fetchImpl, clock);
    if (checked === "retry") {
      return { error: "Your subscription is not active for Team Drift Alerts right now. Please try again later.", unavailable: true };
    }
    if (!checked) return refused;
    // The same goes for a refund or dispute. Later ones find the row and hold it.
    if (await paymentTakenBack(env, team.sub, fetchImpl)) {
      await db.prepare("DELETE FROM alert_teams WHERE id = ? AND claimed_at IS NULL").bind(team.id).run();
      return { error: "The payment for this subscription was refunded or is disputed, so it cannot be set up. Contact support@nodewright.com." };
    }
  } catch {
    if (inserted) {
      await db.prepare("DELETE FROM alert_teams WHERE id = ? AND claimed_at IS NULL").bind(team.id).run();
    }
    return { error: "This setup link could not be checked. Please try again later.", unavailable: true };
  }

  const manage = randomToken();
  const unsub = randomToken();
  const unsubEnc = await encryptDestination(env.ALERTS_SECRET_KEY, team.id + ":unsub", unsub);
  const res = await db
    .prepare("UPDATE alert_teams SET manage_token_hash = ?, unsubscribe_token_hash = ?, unsubscribe_token_enc = ?, claimed_at = ?, stripe_event_created = MAX(COALESCE(stripe_event_created, ?), ?) WHERE id = ? AND claimed_at IS NULL AND status = 'active'")
    .bind(await sha256Hex(manage), await sha256Hex(unsub), unsubEnc, iso(nowMs), Math.floor(team.refetchedAt / 1000), Math.floor(team.refetchedAt / 1000), team.id)
    .run();
  if (Number(res?.meta?.changes ?? 0) !== 1) {
    const current = await db.prepare("SELECT claimed_at FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (current?.claimed_at) return { error: "This subscription was already set up. Open the manage page with your private token.", claimed: true, teamId: team.id };
    return refused;
  }
  team = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
  return { team, manage, unsub };
}

// --- management -------------------------------------------------------------

async function teamByManageToken(db, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  return db.prepare("SELECT * FROM alert_teams WHERE manage_token_hash = ?").bind(await sha256Hex(token)).first();
}

async function watchesOf(db, teamId) {
  return (await db.prepare("SELECT server_name FROM alert_watches WHERE team_id = ? ORDER BY server_name").bind(teamId).all()).results;
}

async function findServer(db, input) {
  const q = String(input ?? "").trim();
  if (!q || q.length > 214) return null;
  return db
    .prepare(
      "SELECT s.name FROM servers s WHERE (s.name = ?1 OR s.slug = ?1 OR s.name = (SELECT name FROM slug_aliases WHERE old_slug = ?1))" +
        " AND s.removed_at IS NULL AND s.opted_out = 0" +
        " AND NOT EXISTS (SELECT 1 FROM remotes hr WHERE hr.server_name = s.name AND " + OPTOUT_HOST_SQL("hr.host") + ")" +
        " AND EXISTS (SELECT 1 FROM remotes r WHERE r.server_name = s.name AND " + ACTIVE_REMOTE_SQL("r") + ") LIMIT 1",
    )
    .bind(q)
    .first();
}

function manageForm(token, action, inner, label) {
  return (
    "<form method=\"post\" action=\"/status/alerts/manage\">" +
    "<input type=\"hidden\" name=\"token\" value=\"" + esc(token) + "\">" +
    "<input type=\"hidden\" name=\"action\" value=\"" + esc(action) + "\">" +
    inner +
    "<button type=\"submit\">" + esc(label) + "</button></form>"
  );
}

async function renderManage(db, team, token, { message = "", unsub = null, status = 200 } = {}) {
  const watches = await watchesOf(db, team.id);
  const billing =
    team.status === "active" ? "active" : team.status === "canceled" ? "canceled" : "not active";
  let html = "<h1>Team Drift Alerts setup</h1>";
  if (message) html += "<p><strong>" + esc(message) + "</strong></p>";
  if (unsub) {
    html +=
      "<p>Save your private management token now. It is shown only once.</p><p><code>" + esc(token) + "</code></p>" +
      "<p>Your unsubscribe link, also shown only once:</p><p><code>" + esc(ORIGIN + "/status/alerts/unsubscribe?token=" + unsub) + "</code></p>";
  }
  html += "<p>Subscription: " + esc(billing) + ". Alerts are sending now for active subscriptions with a confirmed destination, unless alerts are paused or stopped.</p>";
  if (team.unsubscribed_at) html += "<p>Alerts are stopped for this team.</p>";
  html += "<h2>Watched servers (" + watches.length + " of " + MAX_SERVERS_PER_TEAM + ")</h2>";
  if (watches.length) {
    html += "<ul>" + watches.map((w) => "<li>" + esc(w.server_name) + " " + manageForm(token, "remove", "<input type=\"hidden\" name=\"server\" value=\"" + esc(w.server_name) + "\">", "Remove") + "</li>").join("") + "</ul>";
  } else {
    html += "<p>No servers yet.</p>";
  }
  if (watches.length < MAX_SERVERS_PER_TEAM) {
    html += manageForm(token, "add", "<label>Server name or status slug <input type=\"text\" name=\"server\" maxlength=\"214\"></label>", "Add server");
  }
  html += "<h2>Alert destination</h2>";
  html += "<p>Limit: one destination per team, either an email address or a Slack incoming webhook URL. At most 1 message per 15 minutes and 20 messages per day.</p>";
  if (team.channel === "email" || team.channel === "slack") {
    const kindLabel = team.channel === "email" ? "An email" : "A Slack";
    html += "<p>" + kindLabel + " destination is saved" + (team.destination_verified_at ? " and confirmed." : ", not confirmed yet.") + "</p>";
    if (!team.destination_verified_at) {
      if (team.channel === "email") {
        html += manageForm(token, "send_confirm", "", "Send confirmation email");
      } else {
        html += manageForm(token, "confirm", "", "Confirm this destination");
      }
    }
    if (team.paused_at) {
      html += "<p><strong>Delivery is paused for this destination.</strong> Replace the destination or resume alerts below.</p>";
      html += manageForm(token, "resume", "", "Resume alerts");
    } else if (team.destination_verified_at) {
      html += manageForm(token, "pause", "", "Pause alerts");
    }
  }
  html += manageForm(
    token,
    "destination",
    "<label>Email address or Slack incoming webhook URL <input type=\"text\" name=\"destination\" placeholder=\"alerts@example.com or https://hooks.slack.com/services/...\"></label>",
    team.channel ? "Replace destination" : "Save destination",
  );
  html += "<p class=\"note\">Stopping alerts does not cancel the subscription. To cancel or ask for a refund, email <a href=\"mailto:support@nodewright.com\">support@nodewright.com</a>. You can also cancel in the <a href=\"https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00\">Stripe customer portal</a>. See <a href=\"/terms#paid\">paid plan terms</a>.</p>";
  return page("Team Drift Alerts setup", html, status);
}

function refuseChange(db, team, token) {
  const message =
    team.status === "canceled"
      ? "This subscription is canceled, so settings cannot be changed."
      : "This subscription is not active, so settings cannot be changed. Fix the payment in the Stripe customer portal linked below, or email support@nodewright.com. Settings open again when Stripe reports the subscription as active.";
  return renderManage(db, team, token, { message, status: 409 });
}

const isEditable = (team) => team.status === "active" && !holdsOf(team.pause_reason).length;

// After a write that changed nothing: the team if it was suspended meanwhile,
// or null if the write had nothing to do.
async function suspendedSince(db, team, result) {
  if (Number(result?.meta?.changes ?? 0) > 0) return null;
  const fresh = (await teamById(db, team.id)) ?? { ...team, status: "canceled" };
  return isEditable(fresh) ? null : fresh;
}

// Settings writes repeat this check, because a refund or dispute can suspend
// the team after the page read it.
const EDITABLE_SQL = "status = 'active' AND " + NOT_HELD_SQL;

async function handleManage(db, env, form, nowMs) {
  const token = form.get("token") ?? "";
  const team = await teamByManageToken(db, token);
  if (!team) return page("Team Drift Alerts", "<h1>Team Drift Alerts</h1><p>That private token is not valid.</p>", 403);
  const action = form.get("action") ?? "";
  if (team.status !== "active" && action !== "" && action !== "view") return refuseChange(db, team, token);
  if (action === "add") {
    const server = await findServer(db, form.get("server"));
    if (!server) return renderManage(db, team, token, { message: "That server is not a tracked public server.", status: 400 });
    const count = (await watchesOf(db, team.id)).length;
    if (count >= MAX_SERVERS_PER_TEAM) return renderManage(db, team, token, { message: "Limit: 10 servers per team.", status: 409 });
    let added;
    try {
      added = await db
        .prepare(
          "INSERT OR IGNORE INTO alert_watches (team_id, server_name, added_at)" +
            " SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM alert_teams WHERE id = ?1 AND " + EDITABLE_SQL + ")",
        )
        .bind(team.id, server.name, iso(nowMs))
        .run();
    } catch {
      return renderManage(db, team, token, { message: "Limit: 10 servers per team.", status: 409 });
    }
    const suspended = await suspendedSince(db, team, added);
    if (suspended) return refuseChange(db, suspended, token);
    return renderManage(db, team, token, { message: "Server added." });
  }
  if (action === "remove") {
    const removed = await db
      .prepare(
        "DELETE FROM alert_watches WHERE team_id = ?1 AND server_name = ?2" +
          " AND EXISTS (SELECT 1 FROM alert_teams WHERE id = ?1 AND " + EDITABLE_SQL + ")",
      )
      .bind(team.id, String(form.get("server") ?? ""))
      .run();
    const suspended = await suspendedSince(db, team, removed);
    if (suspended) return refuseChange(db, suspended, token);
    return renderManage(db, team, token, { message: "Server removed." });
  }
  if (action === "destination") {
    const dest = String(form.get("destination") ?? "").trim();
    const channel = isSlackWebhookUrl(dest) ? "slack" : isEmailAddress(dest) ? "email" : null;
    if (!channel) {
      return renderManage(db, team, token, {
        message: "Enter a valid email address or a Slack incoming webhook URL that starts with https://hooks.slack.com/services/.",
        status: 400,
      });
    }
    if (typeof env?.ALERTS_SECRET_KEY !== "string" || env.ALERTS_SECRET_KEY.length < 16) {
      return renderManage(db, team, token, { message: "Destinations cannot be saved yet.", status: 503 });
    }
    const enc = await encryptDestination(env.ALERTS_SECRET_KEY, team.id, dest);
    // Rotate unsubscribe links when replacing a destination, so links sent to
    // the old destination cannot stop alerts for the new one.
    const replacing = Boolean(team.destination_enc);
    const unsub = replacing ? randomToken() : null;
    const unsubHash = replacing ? await sha256Hex(unsub) : null;
    const unsubEnc = replacing ? await encryptDestination(env.ALERTS_SECRET_KEY, team.id + ":unsub", unsub) : null;
    await db
      .prepare(
        "UPDATE alert_teams SET channel = ?, destination_enc = ?, destination_verified_at = NULL, paused_at = NULL, pause_reason = NULL, email_confirm_token_hash = NULL, email_confirm_expires_at = NULL" +
          (replacing ? ", unsubscribe_token_hash = ?, unsubscribe_token_enc = ?, unsubscribe_token_hash_alt = NULL" : "") +
          " WHERE id = ? AND " + EDITABLE_SQL,
      )
      .bind(channel, enc, ...(replacing ? [unsubHash, unsubEnc] : []), team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (!isEditable(fresh)) return refuseChange(db, fresh, token);
    const msg =
      channel === "email"
        ? "Email destination saved. Send a confirmation email below and press Confirm from the link."
        : "Slack destination saved. Confirm it below.";
    return renderManage(db, fresh, token, { message: msg });
  }
  if (action === "confirm") {
    if (team.channel === "email") {
      return renderManage(db, team, token, {
        message: "Email destinations must be confirmed from the link sent to that address.",
        status: 400,
      });
    }
    if (team.channel !== "slack" || !team.destination_enc) {
      return renderManage(db, team, token, { message: "Save a destination first.", status: 400 });
    }
    const done = await db
      .prepare("UPDATE alert_teams SET destination_verified_at = ?, unsubscribed_at = NULL WHERE id = ? AND destination_verified_at IS NULL AND channel = 'slack' AND destination_enc = ? AND " + EDITABLE_SQL)
      .bind(iso(nowMs), team.id, team.destination_enc)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (Number(done?.meta?.changes ?? 0) !== 1) {
      return isEditable(fresh) ? renderManage(db, fresh, token, { status: 409 }) : refuseChange(db, fresh, token);
    }
    return renderManage(db, fresh, token, { message: "Destination confirmed." });
  }
  if (action === "send_confirm") {
    if (team.channel !== "email" || !team.destination_enc) {
      return renderManage(db, team, token, { message: "Save an email destination first.", status: 400 });
    }
    if (team.destination_verified_at) {
      return renderManage(db, team, token, { message: "This email destination is already confirmed." });
    }
    if (!alertsSendingEnabled(env)) {
      return renderManage(db, team, token, { message: "Confirmation emails are not sending yet.", status: 503 });
    }
    if (typeof env?.ALERTS_SECRET_KEY !== "string" || env.ALERTS_SECRET_KEY.length < 16) {
      return renderManage(db, team, token, { message: "Confirmation emails are not available yet.", status: 503 });
    }
    const dayKey = iso(nowMs).slice(0, 10);
    const confirmToken = randomToken();
    const confirmHash = await sha256Hex(confirmToken);
    const expiresAt = iso(nowMs + CONFIRM_TTL_MS);
    const upd = await db
      .prepare(
        "UPDATE alert_teams SET email_confirm_token_hash = ?, email_confirm_expires_at = ?," +
          " email_confirm_count = CASE WHEN email_confirm_day = ? THEN email_confirm_count + 1 ELSE 1 END," +
          " email_confirm_day = ?" +
          " WHERE id = ? AND channel = 'email' AND destination_enc = ? AND destination_verified_at IS NULL" +
          " AND (email_confirm_day IS NULL OR email_confirm_day <> ? OR email_confirm_count < ?)",
      )
      .bind(confirmHash, expiresAt, dayKey, dayKey, team.id, team.destination_enc, dayKey, MAX_CONFIRM_EMAILS_PER_DAY)
      .run();
    if (Number(upd?.meta?.changes ?? 0) !== 1) {
      return renderManage(db, team, token, {
        message: "Limit: at most 3 confirmation emails per team per day.",
        status: 429,
      });
    }
    let dest;
    try {
      dest = await decryptDestination(env.ALERTS_SECRET_KEY, team.id, team.destination_enc);
    } catch {
      return renderManage(db, team, token, { message: "Could not read saved destination. Save it again.", status: 500 });
    }
    const batchId = (await sha256Hex("confirm|" + team.id + "|" + nowMs + "|" + confirmHash)).slice(0, 32);
    const confirmUrl = ORIGIN + "/status/alerts/confirm?token=" + confirmToken;
    const sent = await sendConfirmationEmail(dest, confirmUrl, { env, batchId });
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (!sent?.ok) {
      return renderManage(db, fresh, token, {
        message: "Could not send confirmation email right now. Please try again later.",
        status: 502,
      });
    }
    return renderManage(db, fresh, token, {
      message: "Confirmation email sent. Open the link in that email and press Confirm.",
    });
  }
  if (action === "pause") {
    await db
      .prepare("UPDATE alert_teams SET paused_at = COALESCE(paused_at, ?), pause_reason = 'manual' WHERE id = ? AND " + EDITABLE_SQL)
      .bind(iso(nowMs), team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (!isEditable(fresh)) return refuseChange(db, fresh, token);
    return renderManage(db, fresh, token, { message: "Alerts paused for this destination." });
  }
  if (action === "resume") {
    await db
      .prepare("UPDATE alert_teams SET paused_at = NULL, pause_reason = NULL WHERE id = ? AND " + EDITABLE_SQL)
      .bind(team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (!isEditable(fresh)) return refuseChange(db, fresh, token);
    return renderManage(db, fresh, token, { message: "Alerts resumed for this destination." });
  }
  return renderManage(db, team, token);
}

// --- unsubscribe ------------------------------------------------------------

async function teamByUnsubToken(db, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  return db
    .prepare("SELECT id, unsubscribed_at FROM alert_teams WHERE unsubscribe_token_hash = ? OR unsubscribe_token_hash_alt = ?")
    .bind(hash, hash)
    .first();
}

async function teamByConfirmToken(db, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  return db
    .prepare(
      "SELECT id, status, channel, destination_verified_at, email_confirm_expires_at FROM alert_teams WHERE email_confirm_token_hash = ?",
    )
    .bind(await sha256Hex(token))
    .first();
}

function confirmPage(token, message, withButton, status = 200) {
  let html = "<h1>Confirm email destination</h1><p>" + esc(message) + "</p>";
  if (withButton) {
    html +=
      "<form method=\"post\" action=\"/status/alerts/confirm\"><input type=\"hidden\" name=\"token\" value=\"" + esc(token) + "\">" +
      "<button type=\"submit\">Confirm email destination</button></form>";
  }
  html += "<p class=\"note\">Limit: at most 1 message per 15 minutes and 20 messages per day. Only public servers with no sign in are watched.</p>";
  return page("Confirm email destination", html, status);
}

function unsubPage(token, message, withButton, status = 200) {
  let html = "<h1>Stop Team Drift Alerts</h1><p>" + esc(message) + "</p>";
  if (withButton) {
    html +=
      "<form method=\"post\" action=\"/status/alerts/unsubscribe\"><input type=\"hidden\" name=\"token\" value=\"" + esc(token) + "\">" +
      "<button type=\"submit\">Stop alerts</button></form>";
  }
  html += "<p class=\"note\">Stopping alerts does not cancel the subscription. To cancel or ask for a refund, email <a href=\"mailto:support@nodewright.com\">support@nodewright.com</a>. You can also cancel in the <a href=\"https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00\">Stripe customer portal</a>. See <a href=\"/terms#paid\">paid plan terms</a>.</p>";
  return page("Stop Team Drift Alerts", html, status);
}

// --- reconciliation ---------------------------------------------------------

// Reads a team's subscription and maps it to the status it should have now,
// before any billing hold. Throws on anything unexpected.
async function readTeamStatus(env, team, fetchImpl) {
  const sub = await stripeGet(env, "subscriptions/" + encodeURIComponent(team.stripe_subscription_id), fetchImpl);
  if (sub && (sub.id !== team.stripe_subscription_id || typeof sub.status !== "string" || !Array.isArray(sub.items?.data))) {
    throw stripeError("stripe_retry");
  }
  let status;
  if (!sub || sub.deleted === true || sub.status === "canceled" || sub.status === "incomplete_expired") {
    status = "canceled";
  } else if (entitled(sub, team.stripe_subscription_id)) {
    status = "active";
  } else if (["active", "trialing", "past_due", "unpaid", "paused", "incomplete"].includes(sub.status)) {
    status = "inactive";
  } else {
    throw stripeError("stripe_retry");
  }
  return { sub, status };
}

// Daily backstop for missed webhooks. Reads Stripe and never deletes a team.
async function reconcileTeam(db, env, team, nowMs, fetchImpl) {
  const { sub, status } = await readTeamStatus(env, team, fetchImpl);
  const next = withHolds(status, periodStart(sub), holdsOf(team.pause_reason));
  // A webhook that changed the row during the read wins.
  if (next.status !== team.status) await writeTeamState(db, team, next, nowMs);
  return status;
}

export async function reconcileAlertTeams(env, nowMs, fetchImpl = (...args) => fetch(...args)) {
  const db = env?.STATUS_DB;
  if (!db || !(await setupReady(db))) return { checked: 0, canceled: 0, skipped: 0 };
  if (typeof env.STRIPE_ALERTS_API_KEY !== "string" || !env.STRIPE_ALERTS_API_KEY) return { checked: 0, canceled: 0, skipped: 0 };
  // Up to RECONCILE_MAX_TEAMS teams are all checked every day. Above that, the
  // list is split into pages and each day takes the next one, so every team is
  // checked once per rotation instead of depending on a random sample.
  const from = " FROM alert_teams WHERE status IN ('active', 'inactive') AND stripe_subscription_id IS NOT NULL";
  const total = Number((await db.prepare("SELECT COUNT(*) AS n" + from).first())?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / RECONCILE_MAX_TEAMS));
  const offset = (Math.floor(nowMs / DAY_MS) % pages) * RECONCILE_MAX_TEAMS;
  const rows = (await db.prepare("SELECT id, stripe_subscription_id, status, stripe_event_created, pause_reason" + from + " ORDER BY id LIMIT ? OFFSET ?").bind(RECONCILE_MAX_TEAMS, offset).all()).results;
  if (pages > 1) console.warn("mcp-status: alerts reconcile takes several days per rotation", pages);
  let canceled = 0;
  let skipped = 0;
  for (let i = 0; i < rows.length; i += 10) {
    await Promise.all(rows.slice(i, i + 10).map(async (team) => {
      try {
        if ((await reconcileTeam(db, env, team, nowMs, fetchImpl)) === "canceled") canceled++;
      } catch {
        skipped++;
      }
    }));
  }
  if (skipped) console.error("mcp-status: alerts reconcile skipped teams", skipped);
  return { checked: rows.length, canceled, skipped };
}

// --- deletion ---------------------------------------------------------------

// Deletes teams canceled more than 30 days ago. Watches and outbox rows go
// with the team (ON DELETE CASCADE). Does nothing if the tables are missing.
export async function deleteCanceledAlertTeams(db, nowMs) {
  if (!db || !(await setupReady(db))) return { deleted: 0, skipped: true };
  const cutoff = iso(nowMs - DELETE_AFTER_CANCEL_MS);
  const eligible = "status = 'canceled' AND canceled_at IS NOT NULL AND canceled_at < ?";
  const ids = (await db.prepare("SELECT id FROM alert_teams WHERE " + eligible + " LIMIT 100").bind(cutoff).all()).results.map((r) => r.id);
  if (!ids.length) return { deleted: 0 };
  const list = JSON.stringify(ids);
  // Each delete rechecks eligibility, so a team reactivated after the SELECT is kept.
  const still = "team_id IN (SELECT id FROM alert_teams WHERE id IN (SELECT value FROM json_each(?)) AND " + eligible + ")";
  const results = await db.batch([
    db.prepare("DELETE FROM alert_outbox WHERE " + still).bind(list, cutoff),
    db.prepare("DELETE FROM alert_watches WHERE " + still).bind(list, cutoff),
    db.prepare("DELETE FROM alert_teams WHERE id IN (SELECT value FROM json_each(?)) AND " + eligible).bind(list, cutoff),
  ]);
  return { deleted: Number(results?.[2]?.meta?.changes ?? 0) };
}

// Stripe retries webhooks for up to 3 days. Keep processed event ids for 30 days.
async function pruneStripeEvents(db, nowMs) {
  if (!db || !(await setupReady(db))) return 0;
  const cutoff = iso(nowMs - 30 * 24 * 60 * 60_000);
  let deleted = 0;
  for (let i = 0; i < 20; i++) {
    const res = await db
      .prepare("DELETE FROM alert_stripe_events WHERE id IN (SELECT id FROM alert_stripe_events WHERE received_at < ? LIMIT 500)")
      .bind(cutoff)
      .run();
    const n = Number(res?.meta?.changes ?? 0);
    deleted += n;
    if (n < 500) break;
  }
  return deleted;
}

export async function deleteCanceledAlertTeamsSafely(db, nowMs) {
  try {
    await pruneStripeEvents(db, nowMs);
  } catch (err) {
    console.error("mcp-status: alerts event pruning failed:", err instanceof Error ? err.name : "error");
  }

  try {
    const result = await deleteCanceledAlertTeams(db, nowMs);
    if (result.deleted) console.log("mcp-status: alerts deleted canceled teams", result.deleted);
    return result;
  } catch (err) {
    console.error("mcp-status: alerts deletion failed:", err instanceof Error ? err.name : "error");
    return null;
  }
}

// --- router -----------------------------------------------------------------

export function isAlertsPath(pathname) {
  return pathname === "/status/alerts" || pathname.startsWith("/status/alerts/");
}

function landing(message = "", status = 200) {
  const html =
    "<h1>Team Drift Alerts</h1>" +
    (message ? "<p><strong>" + esc(message) + "</strong></p>" : "") +
    "<p>Paste your private management token to change watched servers or your alert destination.</p>" +
    "<form method=\"post\" action=\"/status/alerts/manage\"><label>Private token <input type=\"password\" name=\"token\" autocomplete=\"off\"></label>" +
    "<input type=\"hidden\" name=\"action\" value=\"view\"><button type=\"submit\">Open setup</button></form>" +
    "<p class=\"note\">Get alerts when a server you watch changes its tools, goes down, or comes back up. Limits: you can watch up to 10 servers on our status board, and we only read tools that need no sign-in. Choose one email address or one Slack webhook. We flag added, removed and changed tools. After we spot a change, your alert goes out in the next batch, usually about every 15 minutes. Some servers get checked only once a day, so we may notice late.</p>";
  return page("Team Drift Alerts", html, status);
}

function claimForm(sessionId, message = "", status = 200) {
  return page(
    "Continue Team Drift Alerts setup",
    "<h1>Continue Team Drift Alerts setup</h1>" +
      (message ? "<p><strong>" + esc(message) + "</strong></p>" : "") +
      "<p>Enter the email address you used at checkout, then press the button to open your private setup page. Limit: only completed paid Team Drift Alerts subscriptions can be claimed.</p>" +
      "<form method=\"post\" action=\"/status/alerts/claim\"><input type=\"hidden\" name=\"session_id\" value=\"" + esc(sessionId) + "\">" +
      "<label>Checkout email address <input type=\"email\" name=\"email\" autocomplete=\"email\" maxlength=\"320\" required></label>" +
      "<button type=\"submit\">Verify and continue</button></form>",
    status,
  );
}

export async function handleAlertsRequest(request, env, options = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const nowMs = (options.now ?? (() => Date.now()))();
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args));
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const db = env?.STATUS_DB;

  if (path === "/status/alerts/stripe") {
    if (method !== "POST") return text("method not allowed", 405);
    return handleStripeWebhook(request, env, { nowMs, fetchImpl });
  }

  if (method !== "GET" && method !== "HEAD" && method !== "POST") return text("method not allowed", 405);
  if (!db || !(await setupReady(db))) return landing("Setup is not available yet.", 503);

  if (path === "/status/alerts") {
    if (method === "POST") return text("method not allowed", 405);
    const sessionId = url.searchParams.get("session_id");
    if (!sessionId) return landing();
    if (!/^cs_[A-Za-z0-9_]{8,200}$/.test(sessionId)) {
      return landing("This setup link is not valid.", 400);
    }
    return claimForm(sessionId);
  }

  if (path === "/status/alerts/claim") {
    if (method !== "POST") return text("method not allowed", 405);
    if (!sameOrigin(request)) return landing("This request did not come from this site.", 403);
    const claimBody = await readBody(request);
    if (claimBody === null) return landing("This request is too large.", 413);
    const form = new URLSearchParams(claimBody);
    const sessionId = String(form.get("session_id") ?? "");
    const result = await claimFromSession(db, env, sessionId, form.get("email"), nowMs, fetchImpl, options.currentTime ?? options.now ?? Date.now);
    if (result.askEmail) return claimForm(sessionId, result.error, 403);
    if (result.error) {
      if (result.claimed && result.teamId) {
        const existing = await decodeClaimCookie(env?.ALERTS_SECRET_KEY, request, nowMs);
        if (existing && existing.teamId === result.teamId && existing.sessionId === sessionId) {
          return new Response(null, {
            status: 303,
            headers: {
              ...PRIVATE_HEADERS,
              location: "/status/alerts/claimed",
            },
          });
        }
      }
      return landing(result.error, result.unavailable ? 503 : result.claimed ? 409 : 400);
    }
    const cookie = await encodeClaimCookie(env.ALERTS_SECRET_KEY, {
      teamId: result.team.id,
      sessionId,
      manage: result.manage,
      unsub: result.unsub,
      exp: nowMs + CLAIM_COOKIE_MAX_AGE_S * 1000,
    });
    return new Response(null, {
      status: 303,
      headers: {
        ...PRIVATE_HEADERS,
        location: "/status/alerts/claimed",
        "set-cookie": cookie,
      },
    });
  }

  if (path === "/status/alerts/claimed") {
    if (method !== "GET" && method !== "HEAD") return text("method not allowed", 405);
    const receipt = await decodeClaimCookie(env?.ALERTS_SECRET_KEY, request, nowMs);
    if (!receipt) {
      return landing("This setup session has expired. Open the manage page with your private token.", 400);
    }
    const team = await teamByManageToken(db, receipt.manage);
    if (!team || team.id !== receipt.teamId || team.stripe_checkout_session_id !== receipt.sessionId) {
      return landing("This setup session has expired. Open the manage page with your private token.", 400);
    }
    const unsub = team.unsubscribe_token_enc
      ? await decryptDestination(env.ALERTS_SECRET_KEY, team.id + ":unsub", team.unsubscribe_token_enc).catch(() => receipt.unsub)
      : receipt.unsub;
    return renderManage(db, team, receipt.manage, { unsub, message: "Setup created." });
  }

  if (path === "/status/alerts/manage") {
    if (method !== "POST") return text("method not allowed", 405);
    if (!sameOrigin(request)) return landing("This request did not come from this site.", 403);
    const manageBody = await readBody(request);
    if (manageBody === null) return landing("This request is too large.", 413);
    const form = new URLSearchParams(manageBody);
    return handleManage(db, env, form, nowMs);
  }

  if (path === "/status/alerts/confirm") {
    if (method === "GET" || method === "HEAD") {
      const token = url.searchParams.get("token") ?? "";
      const team = await teamByConfirmToken(db, token);
      if (!team || team.channel !== "email" || team.status !== "active") {
        return confirmPage("", "This confirmation link is not valid.", false, 400);
      }
      if (team.destination_verified_at) {
        return confirmPage("", "This email destination is already confirmed.", false);
      }
      if (!team.email_confirm_expires_at || team.email_confirm_expires_at < iso(nowMs)) {
        return confirmPage("", "This confirmation link has expired. Send a new confirmation email from your setup page.", false, 400);
      }
      return confirmPage(token, "Press the button below to confirm this email address for Team Drift Alerts.", true);
    }
    if (method !== "POST") return text("method not allowed", 405);
    if (!sameOrigin(request)) return confirmPage("", "This request did not come from this site.", false, 403);
    const confirmBody = await readBody(request);
    if (confirmBody === null) return confirmPage("", "This request is too large.", false, 413);
    const form = new URLSearchParams(confirmBody);
    const token = String(form.get("token") ?? "");
    const team = await teamByConfirmToken(db, token);
    if (!team || team.channel !== "email" || team.status !== "active") {
      return confirmPage("", "This confirmation link is not valid.", false, 400);
    }
    if (team.destination_verified_at) {
      return confirmPage("", "This email destination is already confirmed.", false);
    }
    if (!team.email_confirm_expires_at || team.email_confirm_expires_at < iso(nowMs)) {
      return confirmPage("", "This confirmation link has expired. Send a new confirmation email from your setup page.", false, 400);
    }
    const tokenHash = await sha256Hex(token);
    const done = await db
      .prepare(
        "UPDATE alert_teams SET destination_verified_at = ?, email_confirm_token_hash = NULL, email_confirm_expires_at = NULL, unsubscribed_at = NULL" +
          " WHERE id = ? AND email_confirm_token_hash = ? AND channel = 'email' AND destination_verified_at IS NULL",
      )
      .bind(iso(nowMs), team.id, tokenHash)
      .run();
    if (Number(done?.meta?.changes ?? 0) !== 1) {
      return confirmPage("", "This confirmation link is not valid.", false, 400);
    }
    return confirmPage("", "Email destination confirmed.", false);
  }

  if (path === "/status/alerts/unsubscribe") {
    if (method === "GET" || method === "HEAD") {
      const token = url.searchParams.get("token") ?? "";
      const team = await teamByUnsubToken(db, token);
      if (!team) return unsubPage("", "This unsubscribe link is not valid.", false, 400);
      if (team.unsubscribed_at) return unsubPage("", "Alerts are already stopped for this team.", false);
      return unsubPage(token, "Press the button to stop alerts for this team.", true);
    }
    if (method !== "POST") return text("method not allowed", 405);
    // RFC 8058 one-click unsubscribe: mail clients send cross-origin POST with ?token= in the URL
    // and body List-Unsubscribe=One-Click. No sameOrigin check here; the token only stops alerts.
    const unsubBody = await readBody(request);
    if (unsubBody === null) return unsubPage("", "This request is too large.", false, 413);
    const form = new URLSearchParams(unsubBody);
    const token = String(url.searchParams.get("token") || form.get("token") || "");
    const team = await teamByUnsubToken(db, token);
    if (!team) return unsubPage("", "This unsubscribe link is not valid.", false, 400);
    await db.prepare("UPDATE alert_teams SET unsubscribed_at = ? WHERE id = ? AND unsubscribed_at IS NULL").bind(iso(nowMs), team.id).run();
    return unsubPage("", "Alerts are stopped for this team.", false);
  }

  return page("Not found", "<h1>Not found</h1>", 404);
}
