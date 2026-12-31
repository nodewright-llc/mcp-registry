// Read queries used by the HTML and JSON routes. Each page does a fixed, small
// number of queries (no per-server N+1). Rendered output is cached for 300 s.

import { FORBIDDEN_BACKOFF_MS, INDEX_MIN_DESCRIPTION_CHARS, INDEX_MIN_HISTORY_MS, STALE_FACTOR, TIER_INTERVAL_MS } from "./config.mjs";
import { ACTIVE_REMOTE_SQL, LEGACY_ENDPOINT_SQL } from "./endpoints.mjs";
import { failureReason, uptimePercent } from "./failure.mjs";
import { toolWatchReady } from "./schema.mjs";
import { isOptedOut } from "./scheduler.mjs";
import { FORBIDDEN_GRACE_MS, effectiveState, headlineRemotes, mainRemotes } from "./state.mjs";
import { changeImpact } from "./tool-watch.mjs";

const MAX_REMOTES_PER_PAGE = 20;

// Every tracked remote with its server's columns: one row per remote. Used by
// the overview, vendor pages and the sitemap. Pass descriptions: false to skip
// the description column when only counts and short lists are needed.
export async function listTracked(db, { descriptions = true } = {}) {
  const description = descriptions
    ? "s.description, length(trim(coalesce(s.description, ''))) AS description_len"
    : "NULL AS description, length(trim(coalesce(s.description, ''))) AS description_len";
  const { results = [] } = await db
    .prepare(
      `SELECT s.name, s.slug, s.title, ${description}, s.publisher, s.official, s.vendor_keys, s.tier,
              s.opted_out, s.indexable, s.registry_updated_at, s.meta_updated_at, s.version,
              r.id AS remote_id, r.url, r.transport, r.host, r.state, r.last_checked_at, r.next_check_at, r.backoff_until,
              r.last_auth_hint, r.last_http_status, r.last_state_change_at, r.first_checked_at, r.last_latency_ms
       FROM servers s LEFT JOIN remotes r ON r.server_name = s.name AND ${ACTIVE_REMOTE_SQL("r")}
       WHERE s.removed_at IS NULL
       ORDER BY s.tier, s.name, r.id`,
    )
    .all();
  return results;
}

// Same host / subdomain rule as isOptedOut(), without per-host bind parameters
// and without LIKE wildcards, so '_' and '%' in a host stay literal.
export const OPTOUT_HOST_SQL = (hostExpr) => `EXISTS (
  SELECT 1 FROM optouts o
  WHERE lower(${hostExpr}) = lower(trim(o.host, '.'))
     OR (
       length(${hostExpr}) > length(trim(o.host, '.')) + 1
       AND substr(lower(${hostExpr}), length(${hostExpr}) - length(trim(o.host, '.'))) = '.' || lower(trim(o.host, '.'))
     )
)`;

function staleCutoffIso(nowMs, tier) {
  const interval = TIER_INTERVAL_MS[tier] ?? TIER_INTERVAL_MS[3];
  return new Date(nowMs - STALE_FACTOR * interval).toISOString();
}

// serverState() as SQL over one group. NULL when the group has no such endpoint.
const rollupSql = (value) => `CASE
             WHEN COUNT(${value}) = 0 THEN NULL
             WHEN MIN(${value}) = MAX(${value}) THEN MIN(${value})
             WHEN SUM(CASE WHEN ${value} IN ('down', 'degraded') THEN 1 ELSE 0 END) > 0 THEN 'degraded'
             WHEN SUM(CASE WHEN ${value} = 'up' THEN 1 ELSE 0 END) > 0 THEN 'up'
             ELSE 'unknown'
           END`;

// Visible servers with a computed display state. Does not load descriptions.
// Bindings: ?1 now, ?2/?3/?4 stale cutoffs for tiers 1/2/3, ?5/?6 the oldest
// next_check_at and last_checked_at of a repeated 403 still in its planned wait.
// Same rules as effectiveState() and headlineRemotes() in state.mjs.
function visibleServersSql() {
  // Like the vendor row, use the first up headline endpoint in remote ID order.
  const firstUpAuth = (scope) => `COALESCE(
    MIN(CASE WHEN ${scope} AND effective = 'up' THEN remote_id END) =
    MIN(CASE WHEN ${scope} AND effective = 'up' AND last_auth_hint IN ('oauth', 'auth_required') THEN remote_id END), 0)`;
  return `WITH vis AS (
    SELECT s.name, s.slug, s.title, s.official, s.tier,
           r.id AS remote_id, r.last_checked_at, r.last_state_change_at, r.last_auth_hint,
           ${LEGACY_ENDPOINT_SQL("r")} AS legacy,
           CASE
             WHEN r.id IS NULL THEN NULL
             WHEN r.state = 'blocked' THEN 'blocked'
             WHEN r.last_checked_at IS NULL THEN 'unknown'
             WHEN r.backoff_until IS NOT NULL AND r.backoff_until > ?1 THEN COALESCE(r.state, 'unknown')
             WHEN r.last_http_status = 403 AND r.last_auth_hint = 'auth_required' AND r.next_check_at IS NOT NULL
               THEN CASE WHEN r.next_check_at >= ?5 AND r.last_checked_at >= ?6 THEN COALESCE(r.state, 'unknown') ELSE 'unknown' END
             WHEN r.last_checked_at < CASE s.tier WHEN 1 THEN ?2 WHEN 2 THEN ?3 ELSE ?4 END THEN 'unknown'
             ELSE COALESCE(r.state, 'unknown')
           END AS effective
    FROM servers s
    LEFT JOIN remotes r ON r.server_name = s.name AND ${ACTIVE_REMOTE_SQL("r")} AND NOT (${OPTOUT_HOST_SQL("r.host")})
    WHERE s.removed_at IS NULL AND s.opted_out = 0
      AND (
        NOT EXISTS (SELECT 1 FROM remotes rx WHERE rx.server_name = s.name AND ${ACTIVE_REMOTE_SQL("rx")})
        OR EXISTS (
          SELECT 1 FROM remotes ry
          WHERE ry.server_name = s.name AND ${ACTIVE_REMOTE_SQL("ry")} AND NOT (${OPTOUT_HOST_SQL("ry.host")})
        )
      )
  ), rolled AS (
    SELECT name, slug, title, official, tier,
           MAX(last_checked_at) AS last_checked_at,
           MAX(last_state_change_at) AS last_state_change_at,
           ${rollupSql("effective")} AS all_state,
           ${rollupSql("CASE WHEN legacy = 0 THEN effective END")} AS main_state,
           MAX(CASE WHEN legacy = 1 AND effective IN ('up', 'degraded') THEN 1 ELSE 0 END) AS legacy_answers,
           ${firstUpAuth("1")} AS all_auth,
           ${firstUpAuth("legacy = 0")} AS main_auth
    FROM vis
    GROUP BY name, slug, title, official, tier
  ), agg AS (
    SELECT name, slug, title, official, tier, last_checked_at, last_state_change_at,
           CASE WHEN main_state = 'up' THEN main_auth ELSE all_auth END AS up_auth,
           CASE
             WHEN main_state IN ('up', 'degraded') THEN main_state
             WHEN main_state = 'down' AND legacy_answers = 0 THEN 'down'
             ELSE COALESCE(all_state, 'unknown')
           END AS state
    FROM rolled
  )`;
}

function summaryBind(nowMs) {
  return [
    new Date(nowMs).toISOString(),
    staleCutoffIso(nowMs, 1),
    staleCutoffIso(nowMs, 2),
    staleCutoffIso(nowMs, 3),
    new Date(nowMs - FORBIDDEN_GRACE_MS).toISOString(),
    new Date(nowMs - FORBIDDEN_BACKOFF_MS - FORBIDDEN_GRACE_MS).toISOString(),
  ];
}

// Aggregate counts for every visible server, without loading descriptions.
export async function summaryCounts(db, nowMs) {
  const sql = visibleServersSql();
  const { results = [] } = await db
    .prepare(`${sql} SELECT state, up_auth, COUNT(*) AS n FROM agg GROUP BY state, up_auth`)
    .bind(...summaryBind(nowMs))
    .all();
  const counts = {};
  const overview = { up: 0, upAuth: 0, degraded: 0, down: 0, unknown: 0 };
  let total = 0;
  for (const row of results) {
    const n = Number(row.n) || 0;
    total += n;
    counts[row.state] = (counts[row.state] ?? 0) + n;
    if (row.state === "up") {
      if (row.up_auth) overview.upAuth += n;
      else overview.up += n;
    } else if (row.state in overview) overview[row.state] += n;
    else overview.unknown += n;
  }
  return { counts, overview, total };
}

// One page of visible servers for summary.json, ordered like listTracked.
export async function listSummaryPage(db, nowMs, { page = 1, pageSize = 500 } = {}) {
  const sql = visibleServersSql();
  const offset = (page - 1) * pageSize;
  const { results = [] } = await db
    .prepare(
      `${sql} SELECT slug, name, title, official, state, last_checked_at, last_state_change_at
       FROM agg ORDER BY tier, name LIMIT ?7 OFFSET ?8`,
    )
    .bind(...summaryBind(nowMs), pageSize, offset)
    .all();
  return results;
}

const NO_HEALTH = { uptime_7d: null, uptime_30d: null, checks_7d: 0, checks_30d: 0, first_checked_at: null, latency_ms: null, failure_reason: null, breaking_change: false };

// Health extras for one summary.json page: remotes of those names, 7 d checks,
// 30 d daily rollups, last latency, and recent breaking tool changes. Uptime and
// its check counts cover the main endpoints, not a secondary legacy one.
export async function summaryHealth(db, names, nowMs) {
  const list = (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && name);
  const out = new Map(list.map((name) => [name, { ...NO_HEALTH }]));
  if (list.length === 0) return out;
  const nameJson = JSON.stringify(list);
  const since7 = new Date(nowMs - 7 * 24 * 3600_000).toISOString();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const since30 = new Date(nowMs - 29 * 24 * 3600_000).toISOString().slice(0, 10);
  const visibleRemote = `r.server_name IN (SELECT value FROM json_each(?1)) AND ${ACTIVE_REMOTE_SQL("r")} AND NOT (${OPTOUT_HOST_SQL("r.host")})`;
  const [{ results: remotes = [] }, checks7, daily30, missingDaily] = await Promise.all([
    db
      .prepare(
        `SELECT r.id, r.server_name, r.url, r.transport, r.state, r.last_auth_hint, r.last_http_status, r.last_latency_ms,
                r.first_checked_at, r.last_checked_at, r.next_check_at, r.backoff_until, s.tier
         FROM remotes r JOIN servers s ON s.name = r.server_name WHERE ${visibleRemote}
         ORDER BY r.server_name, r.id`,
      )
      .bind(nameJson)
      .all(),
    db
      .prepare(
        `SELECT r.id AS remote_id, COUNT(*) AS checks7, SUM(c.ok) AS ok7
         FROM remotes r JOIN checks c ON c.remote_id = r.id
         WHERE ${visibleRemote} AND c.checked_at >= ?2
         GROUP BY r.id`,
      )
      .bind(nameJson, since7)
      .all(),
    db
      .prepare(
        `SELECT r.id AS remote_id, SUM(d.checks) AS checks30, SUM(d.ok) AS ok30
         FROM remotes r JOIN daily d ON d.remote_id = r.id
         WHERE ${visibleRemote} AND d.day >= ?2 AND d.day <= ?3
         GROUP BY r.id`,
      )
      .bind(nameJson, since30, today)
      .all(),
    db
      .prepare(
        `SELECT r.id AS remote_id, COUNT(*) AS checks, SUM(c.ok) AS ok
         FROM remotes r JOIN checks c ON c.remote_id = r.id
         WHERE ${visibleRemote} AND c.checked_at >= ?2
           AND NOT EXISTS (SELECT 1 FROM daily d WHERE d.remote_id = c.remote_id AND d.day = substr(c.checked_at, 1, 10))
         GROUP BY r.id`,
      )
      .bind(nameJson, `${since30}T00:00:00.000Z`)
      .all(),
  ]);
  const byServer = new Map();
  for (const remote of remotes) {
    if (!byServer.has(remote.server_name)) byServer.set(remote.server_name, []);
    byServer.get(remote.server_name).push({ ...remote, effective: effectiveState(remote, remote.tier, nowMs) });
  }
  const roll7 = new Map((checks7.results ?? []).map((row) => [row.remote_id, row]));
  const roll30 = new Map((daily30.results ?? []).map((row) => [row.remote_id, row]));
  const rollMissing = new Map((missingDaily.results ?? []).map((row) => [row.remote_id, row]));
  const since = new Date(nowMs - 7 * 24 * 3600_000).toISOString();
  let changes = [];
  try {
    ({ results: changes = [] } = await db
      .prepare(
        `SELECT c.server_name, c.change_type, c.fields_json
         FROM tool_changes c JOIN remotes r ON r.id = c.remote_id
         WHERE c.seen_at >= ?1 AND c.server_name IN (SELECT value FROM json_each(?2))
           AND NOT (${OPTOUT_HOST_SQL("r.host")})`,
      )
      .bind(since, nameJson)
      .all());
  } catch (err) {
    console.error("mcp-status: breaking-change query failed:", err instanceof Error ? err.message : String(err));
    changes = [];
  }
  const breaking = new Set();
  for (const row of changes) {
    if (changeImpact(row) === "breaking") breaking.add(row.server_name);
  }
  for (const name of list) {
    const rows = byServer.get(name) ?? [];
    if (!rows.length) {
      out.set(name, { ...NO_HEALTH, breaking_change: breaking.has(name) });
      continue;
    }
    const main = mainRemotes(rows);
    const sum = (roll, key) => main.reduce((n, r) => n + (roll.get(r.id)?.[key] ?? 0), 0);
    const checks7d = sum(roll7, "checks7");
    const checks30d = sum(roll30, "checks30") + sum(rollMissing, "checks");
    const shown = headlineRemotes(rows);
    const representative = shown.find((remote) => failureReason(remote, remote.effective)) ?? shown[0];
    out.set(name, {
      uptime_7d: uptimePercent(sum(roll7, "ok7"), checks7d),
      uptime_30d: uptimePercent(sum(roll30, "ok30") + sum(rollMissing, "ok"), checks30d),
      checks_7d: checks7d,
      checks_30d: checks30d,
      first_checked_at: main.map((r) => r.first_checked_at).filter(Boolean).sort()[0] ?? null,
      latency_ms: typeof representative.last_latency_ms === "number" ? representative.last_latency_ms : null,
      failure_reason: failureReason(representative, representative.effective),
      breaking_change: breaking.has(name),
    });
  }
  return out;
}

// Server names with a breaking tool-list change in the last 7 days. One
// indexed seen_at range, then impact is read from fields_json.
export async function recentBreakingServers(db, nowMs) {
  const since = new Date(nowMs - 7 * 24 * 3600_000).toISOString();
  try {
    const { results = [] } = await db
      .prepare(
        `SELECT c.server_name, c.change_type, c.fields_json
         FROM tool_changes c JOIN remotes r ON r.id = c.remote_id
         JOIN servers s ON s.name = c.server_name
         WHERE c.seen_at >= ?1 AND s.opted_out = 0 AND s.removed_at IS NULL
           AND NOT (${OPTOUT_HOST_SQL("r.host")})`,
      )
      .bind(since)
      .all();
    const names = new Set();
    for (const row of results) {
      if (changeImpact(row) === "breaking") names.add(row.server_name);
    }
    return names;
  } catch (err) {
    console.error("mcp-status: breaking-change query failed:", err instanceof Error ? err.message : String(err));
    return Object.assign(new Set(), { unavailable: true });
  }
}

// Groups listTracked rows into servers with a remotes[] array.
export function groupServers(rows) {
  const map = new Map();
  for (const row of rows) {
    let server = map.get(row.name);
    if (!server) {
      server = {
        name: row.name,
        slug: row.slug,
        title: row.title,
        description: row.description,
        description_len: row.description_len,
        publisher: row.publisher,
        official: row.official,
        vendor_keys: row.vendor_keys,
        tier: row.tier,
        opted_out: row.opted_out,
        indexable: row.indexable,
        registry_updated_at: row.registry_updated_at,
        meta_updated_at: row.meta_updated_at,
        version: row.version,
        remotes: [],
      };
      map.set(row.name, server);
    }
    if (row.remote_id !== null && row.remote_id !== undefined) {
      server.remotes.push({
        id: row.remote_id,
        url: row.url,
        transport: row.transport,
        host: row.host,
        state: row.state,
        last_checked_at: row.last_checked_at,
        next_check_at: row.next_check_at,
        backoff_until: row.backoff_until,
        last_auth_hint: row.last_auth_hint,
        last_http_status: row.last_http_status,
        last_state_change_at: row.last_state_change_at,
        first_checked_at: row.first_checked_at,
        last_latency_ms: row.last_latency_ms,
      });
    }
  }
  return [...map.values()];
}

export async function getServerBySlug(db, slug) {
  const server = await db.prepare("SELECT * FROM servers WHERE slug = ?1").bind(slug).first();
  if (server) return { server, redirectTo: null };
  const alias = await db
    .prepare("SELECT s.slug FROM slug_aliases a JOIN servers s ON s.name = a.name WHERE a.old_slug = ?1")
    .bind(slug)
    .first();
  return { server: null, redirectTo: alias?.slug ?? null };
}

export async function getRemotes(db, name) {
  const { results = [] } = await db
    .prepare(`SELECT * FROM remotes WHERE server_name = ?1 AND ${ACTIVE_REMOTE_SQL("remotes")} ORDER BY id LIMIT ${MAX_REMOTES_PER_PAGE}`)
    .bind(name)
    .all();
  return results;
}

// Uptime over 24 h and 7 d from `checks` (kept 8 days), 30 d from `daily`
// (kept permanently) plus today's checks, and 24 h p50 latency. Queries stay
// bounded to the given remote ids; PRIMARY KEY (remote_id, checked_at) and
// (remote_id, day) keep the lookups indexed.
export async function getRemoteStats(db, remoteIds, nowMs, { limit = MAX_REMOTES_PER_PAGE } = {}) {
  const ids = remoteIds.slice(0, limit);
  const out = new Map(ids.map((id) => [id, { checks24: 0, ok24: 0, checks7: 0, ok7: 0, checks30: 0, ok30: 0, p50: null }]));
  if (ids.length === 0) return out;
  const since24 = new Date(nowMs - 24 * 3600_000).toISOString();
  const since7 = new Date(nowMs - 7 * 24 * 3600_000).toISOString();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const since30 = new Date(nowMs - 29 * 24 * 3600_000).toISOString().slice(0, 10);
  const idJson = JSON.stringify(ids);
  const [{ results: agg = [] }, { results: lat = [] }, { results: days = [] }, { results: todayRows = [] }] = await Promise.all([
    db
      .prepare(
        `SELECT remote_id,
                SUM(CASE WHEN checked_at >= ?1 THEN 1 ELSE 0 END) AS checks24,
                SUM(CASE WHEN checked_at >= ?1 THEN ok ELSE 0 END) AS ok24,
                COUNT(*) AS checks7, SUM(ok) AS ok7
         FROM checks WHERE checked_at >= ?2 AND remote_id IN (SELECT value FROM json_each(?3))
         GROUP BY remote_id`,
      )
      .bind(since24, since7, idJson)
      .all(),
    db
      .prepare(
        `SELECT remote_id, latency_ms FROM checks
         WHERE checked_at >= ?1 AND ok = 1 AND latency_ms IS NOT NULL
           AND remote_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(since24, idJson)
      .all(),
    db
      .prepare(
        `SELECT remote_id, SUM(checks) AS checks30, SUM(ok) AS ok30 FROM daily
         WHERE day >= ?1 AND day <= ?2 AND remote_id IN (SELECT value FROM json_each(?3))
         GROUP BY remote_id`,
      )
      .bind(since30, today, idJson)
      .all(),
    db
      .prepare(
        `SELECT remote_id, COUNT(*) AS checks, SUM(ok) AS ok FROM checks c
         WHERE checked_at >= ?1 AND remote_id IN (SELECT value FROM json_each(?2))
           AND NOT EXISTS (SELECT 1 FROM daily d WHERE d.remote_id = c.remote_id AND d.day = substr(c.checked_at, 1, 10))
         GROUP BY remote_id`,
      )
      .bind(`${since30}T00:00:00.000Z`, idJson)
      .all(),
  ]);
  for (const row of agg) {
    const s = out.get(row.remote_id);
    if (s) Object.assign(s, { checks24: row.checks24 ?? 0, ok24: row.ok24 ?? 0, checks7: row.checks7 ?? 0, ok7: row.ok7 ?? 0 });
  }
  for (const row of days) {
    const s = out.get(row.remote_id);
    if (s) Object.assign(s, { checks30: row.checks30 ?? 0, ok30: row.ok30 ?? 0 });
  }
  for (const row of todayRows) {
    const s = out.get(row.remote_id);
    if (s) {
      s.checks30 += row.checks ?? 0;
      s.ok30 += row.ok ?? 0;
    }
  }
  const byRemote = new Map();
  for (const row of lat) {
    if (!byRemote.has(row.remote_id)) byRemote.set(row.remote_id, []);
    byRemote.get(row.remote_id).push(row.latency_ms);
  }
  for (const [id, values] of byRemote) {
    const s = out.get(id);
    if (!s) continue;
    values.sort((a, b) => a - b);
    s.p50 = values[Math.floor((values.length - 1) / 2)];
  }
  return out;
}

export async function getDaily(db, remoteIds, nowMs, days = 30) {
  const ids = remoteIds.slice(0, MAX_REMOTES_PER_PAGE);
  if (ids.length === 0) return [];
  const since = new Date(nowMs - days * 24 * 3600_000).toISOString().slice(0, 10);
  const placeholders = ids.map((_, i) => `?${i + 2}`).join(", ");
  const { results = [] } = await db
    .prepare(
      `SELECT day, SUM(checks) AS checks, SUM(ok) AS ok FROM daily
       WHERE day >= ?1 AND remote_id IN (${placeholders}) GROUP BY day ORDER BY day`,
    )
    .bind(since, ...ids)
    .all();
  return results;
}

export async function getRelated(db, vendorKeys, excludeName, limit = 10) {
  const keys = String(vendorKeys || "").split(",").filter(Boolean);
  if (keys.length === 0) return [];
  const { results = [] } = await db
    .prepare(
      `SELECT name, slug, title FROM servers
       WHERE instr(vendor_keys, ?1) > 0 AND name <> ?2 AND removed_at IS NULL AND opted_out = 0
       ORDER BY name LIMIT ?3`,
    )
    .bind(`,${keys[0]},`, excludeName, limit)
    .all();
  return results;
}

// Hosts of the endpoints shown publicly, for the favicon route.
export async function listTrackedHosts(db) {
  const { results = [] } = await db
    .prepare(
      `SELECT DISTINCT r.host FROM remotes r JOIN servers s ON s.name = r.server_name
       WHERE s.removed_at IS NULL AND s.opted_out = 0 AND ${ACTIVE_REMOTE_SQL("r")} AND NOT (${OPTOUT_HOST_SQL("r.host")})`,
    )
    .all();
  return results.map((r) => r.host);
}

export async function getOptouts(db) {
  const { results = [] } = await db.prepare("SELECT host FROM optouts").all();
  return results.map((r) => r.host);
}

export async function getLastRun(db) {
  return db.prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT 1").first();
}

export async function listCorrections(db) {
  if (!(await toolWatchReady(db)).corrections) return [];
  try {
    const { results = [] } = await db
      .prepare("SELECT id, published_at, summary FROM corrections ORDER BY published_at DESC, id DESC LIMIT 100")
      .all();
    return results;
  } catch {
    return [];
  }
}

// Page of change events, newest first. Host opt-outs (the host and its
// subdomains) are left out the same way status pages are. before/beforeId
// walk older rows. Returns one extra row's worth of signal in `next`.
export async function listToolChanges(db, { sinceIso, before = null, beforeId = null, limit = 100 } = {}) {
  if (!(await toolWatchReady(db)).watch) return { rows: [], next: null };
  const optouts = await getOptouts(db);
  const out = [];
  let cursorAt = typeof before === "string" && before ? before : null;
  let cursorId = Number.isInteger(beforeId) ? beforeId : null;
  const batch = Math.min(200, Math.max(limit + 1, 50));
  for (let hop = 0; hop < 20 && out.length <= limit; hop++) {
    const binds = [sinceIso];
    let cursorSql = "";
    if (cursorAt) {
      binds.push(cursorAt);
      const at = binds.length;
      if (cursorId !== null) {
        binds.push(cursorId);
        const id = binds.length;
        cursorSql = ` AND (c.seen_at < ?${at} OR (c.seen_at = ?${at} AND c.id < ?${id}))`;
      } else {
        cursorSql = ` AND c.seen_at < ?${at}`;
      }
    }
    binds.push(batch);
    const lim = binds.length;
    const sql = `SELECT c.id, c.seen_at, c.server_name, c.spec_version, c.change_type, c.tool_name, c.tool_hash,
            c.previous_hash, c.list_hash, c.previous_list_hash, c.tool_count, c.fields_json, s.slug, r.host
     FROM tool_changes c
     JOIN servers s ON s.name = c.server_name
     JOIN remotes r ON r.id = c.remote_id
     WHERE c.seen_at >= ?1 AND s.opted_out = 0 AND s.removed_at IS NULL${cursorSql}
     ORDER BY c.seen_at DESC, c.id DESC
     LIMIT ?${lim}`;
    let results = [];
    try {
      ({ results = [] } = await db.prepare(sql).bind(...binds).all());
    } catch {
      return { rows: [], next: null };
    }
    if (!results.length) break;
    for (const row of results) {
      cursorAt = row.seen_at;
      cursorId = row.id;
      if (isOptedOut(row.host, optouts)) continue;
      out.push(row);
      if (out.length > limit) break;
    }
    if (results.length < batch) break;
  }
  const rows = out.slice(0, limit);
  const last = rows[rows.length - 1];
  return { rows, next: out.length > limit && last ? { before: last.seen_at, beforeId: last.id } : null };
}

export async function getToolHistory(db, serverName) {
  if (!(await toolWatchReady(db)).watch) return { snapshots: [], changes: [] };
  const optouts = await getOptouts(db);
  try {
    const [snaps, changes] = await Promise.all([
      db
        .prepare(
          `SELECT s.checked_at, s.spec_version, s.tool_count, s.list_hash, s.tools_json, r.host
           FROM tool_snapshots s JOIN remotes r ON r.id = s.remote_id
           WHERE s.server_name = ?1 ORDER BY s.checked_at DESC LIMIT 100`,
        )
        .bind(serverName)
        .all(),
      db
        .prepare(
          `SELECT c.id, c.seen_at, c.server_name, c.spec_version, c.change_type, c.tool_name, c.tool_hash, c.previous_hash,
                  c.list_hash, c.previous_list_hash, c.tool_count, c.fields_json, r.host
           FROM tool_changes c JOIN remotes r ON r.id = c.remote_id
           WHERE c.server_name = ?1 ORDER BY c.seen_at DESC, c.id DESC LIMIT 200`,
        )
        .bind(serverName)
        .all(),
    ]);
    const keep = (row) => !isOptedOut(row.host, optouts);
    return { snapshots: (snaps.results ?? []).filter(keep), changes: (changes.results ?? []).filter(keep) };
  } catch {
    return { snapshots: [], changes: [] };
  }
}

// SEO quality bar (spec §6.4), the same rule as INDEXABLE_SQL below:
// Tier 1 or 2, a description of at least 40 characters, at least 24 h of check
// history, not opted out and not removed.
export function isIndexable(server, remotes, nowMs, { hostOptedOut = false } = {}) {
  if (!server || server.removed_at) return false;
  if (server.tier !== 1 && server.tier !== 2) return false;
  if (server.opted_out || hostOptedOut) return false;
  const descriptionLen =
    server.description != null
      ? String(server.description).trim().length
      : Number(server.description_len ?? 0);
  if (descriptionLen < INDEX_MIN_DESCRIPTION_CHARS) return false;
  const cutoff = nowMs - INDEX_MIN_HISTORY_MS;
  return remotes.some((r) => r.first_checked_at && Date.parse(r.first_checked_at) <= cutoff);
}

export const INDEXABLE_SQL = `UPDATE servers SET indexable = CASE
  WHEN tier IN (1, 2) AND opted_out = 0 AND removed_at IS NULL
   AND length(trim(coalesce(description, ''))) >= ${INDEX_MIN_DESCRIPTION_CHARS}
   AND EXISTS (SELECT 1 FROM remotes r WHERE r.server_name = servers.name AND ${ACTIVE_REMOTE_SQL("r")}
               AND r.first_checked_at IS NOT NULL AND r.first_checked_at <= ?1)
  THEN 1 ELSE 0 END`;
