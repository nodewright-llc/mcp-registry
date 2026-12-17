// The daily cron (17 3 * * *): roll yesterday's checks into `daily`, prune old
// rows, recompute the indexable flag, and sync registry metadata for tracked
// servers. All aggregation runs in SQL (window functions), so Worker CPU stays
// low. External subrequests: only the registry sync, at most SYNC_MAX_PAGES
// pages (each registryFetch retries at most 3 times, so <= 15 fetches).

import { blockedReason } from "../../lib/health.mjs";
import { capText, officialVendorsOf, publisherOf, registryFetch, serverOf, toListRelease } from "./core-bridge.mjs";
import {
  CHECKS_RETENTION_DAYS,
  DAILY_RETENTION_DAYS,
  INDEX_MIN_HISTORY_MS,
  RUNS_RETENTION_DAYS,
  SYNC_MAX_PAGES,
} from "./config.mjs";
import { INDEXABLE_SQL } from "./db.mjs";
import { toolWatchReady } from "./schema.mjs";
import { hostOf } from "./scheduler.mjs";

const DAY_MS = 24 * 3600_000;

// Drop stored tool text-hashes for a host that asked not to be monitored,
// including its subdomains, and for a server flagged opted_out.
const OPTED_OUT_REMOTE = `remote_id IN (
  SELECT r.id FROM remotes r
  WHERE EXISTS (
    SELECT 1 FROM optouts o
    WHERE lower(r.host) = lower(trim(o.host, '.'))
       OR lower(r.host) LIKE '%.' || replace(replace(lower(trim(o.host, '.')), '%', ''), '_', '')
  )
) OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;
const PURGE_OPTED_OUT_CHANGES_SQL = `DELETE FROM tool_changes WHERE ${OPTED_OUT_REMOTE}`;
const PURGE_OPTED_OUT_SNAPSHOTS_SQL = `DELETE FROM tool_snapshots WHERE ${OPTED_OUT_REMOTE}`;
const CLEAR_OPTED_OUT_TOOLS_SQL = `UPDATE remotes SET tools_json = NULL, list_hash = NULL, tool_count = NULL, spec_version = NULL, tools_checked_at = NULL
WHERE id IN (
  SELECT r.id FROM remotes r
  WHERE EXISTS (
    SELECT 1 FROM optouts o
    WHERE lower(r.host) = lower(trim(o.host, '.'))
       OR lower(r.host) LIKE '%.' || replace(replace(lower(trim(o.host, '.')), '%', ''), '_', '')
  )
) OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;
const MAX_TRACKED_REMOTES = 1000;
const MAX_REMOTES_PER_SERVER = 5;

export const ROLLUP_SQL = `WITH c AS (
  SELECT remote_id, ok, latency_ms FROM checks WHERE checked_at >= ?1 AND checked_at < ?2
), lat AS (
  SELECT remote_id, latency_ms,
         ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY latency_ms) AS rn,
         COUNT(*) OVER (PARTITION BY remote_id) AS cnt
  FROM c WHERE ok = 1 AND latency_ms IS NOT NULL
), p50 AS (
  SELECT remote_id, latency_ms FROM lat WHERE rn = (cnt + 1) / 2
)
INSERT OR REPLACE INTO daily (remote_id, day, checks, ok, p50_latency_ms)
SELECT c.remote_id, ?3, COUNT(*), SUM(c.ok), (SELECT p50.latency_ms FROM p50 WHERE p50.remote_id = c.remote_id)
FROM c GROUP BY c.remote_id`;

const dayStart = (ms) => Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate());
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const rfc3339 = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// Statements for the rollup of the last `days` complete UTC days (re-running
// is harmless: INSERT OR REPLACE), the prune, and the indexable recompute.
export function maintenanceStatements(db, nowMs, { days = 2, toolWatch = true } = {}) {
  const today = dayStart(nowMs);
  const statements = [];
  for (let d = days; d >= 1; d--) {
    const start = today - d * DAY_MS;
    statements.push(
      db.prepare(ROLLUP_SQL).bind(new Date(start).toISOString(), new Date(start + DAY_MS).toISOString(), isoDay(start)),
    );
  }
  statements.push(
    db.prepare("DELETE FROM checks WHERE checked_at < ?1").bind(new Date(nowMs - CHECKS_RETENTION_DAYS * DAY_MS).toISOString()),
    db.prepare("DELETE FROM daily WHERE day < ?1").bind(isoDay(nowMs - DAILY_RETENTION_DAYS * DAY_MS)),
    db.prepare("DELETE FROM runs WHERE started_at < ?1").bind(new Date(nowMs - RUNS_RETENTION_DAYS * DAY_MS).toISOString()),
  );
  if (toolWatch) {
    const old = new Date(nowMs - DAILY_RETENTION_DAYS * DAY_MS).toISOString();
    statements.push(
      db.prepare("DELETE FROM tool_changes WHERE seen_at < ?1").bind(old),
      db.prepare("DELETE FROM tool_snapshots WHERE checked_at < ?1").bind(old),
      db.prepare(PURGE_OPTED_OUT_CHANGES_SQL),
      db.prepare(PURGE_OPTED_OUT_SNAPSHOTS_SQL),
      db.prepare(CLEAR_OPTED_OUT_TOOLS_SQL),
    );
  }
  statements.push(db.prepare(INDEXABLE_SQL).bind(new Date(nowMs - INDEX_MIN_HISTORY_MS).toISOString()));
  return statements;
}

export const UPDATE_META_SQL = `UPDATE servers SET
  title = json_extract(u.value, '$.title'),
  description = json_extract(u.value, '$.description'),
  publisher = json_extract(u.value, '$.publisher'),
  official = json_extract(u.value, '$.official'),
  vendor_keys = json_extract(u.value, '$.vendor_keys'),
  version = json_extract(u.value, '$.version'),
  repository_url = json_extract(u.value, '$.repository_url'),
  registry_updated_at = json_extract(u.value, '$.registry_updated_at'),
  removed_at = json_extract(u.value, '$.removed_at'),
  meta_updated_at = json_extract(u.value, '$.meta_updated_at')
FROM json_each(?1) AS u
WHERE servers.name = json_extract(u.value, '$.name')`;

export const INSERT_REMOTES_SQL = `INSERT OR IGNORE INTO remotes (server_name, url, transport, host, next_check_at)
SELECT json_extract(value, '$.server_name'), json_extract(value, '$.url'), json_extract(value, '$.transport'),
       json_extract(value, '$.host'), json_extract(value, '$.next_check_at')
FROM json_each(?1)`;

export function vendorKeysText(name) {
  const keys = officialVendorsOf(name);
  return keys.length ? `,${keys.join(",")},` : "";
}

// Metadata columns for one registry item, as stored in `servers`.
export function metadataOf(item) {
  const release = toListRelease(item);
  const publisher = publisherOf(release.name);
  const vendorKeys = vendorKeysText(release.name);
  return {
    name: release.name,
    title: release.title,
    description: release.description,
    publisher: capText(publisher ? publisher.label : null),
    official: vendorKeys ? 1 : 0,
    vendor_keys: vendorKeys,
    version: release.version,
    repository_url: safeHttpsUrl(release.repository?.url),
    registry_updated_at: release.updatedAt,
    deleted: release.status === "deleted",
    remotes: trackableRemotes(serverOf(item).remotes),
  };
}

// Remote URLs worth tracking: the probe SSRF guard must allow them (so no
// template placeholders such as https://{region}.example.com, no http, no
// private hosts), duplicates removed, at most 5 per server.
export function trackableRemotes(remotes) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(remotes) ? remotes : []) {
    if (!r || typeof r.url !== "string") continue;
    const url = r.url.trim();
    if (blockedReason(url) !== null || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, transport: String(r.type).toLowerCase() === "sse" ? "sse" : "streamable-http" });
    if (out.length >= MAX_REMOTES_PER_SERVER) break;
  }
  return out;
}

// Only https URLs are ever rendered as links.
export function safeHttpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password ? url.href.slice(0, 500) : null;
  } catch {
    return null;
  }
}

const SYNC_FIELDS = ["title", "description", "publisher", "official", "vendor_keys", "version", "repository_url", "registry_updated_at"];

// Pages the registry with updated_since and refreshes tracked servers only.
// Resumes from a stored cursor the next day if the pages run out.
export async function syncRegistry(db, nowMs, { fetchPage } = {}) {
  const fetcher = fetchPage ?? ((query) => registryFetch("/servers", query));
  const [metaRows, serverRows, remoteCount] = await Promise.all([
    db.prepare("SELECT key, value FROM meta WHERE key IN ('sync_updated_since', 'sync_cursor')").all(),
    db.prepare("SELECT name, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, removed_at, meta_updated_at FROM servers").all(),
    db.prepare("SELECT COUNT(*) AS n FROM remotes").first(),
  ]);
  const meta = Object.fromEntries((metaRows.results ?? []).map((r) => [r.key, r.value]));
  const tracked = new Map((serverRows.results ?? []).map((r) => [r.name, r]));
  const updatedSince = meta.sync_updated_since || rfc3339(nowMs - 2 * DAY_MS);
  let cursor = meta.sync_cursor || undefined;
  let remotesLeft = MAX_TRACKED_REMOTES - (remoteCount?.n ?? 0);

  const updates = [];
  const newRemotes = [];
  let pages = 0;
  let done = false;
  let seen = 0;
  while (pages < SYNC_MAX_PAGES) {
    const body = await fetcher({ version: "latest", limit: 100, updated_since: updatedSince, cursor });
    pages++;
    for (const item of Array.isArray(body?.servers) ? body.servers : []) {
      seen++;
      const name = serverOf(item).name;
      const current = tracked.get(name);
      if (!current) continue;
      const m = metadataOf(item);
      const removedAt = m.deleted ? current.removed_at ?? new Date(nowMs).toISOString() : null;
      const changed = SYNC_FIELDS.some((f) => (current[f] ?? null) !== (m[f] ?? null)) || (current.removed_at ?? null) !== removedAt;
      if (changed) {
        updates.push({
          name,
          ...Object.fromEntries(SYNC_FIELDS.map((f) => [f, m[f] ?? null])),
          removed_at: removedAt,
          meta_updated_at: new Date(nowMs).toISOString(),
        });
      }
      if (!m.deleted) {
        for (const r of m.remotes) {
          if (remotesLeft <= 0) break;
          newRemotes.push({ server_name: name, url: r.url, transport: r.transport, host: hostOf(r.url), next_check_at: new Date(nowMs).toISOString() });
          remotesLeft--;
        }
      }
    }
    const next = body?.metadata?.nextCursor;
    cursor = typeof next === "string" && next ? next : undefined;
    if (!cursor) {
      done = true;
      break;
    }
  }

  const statements = [];
  if (updates.length) statements.push(db.prepare(UPDATE_META_SQL).bind(JSON.stringify(updates)));
  // INSERT OR IGNORE: remotes already tracked (same server and URL) are untouched.
  if (newRemotes.length) statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify(newRemotes)));
  statements.push(
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_updated_since', ?1), ('sync_cursor', ?2), ('sync_last_run', ?3)")
      .bind(done ? rfc3339(nowMs) : updatedSince, done ? null : cursor ?? null, new Date(nowMs).toISOString()),
  );
  return { statements, pages, seen, updated: updates.length, remotesOffered: newRemotes.length, done };
}

export async function runDaily(db, options = {}) {
  const nowMs = (options.now ?? (() => Date.now()))();
  let sync = null;
  let syncError = null;
  try {
    sync = await syncRegistry(db, nowMs, options);
  } catch (err) {
    // A registry outage must not stop the rollup and prune.
    syncError = err instanceof Error ? err.message : String(err);
  }
  // Metadata first, so the indexable recompute sees it.
  const ready = await toolWatchReady(db);
  const statements = [...(sync?.statements ?? []), ...maintenanceStatements(db, nowMs, { toolWatch: ready.watch })];
  await db.batch(statements);
  return { sync: sync && { pages: sync.pages, seen: sync.seen, updated: sync.updated, remotesOffered: sync.remotesOffered, done: sync.done }, syncError, statements: statements.length };
}
