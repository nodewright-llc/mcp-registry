// Team Drift Alerts batching. Runs after a probe cron, at most once every
// 15 minutes, and only when the sending switch ALERTS_SENDING is exactly "on".
// Missing or any other value means off: no D1 reads or writes and no network.
//
// Flow when on:
// 1. Read new tool_changes and state_transitions after the saved cursors and
//    queue one outbox row per watching team and event (dedupe by event_key).
// 2. For each eligible team under its daily cap, combine pending rows into one
//    message and deliver it through the team's channel.
// Slack incoming webhooks are delivered here. Email is a later change: pass an
// email deliverer in options.deliverers.email.
//
// Destinations are customer secrets. They are stored AES-GCM encrypted and are
// never logged. Logs carry counts and status codes only.

import { ORIGIN } from "./config.mjs";
import { OPTOUT_HOST_SQL } from "./db.mjs";
import { ACTIVE_REMOTE_SQL } from "./endpoints.mjs";

export const ALERTS_SENDING_ON = "on";
export const BATCH_INTERVAL_MS = 15 * 60_000;
export const MAX_MESSAGES_PER_TEAM_PER_DAY = 20;
export const MAX_SERVERS_PER_TEAM = 10;
export const MAX_LINES_PER_MESSAGE = 20;
export const MAX_SENDS_PER_RUN = 25;
export const PENDING_EXPIRY_MS = 48 * 60 * 60_000;
export const SEND_TIMEOUT_MS = 5000;
// A claimed outbox row whose run died is released after this long.
export const LEASE_MS = 10 * 60_000;
// Slack rejects a section block whose text is over 3,000 characters.
export const SLACK_SECTION_MAX = 3000;
export const MAX_LINE_CHARS = 300;
export const MAX_ATTEMPTS = 4;
const RETRY_DELAYS_MS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const SCAN_LIMIT = 500;
const DAY_MS = 24 * 60 * 60_000;

export const CURSOR_TOOL_KEY = "alerts_cursor_tool_changes";
export const CURSOR_STATE_KEY = "alerts_cursor_state_transitions";
export const LAST_BATCH_KEY = "alerts_last_batch_at";

// Replaced with the team's real unsubscribe link when the unsubscribe route
// exists. Until then the message tells the team where to ask.
export const UNSUBSCRIBE_PLACEHOLDER = "{unsubscribe_link}";
export const ALERTS_FROM_EMAIL = "alerts@nodewright.com";
export const ALERTS_FROM_NAME = "NodeWright MCP Status";
export const ALERTS_REPLY_TO = "support@nodewright.com";
export const MAX_EMAILS_PER_DAY = 80;
const PORTAL_URL = "https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00";

export function alertsSendingEnabled(env) {
  return env?.ALERTS_SENDING === ALERTS_SENDING_ON;
}

const iso = (ms) => new Date(ms).toISOString();

// --- schema -----------------------------------------------------------------

export async function alertsReady(db) {
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('alert_teams', 'alert_watches', 'alert_outbox')")
      .first();
    if (Number(row?.n) !== 3) return false;
    await db.prepare("SELECT paused_at, unsubscribe_token_enc, email_confirm_token_hash FROM alert_teams LIMIT 1").first();
    await db.prepare("SELECT channel FROM alert_outbox LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

// --- destination encryption ---------------------------------------------------

const te = new TextEncoder();
const td = new TextDecoder();

function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function aesKey(secret) {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("alerts: destination key missing");
  const raw = await crypto.subtle.digest("SHA-256", te.encode(secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

// Returns "v1.<iv>.<ciphertext>", both base64. The team id is bound as
// additional data, so a ciphertext copied to another team does not decrypt.
export async function encryptDestination(secret, teamId, plaintext) {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(String(teamId)) }, key, te.encode(plaintext));
  return "v1." + b64(iv) + "." + b64(new Uint8Array(ct));
}

export async function decryptDestination(secret, teamId, stored) {
  const parts = String(stored ?? "").split(".");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("alerts: bad destination format");
  const key = await aesKey(secret);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(parts[1]), additionalData: te.encode(String(teamId)) },
    key,
    unb64(parts[2]),
  );
  return td.decode(pt);
}

// --- Slack ------------------------------------------------------------------

// Slack incoming webhooks only: https://hooks.slack.com/services/...
export function isSlackWebhookUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.hostname === "hooks.slack.com" &&
    (u.port === "" || u.port === "443") &&
    !u.username &&
    !u.password &&
    /^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/.test(u.pathname) &&
    !u.search &&
    !u.hash
  );
}

export function escapeSlack(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 3).join("") + "..." : text;
}

const moreLine = (n) => "• and " + n + " more on " + ORIGIN + "/status";

// Builds section texts, each at most SLACK_SECTION_MAX characters. Lines are
// clipped first. When the lines do not fit, the last section ends with
// "and N more".
export function slackSections(message) {
  const lines = message.lines.map((l) => "• " + escapeSlack(clip(l, MAX_LINE_CHARS)));
  const sections = [];
  let current = [];
  let used = 0;
  let shown = 0;
  for (const line of lines) {
    const add = (current.length ? 1 : 0) + line.length;
    if (used + add > SLACK_SECTION_MAX) {
      if (current.length) sections.push(current);
      current = [];
      used = 0;
    }
    current.push(line);
    used += (current.length > 1 ? 1 : 0) + line.length;
    shown++;
  }
  let more = message.more + (lines.length - shown);
  if (current.length) sections.push(current);
  if (!sections.length) sections.push([]);
  if (more > 0) {
    // Make room for the "and N more" line in the last section.
    const last = sections[sections.length - 1];
    const reserve = moreLine(more + last.length).length + 1;
    while (last.length && last.join("\n").length + reserve > SLACK_SECTION_MAX) {
      last.pop();
      more++;
    }
    last.push(moreLine(more));
  }
  return sections.map((sec) => sec.join("\n") || "No changes.");
}

export function slackPayload(message, unsubscribeUrl = UNSUBSCRIBE_PLACEHOLDER) {
  const sectionTexts = slackSections(message);
  const body = sectionTexts.join("\n");
  const stop = "Stop these alerts: " + (unsubscribeUrl || UNSUBSCRIBE_PLACEHOLDER) + ". Stopping alerts does not cancel the subscription.";
  return {
    text: escapeSlack(message.title) + "\n" + body,
    blocks: [
      { type: "header", text: { type: "plain_text", text: message.title, emoji: false } },
      ...sectionTexts.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
      { type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(stop) }] },
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

async function deliverSlack(destination, message, { fetchImpl, unsubscribeUrl }) {
  if (!isSlackWebhookUrl(destination)) return { ok: false, permanent: true, error: "bad_destination" };
  let res;
  try {
    res = await fetchImpl(destination, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(slackPayload(message, unsubscribeUrl)),
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, permanent: false, error: "network" };
  }
  if (res.status >= 200 && res.status < 300) {
    // Slack incoming webhooks answer a successful post with HTTP 200 and the
    // body "ok". Any other 2xx body is a soft error and is retried.
    let body = "";
    try {
      body = await res.text();
    } catch {
      body = "";
    }
    if (body.trim() === "ok") return { ok: true };
    return { ok: false, permanent: false, error: "soft_error" };
  }
  // Slack names the failure in the plain text body. Only a removed, revoked,
  // disabled or archived webhook pauses the destination. Any other 4xx, such
  // as invalid_payload, drops this batch without pausing the team.
  let body = "";
  try {
    if (typeof res.text === "function") {
      body = (await res.text()).trim();
    } else {
      await res.body?.cancel?.();
    }
  } catch {
    body = "";
  }
  const retryable = res.status === 408 || res.status === 429 || res.status >= 500 || (res.status >= 300 && res.status < 400);
  let retryAfterMs = null;
  const ra = Number(res.headers?.get?.("retry-after"));
  if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra, 6 * 3600) * 1000;
  const permanent = !retryable;
  const deadHook = permanent && DEAD_SLACK_HOOK_ERRORS.has(body);
  return { ok: false, permanent, pause: deadHook, error: "http_" + res.status, retryAfterMs };
}

const DEAD_SLACK_HOOK_ERRORS = new Set([
  "no_service",
  "no_service_id",
  "no_active_hooks",
  "invalid_token",
  "no_team",
  "team_disabled",
  "channel_is_archived",
  "action_prohibited",
]);

// --- Email (Cloudflare Email Service binding) -------------------------------

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isEmailAddress(value) {
  if (typeof value !== "string") return false;
  if (value.length < 3 || value.length > 254) return false;
  if (/[\r\n\s<>,;:"()\[\]\\]/.test(value)) return false;
  return EMAIL_RE.test(value);
}

function escHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function emailPayload(message, unsubscribeUrl, batchId) {
  const total = message.lines.length + message.more;
  const subject =
    total === 1
      ? "NodeWright MCP drift alert: 1 change"
      : "NodeWright MCP drift alerts: " + total + " changes";
  const stopUrl = unsubscribeUrl || ORIGIN + "/status/alerts/unsubscribe";
  const clipped = message.lines.map((l) => clip(l, MAX_LINE_CHARS));
  const textLines = [
    subject,
    "",
    "Limit: at most 1 message per 15 minutes and 20 messages per day. Only public servers with no sign in are watched.",
    "",
    ...clipped.map((l) => "* " + l),
  ];
  if (message.more > 0) textLines.push("* and " + message.more + " more on " + ORIGIN + "/status");
  textLines.push(
    "",
    "View live status: " + ORIGIN + "/status",
    "Stop these alerts: " + stopUrl,
    "Stopping alerts does not cancel your subscription. Manage billing at " + PORTAL_URL + " or email " + ALERTS_REPLY_TO + ".",
  );
  const htmlItems = clipped.map((l) => "<li>" + escHtml(l) + "</li>");
  if (message.more > 0) {
    htmlItems.push("<li>and " + message.more + " more on <a href=\"" + ORIGIN + "/status\">" + ORIGIN + "/status</a></li>");
  }
  const html =
    "<!doctype html><html lang=\"en\"><body style=\"font-family:system-ui,sans-serif;line-height:1.5;color:#111;max-width:40rem\">" +
    "<h1 style=\"font-size:1.2rem\">" + escHtml(subject) + "</h1>" +
    "<p style=\"color:#444;font-size:.9rem\">Limit: at most 1 message per 15 minutes and 20 messages per day. Only public servers with no sign in are watched.</p>" +
    "<ul>" + htmlItems.join("") + "</ul>" +
    "<p><a href=\"" + ORIGIN + "/status\">View live status</a></p>" +
    "<p style=\"color:#444;font-size:.9rem\"><a href=\"" + escHtml(stopUrl) + "\">Stop these alerts</a>. Stopping alerts does not cancel your subscription. Manage billing in the <a href=\"" + PORTAL_URL + "\">Stripe customer portal</a> or email <a href=\"mailto:" + ALERTS_REPLY_TO + "\">" + ALERTS_REPLY_TO + "</a>.</p>" +
    "</body></html>";

  const headers = {
    "List-Unsubscribe": "<" + stopUrl + ">",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
  if (batchId) headers["X-NodeWright-Delivery-Id"] = String(batchId);

  return {
    from: { email: ALERTS_FROM_EMAIL, name: ALERTS_FROM_NAME },
    replyTo: ALERTS_REPLY_TO,
    subject,
    text: textLines.join("\n"),
    html,
    headers,
  };
}

const RETRYABLE_EMAIL_CODES = new Set([
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_SERVICE_UNAVAILABLE",
  "E_TIMEOUT",
]);

const RECIPIENT_PERMANENT_CODES = new Set([
  "E_RECIPIENT_SUPPRESSED",
  "E_INVALID_RECIPIENT",
  "bad_destination",
  "permanent_bounce",
]);

function classifyEmailError(err) {
  const rawCode = String(err?.code ?? err?.name ?? "email_error").slice(0, 40);
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  const msg = String(err?.message ?? "");
  let retryAfterMs = null;
  const raSec = Number(err?.retryAfter ?? err?.retry_after ?? NaN);
  const raMs = Number(err?.retryAfterMs ?? NaN);
  if (Number.isFinite(raMs) && raMs > 0) retryAfterMs = Math.min(raMs, 6 * 3600_000);
  else if (Number.isFinite(raSec) && raSec > 0) retryAfterMs = Math.min(raSec, 6 * 3600) * 1000;

  if (
    RECIPIENT_PERMANENT_CODES.has(rawCode) ||
    /E_RECIPIENT_SUPPRESSED|E_INVALID_RECIPIENT|permanent_bounce|bad_destination|invalid_recipient|mailbox_unavailable|user_unknown/i.test(msg)
  ) {
    return { ok: false, permanent: true, halt: false, error: rawCode, retryAfterMs: null };
  }
  if (
    RETRYABLE_EMAIL_CODES.has(rawCode) ||
    /E_RATE_LIMIT_EXCEEDED|E_DAILY_LIMIT_EXCEEDED|E_INTERNAL_SERVER_ERROR/i.test(msg) ||
    status === 408 ||
    status === 429 ||
    status >= 500
  ) {
    return { ok: false, permanent: false, halt: false, error: rawCode, retryAfterMs };
  }
  if (
    /^E_(SENDER_|DOMAIN_|HEADER_|VALIDATION_|AUTH_|FORBIDDEN)/.test(rawCode) ||
    status === 401 ||
    status === 403 ||
    (status >= 400 && status < 500)
  ) {
    return { ok: false, permanent: false, halt: true, error: rawCode, retryAfterMs };
  }
  return { ok: false, permanent: false, halt: false, error: rawCode, retryAfterMs };
}

async function sendViaBinding(binding, payload) {
  let timer;
  const sendPromise = Promise.resolve().then(() => binding.send(payload));
  sendPromise.catch(() => {});
  try {
    const res = await Promise.race([
      sendPromise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error("email timeout");
          err.code = "E_TIMEOUT";
          reject(err);
        }, SEND_TIMEOUT_MS);
      }),
    ]);
    if (Array.isArray(res?.permanent_bounces) && res.permanent_bounces.length > 0) {
      return { ok: false, permanent: true, halt: false, error: "permanent_bounce" };
    }
    if (res && typeof res === "object" && Array.isArray(res.delivered) && Array.isArray(res.queued)) {
      if (res.delivered.length > 0 || res.queued.length > 0) return { ok: true };
      return { ok: false, permanent: false, halt: false, error: "not_accepted" };
    }
    return { ok: true };
  } catch (err) {
    return classifyEmailError(err);
  } finally {
    clearTimeout(timer);
  }
}

export function emailConfirmPayload(confirmUrl, batchId) {
  const subject = "Confirm your NodeWright MCP drift alerts email";
  const text = [
    subject,
    "",
    "Someone entered this email address for NodeWright Team Drift Alerts.",
    "Limit: at most 1 message per 15 minutes and 20 messages per day. Only public servers with no sign in are watched.",
    "",
    "Open this link and press Confirm to start email alerts:",
    confirmUrl,
    "",
    "This link expires in 24 hours. If you did not request alerts, ignore this email and nothing will be sent.",
    "Questions: email " + ALERTS_REPLY_TO + ".",
  ].join("\n");
  const html =
    "<!doctype html><html lang=\"en\"><body style=\"font-family:system-ui,sans-serif;line-height:1.5;color:#111;max-width:40rem\">" +
    "<h1 style=\"font-size:1.2rem\">" + escHtml(subject) + "</h1>" +
    "<p>Someone entered this email address for NodeWright Team Drift Alerts.</p>" +
    "<p style=\"color:#444;font-size:.9rem\">Limit: at most 1 message per 15 minutes and 20 messages per day. Only public servers with no sign in are watched.</p>" +
    "<p><a href=\"" + escHtml(confirmUrl) + "\">Open the confirmation page and press Confirm</a></p>" +
    "<p style=\"color:#444;font-size:.9rem\">This link expires in 24 hours. If you did not request alerts, ignore this email and nothing will be sent. Questions: email <a href=\"mailto:" + ALERTS_REPLY_TO + "\">" + ALERTS_REPLY_TO + "</a>.</p>" +
    "</body></html>";
  const headers = {};
  if (batchId) headers["X-NodeWright-Delivery-Id"] = String(batchId);
  return {
    from: { email: ALERTS_FROM_EMAIL, name: ALERTS_FROM_NAME },
    replyTo: ALERTS_REPLY_TO,
    subject,
    text,
    html,
    headers,
  };
}

export async function sendConfirmationEmail(destination, confirmUrl, { env, batchId }) {
  if (!alertsSendingEnabled(env)) return { ok: false, permanent: false, halt: false, error: "sending_disabled" };
  if (!isEmailAddress(destination)) return { ok: false, permanent: true, halt: false, error: "bad_destination" };
  const binding = env?.ALERTS_EMAIL;
  if (!binding || typeof binding.send !== "function") {
    return { ok: false, permanent: false, halt: false, error: "email_binding_missing" };
  }
  const payload = { to: destination, ...emailConfirmPayload(confirmUrl, batchId) };
  const res = await sendViaBinding(binding, payload);
  console.log(
    "mcp-status: alert_confirm_delivery",
    JSON.stringify({ delivery_id: batchId, status: res.ok ? "sent" : "error", code: res.ok ? 200 : res.error }),
  );
  return res;
}

async function deliverEmail(destination, message, { env, batchId, unsubscribeUrl }) {
  if (!isEmailAddress(destination)) return { ok: false, permanent: true, halt: false, error: "bad_destination" };
  const binding = env?.ALERTS_EMAIL;
  if (!binding || typeof binding.send !== "function") {
    return { ok: false, permanent: false, halt: false, error: "email_binding_missing" };
  }
  const payload = { to: destination, ...emailPayload(message, unsubscribeUrl, batchId) };
  return sendViaBinding(binding, payload);
}

// --- events -----------------------------------------------------------------

function changedFields(fieldsJson) {
  try {
    const parsed = JSON.parse(fieldsJson ?? "null");
    if (!parsed || typeof parsed !== "object") return [];
    return ["name", "description", "inputSchema", "outputSchema", "annotations"].filter((k) => k in parsed);
  } catch {
    return [];
  }
}

export function toolEvent(row) {
  const kind = row.change_type === "added" ? "tool_added" : row.change_type === "removed" ? "tool_removed" : "tool_changed";
  const verb = row.change_type === "added" ? "added" : row.change_type === "removed" ? "removed" : "changed";
  const fields = row.change_type === "changed" ? changedFields(row.fields_json) : [];
  return {
    key: ["tool", row.remote_id, row.seen_at, row.change_type, row.tool_name, row.list_hash ?? ""].join("|"),
    kind,
    server_name: row.server_name,
    remote_id: row.remote_id,
    event_at: row.seen_at,
    summary: "Tool " + verb + ": " + row.tool_name + (fields.length ? " (" + fields.join(", ") + ")" : "") + " on " + row.server_name,
  };
}

export function stateEvent(row) {
  const down = row.to_state === "down";
  return {
    key: ["state", row.remote_id, row.changed_at, row.from_state ?? "", row.to_state].join("|"),
    kind: down ? "down" : "recovered",
    server_name: row.server_name,
    remote_id: row.remote_id,
    event_at: row.changed_at,
    summary: down
      ? "Down: " + row.server_name + (row.failure_reason ? " (" + row.failure_reason + ")" : "")
      : "Back up: " + row.server_name,
    from_state: row.from_state,
  };
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", te.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function getMeta(db, key) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row?.value ?? null;
}

function setMetaStmt(db, key, value) {
  return db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, String(value));
}

// Remotes that never send alerts: the owner opted out, or the publisher no
// longer lists the endpoint.
const SILENT_REMOTE_SQL = `(${OPTOUT_HOST_SQL("hr.host")} OR NOT (${ACTIVE_REMOTE_SQL("hr")}))`;

const INSERT_OUTBOX_SQL = `INSERT OR IGNORE INTO alert_outbox
  (team_id, event_key, server_name, remote_id, kind, event_at, summary, queued_at)
SELECT w.team_id, ?, ?, ?, ?, ?, ?, ?
FROM alert_watches w
JOIN alert_teams t ON t.id = w.team_id
JOIN servers s ON s.name = w.server_name
WHERE w.server_name = ?
  AND w.added_at <= ?
  AND t.status = 'active'
  AND t.unsubscribed_at IS NULL
  AND s.opted_out = 0
  AND NOT EXISTS (
    SELECT 1 FROM remotes hr WHERE hr.id = ?10 AND ${SILENT_REMOTE_SQL}
  )`;

const TOOL_COLUMNS = "id, remote_id, server_name, seen_at, change_type, tool_name, list_hash, fields_json";

// Reads tool_changes after a cursor { t: seen_at, id }. The order is
// (seen_at, id), not id alone: tool_changes ids are reused after an opt-out
// purge deletes the highest ids, but a new row always has a later seen_at.
// Rows that share the last seen_at are read in bounded pages. The cursor is
// (seen_at, id), so a later page continues inside the same timestamp.
async function readToolChanges(db, cursor) {
  const rows = (
    await db
      .prepare(
        "SELECT " + TOOL_COLUMNS + " FROM tool_changes" +
          " WHERE seen_at > ?1 OR (seen_at = ?1 AND id > ?2)" +
          " ORDER BY seen_at, id LIMIT ?3",
      )
      .bind(cursor.t, cursor.id, SCAN_LIMIT)
      .all()
  ).results;
  if (rows.length < SCAN_LIMIT) return rows;
  const last = rows[rows.length - 1];
  const rest = (
    await db
      .prepare("SELECT " + TOOL_COLUMNS + " FROM tool_changes WHERE seen_at = ? AND id > ? ORDER BY id LIMIT ?")
      .bind(last.seen_at, last.id, SCAN_LIMIT)
      .all()
  ).results;
  return rows.concat(rest);
}

function parseToolCursor(value) {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed.t === "string" && Number.isInteger(parsed.id)) return parsed;
  } catch {
    // Old or unreadable cursor: start again from the newest events.
  }
  return null;
}

// Queue events for watching teams and move both cursors in one batch.
async function enqueueNewEvents(db, nowMs) {
  const nowIso = iso(nowMs);
  const toolCursor = parseToolCursor(await getMeta(db, CURSOR_TOOL_KEY));
  const stateCursorRaw = await getMeta(db, CURSOR_STATE_KEY);
  if (toolCursor === null || stateCursorRaw === null) {
    // First run after enabling: start from the newest events, no backlog.
    const t = await db.prepare("SELECT id, seen_at FROM tool_changes ORDER BY seen_at DESC, id DESC LIMIT 1").first();
    const s = await db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM state_transitions").first();
    const stmts = [];
    if (toolCursor === null) stmts.push(setMetaStmt(db, CURSOR_TOOL_KEY, JSON.stringify({ t: t?.seen_at ?? "", id: Number(t?.id ?? 0) })));
    // state_transitions is AUTOINCREMENT, so its ids are never reused.
    if (stateCursorRaw === null) stmts.push(setMetaStmt(db, CURSOR_STATE_KEY, Number(s?.m ?? 0)));
    await db.batch(stmts);
    return { queued: 0, initialized: true };
  }

  const tools = await readToolChanges(db, toolCursor);
  // One unfiltered read, filtered here, so the cursor always moves past
  // exactly the rows that were scanned.
  const stateScan = (
    await db
      .prepare(
        "SELECT id, remote_id, server_name, from_state, to_state, changed_at, failure_reason" +
          " FROM state_transitions WHERE id > ? ORDER BY id LIMIT ?",
      )
      .bind(Number(stateCursorRaw), SCAN_LIMIT)
      .all()
  ).results;
  const states = stateScan.filter(
    (row) => row.to_state === "down" || (row.to_state === "up" && ["down", "degraded"].includes(row.from_state)),
  );

  const stmts = [];
  let events = 0;
  for (const row of tools) {
    const e = toolEvent(row);
    stmts.push(db.prepare(INSERT_OUTBOX_SQL).bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at, e.remote_id));
    events++;
  }
  for (const row of states) {
    const e = stateEvent(row);
    if (e.kind === "recovered") {
      // Recovery only when the team's latest down or recovered row for this
      // remote is a down alert that is queued, claimed, or sent. An earlier
      // recovery closes that outage, so a later degraded -> up sends nothing.
      stmts.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO alert_outbox" +
              " (team_id, event_key, server_name, remote_id, kind, event_at, summary, queued_at)" +
              " SELECT w.team_id, ?, ?, ?, ?, ?, ?, ?" +
              " FROM alert_watches w" +
              " JOIN alert_teams t ON t.id = w.team_id" +
              " JOIN servers s ON s.name = w.server_name" +
              " WHERE w.server_name = ? AND w.added_at <= ? AND t.status = 'active'" +
              " AND t.unsubscribed_at IS NULL AND s.opted_out = 0" +
              " AND NOT EXISTS (SELECT 1 FROM remotes hr WHERE hr.id = ?10 AND " + SILENT_REMOTE_SQL + ")" +
              " AND (" +
              " SELECT d.kind FROM alert_outbox d" +
              " WHERE d.team_id = w.team_id AND d.remote_id = ?" +
              " AND d.kind IN ('down', 'recovered') AND d.status IN ('pending', 'sending', 'sent')" +
              " ORDER BY d.event_at DESC, d.id DESC LIMIT 1" +
              " ) = 'down'",
          )
          .bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at, e.remote_id, e.remote_id),
      );
    } else {
      stmts.push(db.prepare(INSERT_OUTBOX_SQL).bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at, e.remote_id));
    }
    events++;
  }
  if (tools.length) {
    const last = tools[tools.length - 1];
    stmts.push(setMetaStmt(db, CURSOR_TOOL_KEY, JSON.stringify({ t: last.seen_at, id: Number(last.id) })));
  }
  if (stateScan.length) stmts.push(setMetaStmt(db, CURSOR_STATE_KEY, stateScan[stateScan.length - 1].id));
  if (stmts.length) await db.batch(stmts);
  return { queued: events, initialized: false };
}

// --- delivery ---------------------------------------------------------------

export function buildMessage(rows) {
  const shown = rows.slice(0, MAX_LINES_PER_MESSAGE);
  return {
    title: rows.length === 1 ? "MCP drift alert: 1 change" : "MCP drift alerts: " + rows.length + " changes",
    lines: shown.map((r) => r.summary + " (" + r.event_at + ")"),
    more: Math.max(0, rows.length - shown.length),
  };
}

// Messages already sent today, plus messages claimed by a run that is still
// delivering, so overlapping runs cannot pass the daily cap together.
async function sentToday(db, teamId, nowMs) {
  const dayStart = iso(Math.floor(nowMs / DAY_MS) * DAY_MS);
  const row = await db
    .prepare(
      "SELECT COUNT(DISTINCT COALESCE(batch_id, 'claim:' || claim_id)) AS n FROM alert_outbox WHERE team_id = ?" +
        " AND ((status = 'sent' AND sent_at >= ?) OR status = 'sending')",
    )
    .bind(teamId, dayStart)
    .first();
  return Number(row?.n ?? 0);
}

async function emailsSentToday(db, nowMs) {
  const dayStart = iso(Math.floor(nowMs / DAY_MS) * DAY_MS);
  const row = await db
    .prepare(
      "SELECT COUNT(DISTINCT COALESCE(batch_id, 'claim:' || claim_id)) AS n" +
        " FROM alert_outbox" +
        " WHERE channel = 'email' AND ((status = 'sent' AND sent_at >= ?) OR status = 'sending')",
    )
    .bind(dayStart)
    .first();
  return Number(row?.n ?? 0);
}

function randomBase64UrlToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const idsJson = (rows) => JSON.stringify(rows.map((r) => r.id));

// A pending "Back up" row is dropped when the down alert it answers was
// dropped (for example after 4 failed attempts), so it never goes out alone.
async function dropOrphanRecoveries(db) {
  await db
    .prepare(
      "UPDATE alert_outbox SET status = 'dropped', last_error = 'down_dropped'" +
        " WHERE status = 'pending' AND kind = 'recovered'" +
        " AND COALESCE((" +
        " SELECT d.kind FROM alert_outbox d" +
        " WHERE d.team_id = alert_outbox.team_id AND d.remote_id = alert_outbox.remote_id" +
        " AND d.kind IN ('down', 'recovered') AND d.status IN ('pending', 'sending', 'sent')" +
        " AND (d.event_at < alert_outbox.event_at OR (d.event_at = alert_outbox.event_at AND d.id < alert_outbox.id))" +
        " ORDER BY d.event_at DESC, d.id DESC LIMIT 1" +
        " ), '') <> 'down'",
    )
    .run();
}

async function deliverPending(db, env, nowMs, { fetchImpl, deliverers }) {
  const nowIso = iso(nowMs);
  // Release claims left by a run that stopped before finishing.
  // A released claim counts as a failed attempt, so a crash loop stops after
  // MAX_ATTEMPTS instead of retrying until the 48 hour expiry.
  await db
    .prepare(
      "UPDATE alert_outbox SET attempts = attempts + 1," +
        " status = CASE WHEN attempts + 1 >= ? THEN 'dropped' ELSE 'pending' END," +
        " last_error = 'lease_expired', claim_id = NULL, claimed_at = NULL" +
        " WHERE status = 'sending' AND claimed_at < ?",
    )
    .bind(MAX_ATTEMPTS, iso(nowMs - LEASE_MS))
    .run();
  await dropOrphanRecoveries(db);
  // Drop rows that can no longer be delivered.
  await db
    .prepare(
      "UPDATE alert_outbox SET status = 'dropped'" +
        " WHERE status = 'pending' AND (" +
        " queued_at < ?" +
        " OR team_id IN (SELECT id FROM alert_teams WHERE status <> 'active' OR unsubscribed_at IS NOT NULL)" +
        " OR NOT EXISTS (SELECT 1 FROM alert_watches w WHERE w.team_id = alert_outbox.team_id AND w.server_name = alert_outbox.server_name)" +
        " OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)" +
        " OR remote_id IN (SELECT hr.id FROM remotes hr WHERE " + SILENT_REMOTE_SQL + ")" +
        " )",
    )
    .bind(iso(nowMs - PENDING_EXPIRY_MS))
    .run();
  await dropOrphanRecoveries(db);

  const teams = (
    await db
      .prepare(
        "SELECT t.id, t.channel, t.destination_enc, t.destination_verified_at, t.unsubscribe_token_enc" +
          " FROM alert_teams t JOIN alert_outbox o ON o.team_id = t.id" +
          " WHERE o.status = 'pending' AND t.status = 'active' AND t.claimed_at IS NOT NULL AND t.unsubscribed_at IS NULL" +
          " AND t.destination_verified_at IS NOT NULL AND t.paused_at IS NULL" +
          " AND NOT EXISTS (SELECT 1 FROM alert_outbox b WHERE b.team_id = t.id AND b.status = 'pending' AND b.next_attempt_at > ?)" +
          " GROUP BY t.id" +
          // Oldest waiting alert first, so a shared cap reached today does not
          // hit the same teams again tomorrow. Alerts from one batch have equal
          // queued_at; then the team that was sent to least recently goes first.
          " ORDER BY MIN(o.queued_at)," +
          " COALESCE((SELECT MAX(x.sent_at) FROM alert_outbox x WHERE x.team_id = t.id), ''), t.id",
      )
      .bind(nowIso)
      .all()
  ).results;

  let emailCountToday = await emailsSentToday(db, nowMs);
  const stats = { sent: 0, failed: 0, capped: 0, skipped: 0, decrypt_errors: 0, sends: 0 };
  let emailCapped = 0;
  for (const team of teams) {
    if (stats.sends >= MAX_SENDS_PER_RUN) break;
    if ((await sentToday(db, team.id, nowMs)) >= MAX_MESSAGES_PER_TEAM_PER_DAY) {
      stats.capped++;
      continue;
    }
    if (team.channel === "email" && emailCountToday >= MAX_EMAILS_PER_DAY) {
      stats.capped++;
      emailCapped++;
      continue;
    }
    const deliver =
      deliverers?.[team.channel] ??
      (team.channel === "slack" ? deliverSlack : team.channel === "email" ? deliverEmail : null);
    if (typeof deliver !== "function") {
      stats.skipped++;
      continue;
    }
    let destination;
    let unsubscribeUrl = null;
    try {
      destination = await decryptDestination(env?.ALERTS_SECRET_KEY, team.id, team.destination_enc);
      let unsubEnc = team.unsubscribe_token_enc;
      if (team.channel === "email" && !unsubEnc) {
        const freshToken = randomBase64UrlToken();
        const freshHash = await sha256Hex(freshToken);
        const freshEnc = await encryptDestination(env?.ALERTS_SECRET_KEY, team.id + ":unsub", freshToken);
        // Keep an existing hash valid: the link shown once at claim stays
        // usable, and the new token's hash goes in unsubscribe_token_hash_alt.
        const up = await db
          .prepare(
            "UPDATE alert_teams SET unsubscribe_token_enc = ?," +
              " unsubscribe_token_hash_alt = CASE WHEN unsubscribe_token_hash IS NULL THEN unsubscribe_token_hash_alt ELSE ? END," +
              " unsubscribe_token_hash = COALESCE(unsubscribe_token_hash, ?)" +
              " WHERE id = ? AND unsubscribe_token_enc IS NULL",
          )
          .bind(freshEnc, freshHash, freshHash, team.id)
          .run();
        if (Number(up?.meta?.changes ?? 0) === 1) {
          unsubEnc = freshEnc;
        } else {
          const cur = await db.prepare("SELECT unsubscribe_token_enc FROM alert_teams WHERE id = ?").bind(team.id).first();
          unsubEnc = cur?.unsubscribe_token_enc ?? null;
        }
      }
      if (unsubEnc) {
        const unsubToken = await decryptDestination(env?.ALERTS_SECRET_KEY, team.id + ":unsub", unsubEnc);
        if (unsubToken) unsubscribeUrl = ORIGIN + "/status/alerts/unsubscribe?token=" + unsubToken;
      }
    } catch {
      stats.decrypt_errors++;
      continue;
    }
    if (team.channel === "email" && !unsubscribeUrl) {
      stats.skipped++;
      continue;
    }

    // Claim this team's due rows atomically. Only rows this claim updated are
    // delivered, so a concurrent run cannot deliver the same rows.
    const claimId = crypto.randomUUID();
    await db
      .prepare(
        "UPDATE alert_outbox SET status = 'sending', channel = ?, claim_id = ?, claimed_at = ?" +
          " WHERE team_id = ? AND status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)" +
          " AND EXISTS (SELECT 1 FROM alert_teams t WHERE t.id = alert_outbox.team_id AND t.status = 'active'" +
          " AND t.claimed_at IS NOT NULL AND t.unsubscribed_at IS NULL AND t.destination_verified_at IS NOT NULL AND t.paused_at IS NULL" +
          " AND t.channel = ? AND t.destination_enc = ?)" +
          " AND server_name NOT IN (SELECT name FROM servers WHERE opted_out = 1)" +
          " AND (remote_id IS NULL OR remote_id NOT IN (SELECT hr.id FROM remotes hr WHERE " + SILENT_REMOTE_SQL + "))",
      )
      .bind(team.channel, claimId, nowIso, team.id, nowIso, team.channel, team.destination_enc)
      .run();
    const rows = (
      await db
        .prepare("SELECT id, summary, event_at FROM alert_outbox WHERE claim_id = ? AND status = 'sending' ORDER BY event_at, id")
        .bind(claimId)
        .all()
    ).results;
    if (!rows.length) continue;

    const batchId = (await sha256Hex(team.id + "|" + claimId)).slice(0, 32);
    stats.sends++;
    let result;
    try {
      result = await deliver(destination, buildMessage(rows), { fetchImpl, env, batchId, unsubscribeUrl });
    } catch {
      result = { ok: false, permanent: false, error: "deliver_threw" };
    }
    destination = null;
    unsubscribeUrl = null;
    const idList = idsJson(rows);
    if (result?.ok) {
      console.log("mcp-status: alert_delivery", JSON.stringify({ delivery_id: batchId, status: "sent", code: 200 }));
      await db
        .prepare(
          "UPDATE alert_outbox SET status = 'sent', sent_at = ?, batch_id = ?, attempts = attempts + 1, last_error = NULL, claim_id = NULL, claimed_at = NULL" +
            " WHERE claim_id = ? AND id IN (SELECT value FROM json_each(?))",
        )
        .bind(nowIso, batchId, claimId, idList)
        .run();
      if (team.channel === "email") emailCountToday++;
      stats.sent++;
      continue;
    }
    stats.failed++;
    const error = String(result?.error ?? "unknown").slice(0, 40);
    const logStatus = result?.permanent ? "permanent_error" : result?.halt ? "halt_error" : "retry_error";
    console.log(
      "mcp-status: alert_delivery",
      JSON.stringify({ delivery_id: batchId, status: logStatus, code: error }),
    );
    // Count the attempt per row, so a new row batched with an older one keeps
    // its own count. Backoff applies to every row in the team's message.
    if (result?.permanent) {
      await db.batch([
        db
          .prepare(
            "UPDATE alert_outbox SET status = 'dropped', attempts = attempts + 1, last_error = ?, claim_id = NULL, claimed_at = NULL" +
              " WHERE claim_id = ? AND id IN (SELECT value FROM json_each(?))",
          )
          .bind(error, claimId, idList),
        ...(result?.pause === false
          ? []
          : [
              db
                .prepare(
                  "UPDATE alert_teams SET paused_at = COALESCE(paused_at, ?)," +
                    // Keep a refund or dispute hold set while this send ran.
                    " pause_reason = CASE WHEN pause_reason GLOB 'billing_*' THEN pause_reason ELSE ? END WHERE id = ? AND destination_enc = ?",
                )
                .bind(nowIso, error, team.id, team.destination_enc),
            ]),
      ]);
    } else {
      const retryAfter = result?.retryAfterMs ?? null;
      // One statement: count this row's own attempt, drop it at MAX_ATTEMPTS,
      // and set its backoff from its own attempt count (or Retry-After).
      await db
        .prepare(
          "UPDATE alert_outbox SET attempts = attempts + 1," +
            " status = CASE WHEN attempts + 1 >= ?1 THEN 'dropped' ELSE 'pending' END," +
            " next_attempt_at = CASE" +
            " WHEN ?2 IS NOT NULL THEN ?2" +
            " WHEN attempts + 1 <= 1 THEN ?3" +
            " WHEN attempts + 1 = 2 THEN ?4" +
            " ELSE ?5 END," +
            " last_error = ?6, claim_id = NULL, claimed_at = NULL" +
            " WHERE claim_id = ?7 AND id IN (SELECT value FROM json_each(?8))",
        )
        .bind(
          MAX_ATTEMPTS,
          retryAfter !== null ? iso(nowMs + retryAfter) : null,
          iso(nowMs + RETRY_DELAYS_MS[0]),
          iso(nowMs + RETRY_DELAYS_MS[1]),
          iso(nowMs + RETRY_DELAYS_MS[2]),
          error,
          claimId,
          idList,
        )
        .run();
      if (result?.halt) break;
    }
    await dropOrphanRecoveries(db);
  }
  // For the operator: teams are waiting because of the shared cap. Counts only.
  if (emailCapped) {
    console.warn("mcp-status: alert_email_cap_reached", JSON.stringify({ cap: MAX_EMAILS_PER_DAY, teams_waiting: emailCapped }));
  }
  return stats;
}

// Claims the batch slot atomically. Returns true only for the one run whose
// conditional write changed the row. A stored time slightly ahead of this
// run's clock (clock skew between isolates) still blocks the slot. Only a
// stored time more than one interval ahead is treated as broken.
async function claimBatchSlot(db, nowMs, force) {
  const nowIso = iso(nowMs);
  await db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '')").bind(LAST_BATCH_KEY).run();
  if (force) {
    await db.prepare("UPDATE meta SET value = ? WHERE key = ?").bind(nowIso, LAST_BATCH_KEY).run();
    return true;
  }
  const res = await db
    .prepare("UPDATE meta SET value = ?1 WHERE key = ?2 AND (value = '' OR value <= ?3 OR value > ?4)")
    .bind(nowIso, LAST_BATCH_KEY, iso(nowMs - BATCH_INTERVAL_MS), iso(nowMs + BATCH_INTERVAL_MS))
    .run();
  return Number(res?.meta?.changes ?? 0) === 1;
}

// One batch. Returns a small summary of counts, or null when the switch is off.
export async function runAlertBatch(db, env, options = {}) {
  if (!alertsSendingEnabled(env)) return null;
  const nowMs = (options.now ?? Date.now)();
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args));
  if (!(await alertsReady(db))) return { skipped: "schema" };

  if (!(await claimBatchSlot(db, nowMs, options.force === true))) {
    return { skipped: "interval" };
  }
  const queued = await enqueueNewEvents(db, nowMs);
  const delivered = await deliverPending(db, env, nowMs, { fetchImpl, deliverers: options.deliverers });
  return { ...queued, ...delivered };
}

// Cron hook. Never throws, so alert problems cannot affect status checks.
export async function runAlertsAfterProbe(db, env, options = {}) {
  if (!alertsSendingEnabled(env)) return null;
  try {
    const summary = await runAlertBatch(db, env, options);
    if (summary && !summary.skipped) {
      console.log("mcp-status: alerts", JSON.stringify(summary));
      try {
        env?.STATUS_METRICS?.writeDataPoint({
          blobs: ["alerts", "ok"],
          doubles: [
            Number(summary.queued ?? 0),
            Number(summary.sent ?? 0),
            Number(summary.failed ?? 0),
            Number((summary.capped ?? 0) + (summary.skipped ?? 0)),
          ],
          indexes: ["alerts"],
        });
      } catch {
        // Metrics are best effort.
      }
    }
    return summary;
  } catch (err) {
    console.error("mcp-status: alerts failed:", err instanceof Error ? err.name : "error");
    return null;
  }
}
