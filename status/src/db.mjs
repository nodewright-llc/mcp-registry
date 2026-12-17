// Read queries used by the HTML and JSON routes. Each page does a fixed, small
// number of queries (no per-server N+1). Rendered output is cached for 300 s.

import { INDEX_MIN_DESCRIPTION_CHARS, INDEX_MIN_HISTORY_MS } from "./config.mjs";

const MAX_REMOTES_PER_PAGE = 20;

// Every tracked remote with its server's columns: one row per remote. Used by
// the overview, vendor pages, summary.json and the sitemap (<= ~1,000 rows).
export async function listTracked(db) {
  const { results = [] } = await db
    .prepare(
      `SELECT s.name, s.slug, s.title, s.description, s.publisher, s.official, s.vendor_keys, s.tier,
              s.opted_out, s.registry_updated_at, s.meta_updated_at, s.version,
              r.id AS remote_id, r.url, r.transport, r.host, r.state, r.last_checked_at, r.backoff_until,
              r.last_auth_hint, r.last_state_change_at, r.first_checked_at, r.last_latency_ms
       FROM servers s LEFT JOIN remotes r ON r.server_name = s.name
       WHERE s.removed_at IS NULL
       ORDER BY s.tier, s.name, r.id`,
    )
    .all();
  return results;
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
        publisher: row.publisher,
        official: row.official,
        vendor_keys: row.vendor_keys,
        tier: row.tier,
        opted_out: row.opted_out,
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
        backoff_until: row.backoff_until,
        last_auth_hint: row.last_auth_hint,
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
    .prepare(`SELECT * FROM remotes WHERE server_name = ?1 ORDER BY id LIMIT ${MAX_REMOTES_PER_PAGE}`)
    .bind(name)
    .all();
  return results;
}

// Uptime over 24 h and 7 d, plus 24 h p50 latency, for a few remotes. Two
// queries regardless of how many remotes.
export async function getRemoteStats(db, remoteIds, nowMs) {
  const ids = remoteIds.slice(0, MAX_REMOTES_PER_PAGE);
  const out = new Map(ids.map((id) => [id, { checks24: 0, ok24: 0, checks7: 0, ok7: 0, p50: null }]));
  if (ids.length === 0) return out;
  const since24 = new Date(nowMs - 24 * 3600_000).toISOString();
  const since7 = new Date(nowMs - 7 * 24 * 3600_000).toISOString();
  const placeholders = ids.map((_, i) => `?${i + 3}`).join(", ");
  const latencyPlaceholders = ids.map((_, i) => `?${i + 2}`).join(", ");
  const [{ results: agg = [] }, { results: lat = [] }] = await Promise.all([
    db
      .prepare(
        `SELECT remote_id,
                SUM(CASE WHEN checked_at >= ?1 THEN 1 ELSE 0 END) AS checks24,
                SUM(CASE WHEN checked_at >= ?1 THEN ok ELSE 0 END) AS ok24,
                COUNT(*) AS checks7, SUM(ok) AS ok7
         FROM checks WHERE checked_at >= ?2 AND remote_id IN (${placeholders})
         GROUP BY remote_id`,
      )
      .bind(since24, since7, ...ids)
      .all(),
    db
      .prepare(
        `SELECT remote_id, latency_ms FROM checks
         WHERE checked_at >= ?1 AND ok = 1 AND latency_ms IS NOT NULL AND remote_id IN (${latencyPlaceholders})`,
      )
      .bind(since24, ...ids)
      .all(),
  ]);
  for (const row of agg) {
    const s = out.get(row.remote_id);
    if (s) Object.assign(s, { checks24: row.checks24 ?? 0, ok24: row.ok24 ?? 0, checks7: row.checks7 ?? 0, ok7: row.ok7 ?? 0 });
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

export async function getOptouts(db) {
  const { results = [] } = await db.prepare("SELECT host FROM optouts").all();
  return results.map((r) => r.host);
}

export async function getLastRun(db) {
  return db.prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT 1").first();
}

export async function listCorrections(db) {
  const { results = [] } = await db
    .prepare("SELECT id, published_at, summary FROM corrections ORDER BY published_at DESC, id DESC LIMIT 100")
    .all();
  return results;
}

export async function listToolChanges(db, sinceIso, limit = 100) {
  const { results = [] } = await db
    .prepare(
      `SELECT c.seen_at, c.server_name, c.spec_version, c.change_type, c.tool_name, c.tool_hash, c.previous_hash,
              c.list_hash, c.previous_list_hash, c.tool_count, s.slug, r.host
       FROM tool_changes c
       JOIN servers s ON s.name = c.server_name
       JOIN remotes r ON r.id = c.remote_id
       WHERE c.seen_at >= ?1 AND s.opted_out = 0 AND s.removed_at IS NULL
       ORDER BY c.seen_at DESC, c.id DESC
       LIMIT ?2`,
    )
    .bind(sinceIso, limit)
    .all();
  return results;
}

export async function getToolHistory(db, serverName) {
  const [snaps, changes] = await Promise.all([
    db
      .prepare(
        `SELECT checked_at, spec_version, tool_count, list_hash, tools_json
         FROM tool_snapshots WHERE server_name = ?1 ORDER BY checked_at DESC LIMIT 100`,
      )
      .bind(serverName)
      .all(),
    db
      .prepare(
        `SELECT seen_at, server_name, spec_version, change_type, tool_name, tool_hash, previous_hash,
                list_hash, previous_list_hash, tool_count
         FROM tool_changes WHERE server_name = ?1 ORDER BY seen_at DESC, id DESC LIMIT 200`,
      )
      .bind(serverName)
      .all(),
  ]);
  return { snapshots: snaps.results ?? [], changes: changes.results ?? [] };
}

// SEO quality bar (spec §6.4), the same rule as INDEXABLE_SQL below:
// Tier 1 or 2, a description of at least 40 characters, at least 24 h of check
// history, not opted out and not removed.
export function isIndexable(server, remotes, nowMs, { hostOptedOut = false } = {}) {
  if (!server || server.removed_at) return false;
  if (server.tier !== 1 && server.tier !== 2) return false;
  if (server.opted_out || hostOptedOut) return false;
  if (String(server.description ?? "").trim().length < INDEX_MIN_DESCRIPTION_CHARS) return false;
  const cutoff = nowMs - INDEX_MIN_HISTORY_MS;
  return remotes.some((r) => r.first_checked_at && Date.parse(r.first_checked_at) <= cutoff);
}

export const INDEXABLE_SQL = `UPDATE servers SET indexable = CASE
  WHEN tier IN (1, 2) AND opted_out = 0 AND removed_at IS NULL
   AND length(trim(coalesce(description, ''))) >= ${INDEX_MIN_DESCRIPTION_CHARS}
   AND EXISTS (SELECT 1 FROM remotes r WHERE r.server_name = servers.name
               AND r.first_checked_at IS NOT NULL AND r.first_checked_at <= ?1)
  THEN 1 ELSE 0 END`;
