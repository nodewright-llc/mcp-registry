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

// Verifies a Stripe-Signature header against the raw body.
export async function verifyStripeSignature(rawBody, header, secret, nowMs, toleranceS = STRIPE_TOLERANCE_S) {
  if (typeof secret !== "string" || secret.length < 8 || typeof header !== "string") return false;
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
  if (!t || !/^\d+$/.test(t) || !v1.length) return false;
  if (!(Math.abs(nowMs / 1000 - Number(t)) <= toleranceS)) return false;
  const expected = await hmacHex(secret, t + "." + rawBody);
  return v1.some((sig) => timingSafeEqualHex(sig.toLowerCase(), expected));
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

function subscriptionMatches(sub) {
  const items = sub?.items?.data;
  if (!Array.isArray(items)) return false;
  return items.some((it) => {
    const price = it?.price;
    return price?.id === DRIFT_ALERTS_PRICE_ID;
  });
}

// Maps a Stripe subscription status to alert_teams.status.
export function teamStatusFor(subStatus) {
  if (subStatus === "active" || subStatus === "trialing") return "active";
  if (subStatus === "canceled" || subStatus === "incomplete_expired") return "canceled";
  return "inactive";
}

// Updates an existing team only. Webhooks never create teams.
// - A subscription that no longer has the Drift Alerts price loses access.
// - An event older than the newest applied event is ignored.
// - At the same event.created second, inactive does not replace active unless the price changed.
// - A canceled subscription stays canceled.
async function applySubscription(db, sub, eventCreated, nowMs, { deleted = false } = {}) {
  const subId = typeof sub?.id === "string" ? sub.id : null;
  if (!subId) return "ignored";
  const matches = subscriptionMatches(sub);
  const status = deleted || teamStatusFor(sub.status) === "canceled" ? "canceled" : !matches ? "inactive" : teamStatusFor(sub.status);
  const res = await db
    .prepare(
      "UPDATE alert_teams SET" +
        " status = ?3," +
        " stripe_customer_id = COALESCE(?2, stripe_customer_id)," +
        " stripe_event_created = ?5," +
        " canceled_at = CASE WHEN ?3 = 'canceled' THEN COALESCE(canceled_at, ?4) ELSE NULL END" +
        " WHERE stripe_subscription_id = ?1" +
        " AND (status <> 'canceled' OR ?3 = 'canceled')" +
        " AND (stripe_event_created IS NULL OR stripe_event_created < ?5" +
        " OR (stripe_event_created = ?5" +
        " AND NOT (status = 'active' AND ?3 = 'inactive' AND ?6 = 1)))",
    )
    .bind(subId, idOf(sub.customer), status, iso(nowMs), eventCreated, matches ? 1 : 0)
    .run();
  if (Number(res?.meta?.changes ?? 0) === 0) {
    const existing = await db.prepare("SELECT id FROM alert_teams WHERE stripe_subscription_id = ?").bind(subId).first();
    return existing ? "stale" : "ignored";
  }
  if (!matches) return "product_removed";
  return "updated";
}

export async function handleStripeWebhook(request, env, { nowMs }) {
  const secret = env?.STRIPE_WEBHOOK_SECRET;
  if (typeof secret !== "string" || !secret) return text("webhook not configured", 503);
  const db = env?.STATUS_DB;
  if (!db || !(await setupReady(db))) return text("not ready", 503);
  const raw = await readBody(request);
  if (raw === null) return text("too large", 413);
  const ok = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), secret, nowMs);
  if (!ok) return text("bad signature", 400);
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
        outcome = await applySubscription(db, obj, created, nowMs);
        break;
      case "customer.subscription.deleted":
        outcome = await applySubscription(db, obj, created, nowMs, { deleted: true });
        break;
      default:
        outcome = "ignored";
    }
    // Record the event only after it was handled, so Stripe retries failures.
    await db.prepare("INSERT OR IGNORE INTO alert_stripe_events (id, received_at) VALUES (?, ?)").bind(event.id, iso(nowMs)).run();
  } catch (err) {
    console.error("mcp-status: alerts webhook failed:", err instanceof Error ? err.name : "error");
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
async function stripeGet(env, path, fetchImpl) {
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
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error || typeof data.id !== "string") {
    throw stripeError("stripe_retry");
  }
  return data;
}

// A subscription gives access only when it is live, has the Drift Alerts price,
// and is active or trialing.
function entitled(sub, subId) {
  return Boolean(
    sub &&
      sub.id === subId &&
      sub.deleted !== true &&
      sub.livemode === true &&
      subscriptionMatches(sub) &&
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

async function claimFromSession(db, env, sessionId, nowMs, fetchImpl, clock = () => nowMs) {
  if (!/^cs_[A-Za-z0-9_]{8,200}$/.test(sessionId)) return { error: "This setup link is not valid." };
  if (typeof env?.STRIPE_ALERTS_API_KEY !== "string" || !env.STRIPE_ALERTS_API_KEY) {
    return { error: "Setup is not available yet. Please try again later.", unavailable: true };
  }
  if (typeof env?.ALERTS_SECRET_KEY !== "string" || env.ALERTS_SECRET_KEY.length < 16) {
    return { error: "Setup is not available yet. Please try again later.", unavailable: true };
  }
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
  html += "<p>Subscription: " + esc(billing) + ". Alerts are not sending yet.</p>";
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

async function handleManage(db, env, form, nowMs) {
  const token = form.get("token") ?? "";
  const team = await teamByManageToken(db, token);
  if (!team) return page("Team Drift Alerts", "<h1>Team Drift Alerts</h1><p>That private token is not valid.</p>", 403);
  const action = form.get("action") ?? "";
  if (team.status === "canceled" && action !== "" && action !== "view") {
    return renderManage(db, team, token, { message: "This subscription is canceled, so settings cannot be changed.", status: 409 });
  }
  if (action === "add") {
    const server = await findServer(db, form.get("server"));
    if (!server) return renderManage(db, team, token, { message: "That server is not a tracked public server.", status: 400 });
    const count = (await watchesOf(db, team.id)).length;
    if (count >= MAX_SERVERS_PER_TEAM) return renderManage(db, team, token, { message: "Limit: 10 servers per team.", status: 409 });
    try {
      await db.prepare("INSERT OR IGNORE INTO alert_watches (team_id, server_name, added_at) VALUES (?, ?, ?)").bind(team.id, server.name, iso(nowMs)).run();
    } catch {
      return renderManage(db, team, token, { message: "Limit: 10 servers per team.", status: 409 });
    }
    return renderManage(db, team, token, { message: "Server added." });
  }
  if (action === "remove") {
    await db.prepare("DELETE FROM alert_watches WHERE team_id = ? AND server_name = ?").bind(team.id, String(form.get("server") ?? "")).run();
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
          " WHERE id = ?",
      )
      .bind(channel, enc, ...(replacing ? [unsubHash, unsubEnc] : []), team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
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
      .prepare("UPDATE alert_teams SET destination_verified_at = ?, unsubscribed_at = NULL WHERE id = ? AND destination_verified_at IS NULL AND channel = 'slack' AND destination_enc = ?")
      .bind(iso(nowMs), team.id, team.destination_enc)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    if (Number(done?.meta?.changes ?? 0) !== 1) return renderManage(db, fresh, token, { status: 409 });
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
      .prepare("UPDATE alert_teams SET paused_at = COALESCE(paused_at, ?), pause_reason = 'manual' WHERE id = ?")
      .bind(iso(nowMs), team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
    return renderManage(db, fresh, token, { message: "Alerts paused for this destination." });
  }
  if (action === "resume") {
    await db
      .prepare("UPDATE alert_teams SET paused_at = NULL, pause_reason = NULL WHERE id = ?")
      .bind(team.id)
      .run();
    const fresh = await db.prepare("SELECT * FROM alert_teams WHERE id = ?").bind(team.id).first();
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

// Daily backstop for missed webhooks. Reads Stripe and never deletes a team.
// Random selection keeps every active and inactive team eligible when there are more than 100.
async function reconcileTeam(db, env, team, nowMs, fetchImpl) {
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
  await db
    .prepare(
      "UPDATE alert_teams SET status = ?, canceled_at = CASE WHEN ? = 'canceled' THEN COALESCE(canceled_at, ?) ELSE NULL END" +
        " WHERE id = ? AND status IN ('active', 'inactive')" +
        " AND status = ? AND stripe_event_created IS ?",
    )
    .bind(status, status, iso(nowMs), team.id, team.status, team.stripe_event_created)
    .run();
  return status;
}

export async function reconcileAlertTeams(env, nowMs, fetchImpl = (...args) => fetch(...args)) {
  const db = env?.STATUS_DB;
  if (!db || !(await setupReady(db))) return { checked: 0, canceled: 0, skipped: 0 };
  if (typeof env.STRIPE_ALERTS_API_KEY !== "string" || !env.STRIPE_ALERTS_API_KEY) return { checked: 0, canceled: 0, skipped: 0 };
  const rows = (await db.prepare("SELECT id, stripe_subscription_id, status, stripe_event_created FROM alert_teams WHERE status IN ('active', 'inactive') AND stripe_subscription_id IS NOT NULL ORDER BY RANDOM() LIMIT 100").all()).results;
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
    "<p class=\"note\">Limit: alerts are not sending yet.</p>";
  return page("Team Drift Alerts", html, status);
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
    return handleStripeWebhook(request, env, { nowMs });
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
    return page(
      "Continue Team Drift Alerts setup",
      "<h1>Continue Team Drift Alerts setup</h1>" +
        "<p>Press the button below to verify your checkout session and open your private setup page. Limit: only completed paid Team Drift Alerts subscriptions can be claimed.</p>" +
        "<form method=\"post\" action=\"/status/alerts/claim\"><input type=\"hidden\" name=\"session_id\" value=\"" + esc(sessionId) + "\">" +
        "<button type=\"submit\">Verify and continue</button></form>",
    );
  }

  if (path === "/status/alerts/claim") {
    if (method !== "POST") return text("method not allowed", 405);
    if (!sameOrigin(request)) return landing("This request did not come from this site.", 403);
    const claimBody = await readBody(request);
    if (claimBody === null) return landing("This request is too large.", 413);
    const form = new URLSearchParams(claimBody);
    const sessionId = String(form.get("session_id") ?? "");
    const result = await claimFromSession(db, env, sessionId, nowMs, fetchImpl, options.currentTime ?? options.now ?? Date.now);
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
