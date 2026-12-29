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

export const ALERTS_SENDING_ON = "on";
export const BATCH_INTERVAL_MS = 15 * 60_000;
export const MAX_MESSAGES_PER_TEAM_PER_DAY = 20;
export const MAX_SERVERS_PER_TEAM = 10;
export const MAX_LINES_PER_MESSAGE = 20;
export const MAX_SENDS_PER_RUN = 25;
export const PENDING_EXPIRY_MS = 48 * 60 * 60_000;
export const SEND_TIMEOUT_MS = 5000;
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
    return Number(row?.n) === 3;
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

export function slackPayload(message) {
  const lines = message.lines.map((l) => "• " + escapeSlack(l));
  if (message.more > 0) lines.push("• and " + message.more + " more on " + ORIGIN + "/status");
  const body = lines.join("\n");
  const stop = "Stop these alerts: " + UNSUBSCRIBE_PLACEHOLDER + ". Stopping alerts does not cancel the subscription.";
  return {
    text: escapeSlack(message.title) + "\n" + body,
    blocks: [
      { type: "header", text: { type: "plain_text", text: message.title, emoji: false } },
      { type: "section", text: { type: "mrkdwn", text: body || "No changes." } },
      { type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(stop) }] },
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

async function deliverSlack(destination, message, { fetchImpl }) {
  if (!isSlackWebhookUrl(destination)) return { ok: false, permanent: true, error: "bad_destination" };
  let res;
  try {
    res = await fetchImpl(destination, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(slackPayload(message)),
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, permanent: false, error: "network" };
  }
  if (res.status >= 200 && res.status < 300) return { ok: true };
  const retryable = res.status === 408 || res.status === 429 || res.status >= 500 || (res.status >= 300 && res.status < 400);
  let retryAfterMs = null;
  const ra = Number(res.headers?.get?.("retry-after"));
  if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra, 6 * 3600) * 1000;
  return { ok: false, permanent: !retryable, error: "http_" + res.status, retryAfterMs };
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
  AND s.opted_out = 0`;

// Queue events for watching teams and move both cursors in one batch.
async function enqueueNewEvents(db, nowMs) {
  const nowIso = iso(nowMs);
  let toolCursor = await getMeta(db, CURSOR_TOOL_KEY);
  let stateCursor = await getMeta(db, CURSOR_STATE_KEY);
  if (toolCursor === null || stateCursor === null) {
    // First run after enabling: start from the newest events, no backlog.
    const t = await db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM tool_changes").first();
    const s = await db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM state_transitions").first();
    const stmts = [];
    if (toolCursor === null) stmts.push(setMetaStmt(db, CURSOR_TOOL_KEY, Number(t?.m ?? 0)));
    if (stateCursor === null) stmts.push(setMetaStmt(db, CURSOR_STATE_KEY, Number(s?.m ?? 0)));
    await db.batch(stmts);
    return { queued: 0, initialized: true };
  }

  const tools = (
    await db
      .prepare(
        `SELECT id, remote_id, server_name, seen_at, change_type, tool_name, list_hash, fields_json
         FROM tool_changes WHERE id > ? ORDER BY id LIMIT ?`,
      )
      .bind(Number(toolCursor), SCAN_LIMIT)
      .all()
  ).results;
  const states = (
    await db
      .prepare(
        `SELECT id, remote_id, server_name, from_state, to_state, changed_at, failure_reason
         FROM state_transitions
         WHERE id > ? AND (to_state = 'down' OR (to_state = 'up' AND from_state IN ('down', 'degraded')))
         ORDER BY id LIMIT ?`,
      )
      .bind(Number(stateCursor), SCAN_LIMIT)
      .all()
  ).results;
  // The state query filters rows, so advance past every scanned id, not only matches.
  const stateScan = (
    await db
      .prepare("SELECT id FROM state_transitions WHERE id > ? ORDER BY id LIMIT ?")
      .bind(Number(stateCursor), SCAN_LIMIT)
      .all()
  ).results;

  const stmts = [];
  let events = 0;
  for (const row of tools) {
    const e = toolEvent(row);
    stmts.push(db.prepare(INSERT_OUTBOX_SQL).bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at));
    events++;
  }
  for (const row of states) {
    const e = stateEvent(row);
    if (e.kind === "recovered") {
      // Recovery only for a team that has the matching down alert queued or
      // sent. The down row is always queued in an earlier or the same batch,
      // and a batch sends a team's pending rows together, oldest first.
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO alert_outbox
              (team_id, event_key, server_name, remote_id, kind, event_at, summary, queued_at)
             SELECT w.team_id, ?, ?, ?, ?, ?, ?, ?
             FROM alert_watches w
             JOIN alert_teams t ON t.id = w.team_id
             JOIN servers s ON s.name = w.server_name
             WHERE w.server_name = ? AND w.added_at <= ? AND t.status = 'active'
               AND t.unsubscribed_at IS NULL AND s.opted_out = 0
               AND EXISTS (
                 SELECT 1 FROM alert_outbox d
                 WHERE d.team_id = w.team_id AND d.remote_id = ? AND d.kind = 'down' AND d.status IN ('pending', 'sent')
               )`,
          )
          .bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at, e.remote_id),
      );
    } else {
      stmts.push(db.prepare(INSERT_OUTBOX_SQL).bind(e.key, e.server_name, e.remote_id, e.kind, e.event_at, e.summary, nowIso, e.server_name, e.event_at));
    }
    events++;
  }
  if (tools.length) stmts.push(setMetaStmt(db, CURSOR_TOOL_KEY, tools[tools.length - 1].id));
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

async function sentToday(db, teamId, nowMs) {
  const dayStart = iso(Math.floor(nowMs / DAY_MS) * DAY_MS);
  const row = await db
    .prepare("SELECT COUNT(DISTINCT batch_id) AS n FROM alert_outbox WHERE team_id = ? AND status = 'sent' AND sent_at >= ?")
    .bind(teamId, dayStart)
    .first();
  return Number(row?.n ?? 0);
}

async function deliverPending(db, env, nowMs, { fetchImpl, deliverers }) {
  const nowIso = iso(nowMs);
  // Drop rows that can no longer be delivered.
  await db
    .prepare(
      `UPDATE alert_outbox SET status = 'dropped'
       WHERE status = 'pending' AND (
         queued_at < ?
         OR team_id IN (SELECT id FROM alert_teams WHERE status <> 'active' OR unsubscribed_at IS NOT NULL)
         OR NOT EXISTS (SELECT 1 FROM alert_watches w WHERE w.team_id = alert_outbox.team_id AND w.server_name = alert_outbox.server_name)
         OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)
       )`,
    )
    .bind(iso(nowMs - PENDING_EXPIRY_MS))
    .run();

  const teams = (
    await db
      .prepare(
        `SELECT DISTINCT t.id, t.channel, t.destination_enc, t.destination_verified_at
         FROM alert_teams t JOIN alert_outbox o ON o.team_id = t.id
         WHERE o.status = 'pending' AND t.status = 'active' AND t.unsubscribed_at IS NULL
           AND t.destination_verified_at IS NOT NULL
         ORDER BY t.id`,
      )
      .all()
  ).results;

  const stats = { sent: 0, failed: 0, capped: 0, skipped: 0, sends: 0 };
  for (const team of teams) {
    if (stats.sends >= MAX_SENDS_PER_RUN) break;
    if ((await sentToday(db, team.id, nowMs)) >= MAX_MESSAGES_PER_TEAM_PER_DAY) {
      stats.capped++;
      continue;
    }
    const rows = (
      await db
        .prepare(
          `SELECT id, summary, event_at FROM alert_outbox
           WHERE team_id = ? AND status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY event_at, id`,
        )
        .bind(team.id, nowIso)
        .all()
    ).results;
    if (!rows.length) continue;

    const deliver = team.channel === "slack" ? deliverSlack : deliverers?.[team.channel];
    if (typeof deliver !== "function") {
      stats.skipped++;
      continue;
    }
    let destination;
    try {
      destination = await decryptDestination(env?.ALERTS_SECRET_KEY, team.id, team.destination_enc);
    } catch {
      stats.skipped++;
      continue;
    }

    const ids = rows.map((r) => r.id);
    const batchId = (await sha256Hex(team.id + "|" + ids.join(","))).slice(0, 32);
    stats.sends++;
    const result = await deliver(destination, buildMessage(rows), { fetchImpl, batchId });
    destination = null;
    const idList = JSON.stringify(ids);
    if (result?.ok) {
      await db
        .prepare("UPDATE alert_outbox SET status = 'sent', sent_at = ?, batch_id = ?, attempts = attempts + 1, last_error = NULL WHERE id IN (SELECT value FROM json_each(?))")
        .bind(nowIso, batchId, idList)
        .run();
      stats.sent++;
      continue;
    }
    stats.failed++;
    const attempts = Math.max(...(await db.prepare("SELECT attempts FROM alert_outbox WHERE id IN (SELECT value FROM json_each(?))").bind(idList).all()).results.map((r) => Number(r.attempts))) + 1;
    const error = String(result?.error ?? "unknown").slice(0, 40);
    if (result?.permanent || attempts >= MAX_ATTEMPTS) {
      await db
        .prepare("UPDATE alert_outbox SET status = 'dropped', attempts = ?, last_error = ? WHERE id IN (SELECT value FROM json_each(?))")
        .bind(attempts, error, idList)
        .run();
    } else {
      const delay = result?.retryAfterMs ?? RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
      await db
        .prepare("UPDATE alert_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id IN (SELECT value FROM json_each(?))")
        .bind(attempts, iso(nowMs + delay), error, idList)
        .run();
    }
  }
  return stats;
}

// One batch. Returns a small summary of counts, or null when the switch is off.
export async function runAlertBatch(db, env, options = {}) {
  if (!alertsSendingEnabled(env)) return null;
  const nowMs = (options.now ?? Date.now)();
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args));
  if (!(await alertsReady(db))) return { skipped: "schema" };

  const last = await getMeta(db, LAST_BATCH_KEY);
  if (!options.force && last && nowMs - Date.parse(last) < BATCH_INTERVAL_MS && nowMs >= Date.parse(last)) {
    return { skipped: "interval" };
  }
  await setMetaStmt(db, LAST_BATCH_KEY, iso(nowMs)).run();
  const queued = await enqueueNewEvents(db, nowMs);
  const delivered = await deliverPending(db, env, nowMs, { fetchImpl, deliverers: options.deliverers });
  return { ...queued, ...delivered };
}

// Cron hook. Never throws, so alert problems cannot affect status checks.
export async function runAlertsAfterProbe(db, env, options = {}) {
  if (!alertsSendingEnabled(env)) return null;
  try {
    const summary = await runAlertBatch(db, env, options);
    if (summary && !summary.skipped) console.log("mcp-status: alerts", JSON.stringify(summary));
    return summary;
  } catch (err) {
    console.error("mcp-status: alerts failed:", err instanceof Error ? err.name : "error");
    return null;
  }
}
