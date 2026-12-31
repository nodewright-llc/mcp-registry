// The daily cron (17 3 * * *): roll yesterday's checks into `daily`, prune old
// rows, recompute the indexable flag, and sync registry metadata for tracked
// servers. Discovery runs on its own slice cron. All aggregation runs in SQL
// (window functions), so Worker CPU stays low. External subrequests: registry
// sync, at most SYNC_MAX_PAGES pages (each registryFetch retries at most 3
// times, so <= 15 fetches).

import { blockedReason } from "../../lib/health.mjs";
import { cleanupNologin } from "./nologin-store.mjs";
import { capText, isTestOrTemplateName, officialVendorsOf, publisherOf, registryFetch, repoOwnerMismatch, serverOf, toListRelease } from "./core-bridge.mjs";
import { registryStatus, tierFor, TIER2_MAX_AGE_DAYS } from "./classify.mjs";

const OWN_SERVER_NAME = "io.github.nodewright-llc/mcp-registry";
import {
  CHECKS_RETENTION_DAYS,
  DISCOVER_BACKFILL_MAX_PAGES,
  DISCOVER_RECENT_MAX_PAGES,
  DISCOVER_SPREAD_MS,
  DISCOVERY_ACK_LEVEL,
  DISCOVERY_MAX_NEW_SERVERS_PER_DAY,
  DISCOVERY_REMOTE_CAP,
  INDEX_MIN_HISTORY_MS,
  MAX_TRACKED_REMOTES,
  TIER1_REMOTE_CAP,
  TIER2_REMOTE_CAP,
  RUNS_RETENTION_DAYS,
  SYNC_MAX_PAGES,
  TOOL_SNAPSHOTS_PER_REMOTE,
} from "./config.mjs";
import { archiveCompletedChecks, archiveCompletedSecurityEvents } from "./archive.mjs";
import { INDEXABLE_SQL, OPTOUT_HOST_SQL } from "./db.mjs";
import { permanentTelemetryReady, toolWatchReady, trustSignalsReady } from "./schema.mjs";
import { ACTIVE_REMOTE_SQL, ENDPOINT_ROWS_SQL, createEndpointIndex, endpointStatements, planEndpoints } from "./endpoints.mjs";
import { hostOf } from "./scheduler.mjs";
import { assignSlugs } from "./slug.mjs";
import { PINNED_X_ADS, remoteDedupKey } from "./pinned.mjs";
export { remoteDedupKey };

const DAY_MS = 24 * 3600_000;

// Drop stored tool text-hashes for a host that asked not to be monitored,
// including its subdomains, and for a server flagged opted_out.
const OPTED_OUT_REMOTE = `remote_id IN (
  SELECT r.id FROM remotes r
  WHERE ${OPTOUT_HOST_SQL("r.host")}
) OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;
const PURGE_OPTED_OUT_CHANGES_SQL = `DELETE FROM tool_changes WHERE ${OPTED_OUT_REMOTE}`;
const PURGE_OPTED_OUT_SNAPSHOTS_SQL = `DELETE FROM tool_snapshots WHERE ${OPTED_OUT_REMOTE}`;
const PURGE_OPTED_OUT_TRANSITIONS_SQL = `DELETE FROM state_transitions WHERE ${OPTED_OUT_REMOTE}`;
const PURGE_OPTED_OUT_SECURITY_SQL = `DELETE FROM security_events WHERE ${OPTED_OUT_REMOTE}`;
const CLEAR_OPTED_OUT_SECURITY_SQL = `UPDATE remotes SET security_flags_json = NULL, security_checked_at = NULL
WHERE id IN (
  SELECT r.id FROM remotes r
  WHERE ${OPTOUT_HOST_SQL("r.host")}
) OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;
const CLEAR_OPTED_OUT_TOOLS_SQL = `UPDATE remotes SET tools_json = NULL, list_hash = NULL, tool_count = NULL, spec_version = NULL, tools_checked_at = NULL
WHERE id IN (
  SELECT r.id FROM remotes r
  WHERE ${OPTOUT_HOST_SQL("r.host")}
) OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;
const MAX_REMOTES_PER_SERVER = 5;

// Keep the newest TOOL_SNAPSHOTS_PER_REMOTE snapshots per remote. Older rows
// from a flapping list are deleted; other remotes are left alone.
export const PRUNE_TOOL_SNAPSHOTS_SQL = `DELETE FROM tool_snapshots WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY checked_at DESC, id DESC) AS rn
    FROM tool_snapshots
  ) WHERE rn > ?1
)`;

export const ROLLUP_SQL_LEGACY = `WITH c AS (
  SELECT remote_id, ok, latency_ms FROM checks WHERE checked_at >= ?1 AND checked_at < ?2
), lat AS (
  SELECT remote_id, latency_ms,
         ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY latency_ms) AS rn,
         COUNT(*) OVER (PARTITION BY remote_id) AS cnt
  FROM c WHERE ok = 1 AND latency_ms IS NOT NULL
), p50 AS (
  SELECT remote_id, latency_ms FROM lat WHERE rn = (cnt + 1) / 2
), totals AS (
  SELECT remote_id, COUNT(*) AS checks, SUM(ok) AS ok
  FROM c GROUP BY remote_id
)
INSERT OR REPLACE INTO daily (remote_id, day, checks, ok, p50_latency_ms)
SELECT totals.remote_id, ?3, totals.checks, totals.ok, p50.latency_ms
FROM totals LEFT JOIN p50 ON p50.remote_id = totals.remote_id`;

// Failure buckets from checks.ok / auth_hint / http_status (checks have no
// error_code column). Exclusive: timeout, then 5xx, then auth, then other.
export const ROLLUP_SQL = `WITH c AS (
  SELECT remote_id, ok, latency_ms, auth_hint, http_status FROM checks WHERE checked_at >= ?1 AND checked_at < ?2
), lat AS (
  SELECT remote_id, latency_ms,
         ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY latency_ms) AS rn,
         COUNT(*) OVER (PARTITION BY remote_id) AS cnt
  FROM c WHERE ok = 1 AND latency_ms IS NOT NULL
), p50 AS (
  SELECT remote_id, latency_ms FROM lat WHERE rn = (cnt + 1) / 2
), p95 AS (
  SELECT remote_id, latency_ms FROM lat WHERE rn = CASE WHEN cnt <= 1 THEN 1 ELSE (cnt * 95 + 99) / 100 END
), totals AS (
  SELECT c.remote_id, COUNT(*) AS checks, SUM(c.ok) AS ok,
    SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND (c.http_status IS NULL OR c.http_status < 500)
              AND (c.auth_hint = 'oauth_broken' OR c.http_status IN (401, 403)) THEN 1 ELSE 0 END) AS auth_fail,
    SUM(CASE WHEN c.ok = 0 AND c.auth_hint = 'timeout' THEN 1 ELSE 0 END) AS timeout,
    SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND c.http_status >= 500 THEN 1 ELSE 0 END) AS http_5xx,
    SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND (c.http_status IS NULL OR c.http_status < 500)
              AND c.auth_hint <> 'oauth_broken' AND (c.http_status IS NULL OR c.http_status NOT IN (401, 403)) THEN 1 ELSE 0 END) AS other_fail
  FROM c GROUP BY c.remote_id
)
INSERT OR REPLACE INTO daily (remote_id, day, checks, ok, p50_latency_ms, auth_fail, timeout, http_5xx, other_fail, p95_latency_ms)
SELECT totals.remote_id, ?3, totals.checks, totals.ok, p50.latency_ms,
       totals.auth_fail, totals.timeout, totals.http_5xx, totals.other_fail, p95.latency_ms
FROM totals
LEFT JOIN p50 ON p50.remote_id = totals.remote_id
LEFT JOIN p95 ON p95.remote_id = totals.remote_id`;

const dayStart = (ms) => Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate());
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const rfc3339 = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// Statements for the rollup of the last `days` complete UTC days (re-running
// is harmless: INSERT OR REPLACE), the prune, and the indexable recompute.
export function pruneChecksStatement(db, nowMs, archivedDays = null) {
  // Prune only complete UTC days strictly before this midnight boundary so a
  // 03:17 run cannot delete 01:00Z and leave 05:00Z of the same day.
  const cutoff = new Date(dayStart(nowMs) - CHECKS_RETENTION_DAYS * DAY_MS).toISOString();
  if (Array.isArray(archivedDays)) {
    // ARCHIVE_BUCKET is bound: prune a day only after that day's R2 object is verified.
    return db
      .prepare("DELETE FROM checks WHERE checked_at < ?1 AND substr(checked_at, 1, 10) IN (SELECT value FROM json_each(?2))")
      .bind(cutoff, JSON.stringify(archivedDays));
  }
  return db.prepare("DELETE FROM checks WHERE checked_at < ?1").bind(cutoff);
}

export function maintenanceStatements(db, nowMs, { days = 2, toolWatch = true, telemetry = true, trustSignals = false, archivedDays = null, pruneChecks = true } = {}) {
  const today = dayStart(nowMs);
  const statements = [];
  const rollupSql = telemetry ? ROLLUP_SQL : ROLLUP_SQL_LEGACY;
  for (let d = days; d >= 1; d--) {
    const start = today - d * DAY_MS;
    statements.push(
      db.prepare(rollupSql).bind(new Date(start).toISOString(), new Date(start + DAY_MS).toISOString(), isoDay(start)),
    );
  }
  if (pruneChecks) statements.push(pruneChecksStatement(db, nowMs, archivedDays));
  statements.push(
    db.prepare("DELETE FROM runs WHERE started_at < ?1").bind(new Date(nowMs - RUNS_RETENTION_DAYS * DAY_MS).toISOString()),
  );
  if (toolWatch) {
    statements.push(
      db.prepare(PRUNE_TOOL_SNAPSHOTS_SQL).bind(TOOL_SNAPSHOTS_PER_REMOTE),
      db.prepare(PURGE_OPTED_OUT_CHANGES_SQL),
      db.prepare(PURGE_OPTED_OUT_SNAPSHOTS_SQL),
      db.prepare(CLEAR_OPTED_OUT_TOOLS_SQL),
    );
  }
  if (telemetry) statements.push(db.prepare(PURGE_OPTED_OUT_TRANSITIONS_SQL));
  statements.push(db.prepare(INDEXABLE_SQL).bind(new Date(nowMs - INDEX_MIN_HISTORY_MS).toISOString()));
  return statements;
}

// Keep stored tiers inside the hourly probe budget. Excess tier 1 servers
// move to tier 2, then excess tier 2 servers move to tier 3.
export async function demoteExcessTiers(db) {
  const { results = [] } = await db
    .prepare(
      `SELECT s.name, s.tier, COUNT(r.id) AS remotes
       FROM servers s JOIN remotes r ON r.server_name = s.name
       WHERE s.removed_at IS NULL AND ${ACTIVE_REMOTE_SQL("r")}
       GROUP BY s.name, s.tier
       ORDER BY s.tier, s.name`,
    )
    .all();
  const kept = { 1: 0, 2: 0 };
  const updates = [];
  for (const row of results) {
    let tier = row.tier;
    const n = Number(row.remotes) || 0;
    if (tier === 1 && kept[1] + n > TIER1_REMOTE_CAP) tier = 2;
    if (tier === 2 && kept[2] + n > TIER2_REMOTE_CAP) tier = 3;
    if (tier === 1 || tier === 2) kept[tier] += n;
    if (tier !== row.tier) updates.push({ name: row.name, tier });
  }
  if (updates.length) {
    await db
      .prepare(`UPDATE servers SET tier = json_extract(u.value, '$.tier') FROM json_each(?1) AS u WHERE servers.name = json_extract(u.value, '$.name')`)
      .bind(JSON.stringify(updates))
      .run();
  }
  return updates.length;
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

export const INSERT_SERVERS_SQL = `INSERT OR IGNORE INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, added_at, meta_updated_at)
SELECT json_extract(value, '$.name'), json_extract(value, '$.slug'), json_extract(value, '$.title'),
       json_extract(value, '$.description'), json_extract(value, '$.publisher'), json_extract(value, '$.official'),
       json_extract(value, '$.vendor_keys'), json_extract(value, '$.version'), json_extract(value, '$.repository_url'),
       json_extract(value, '$.registry_updated_at'), json_extract(value, '$.tier'), json_extract(value, '$.added_at'),
       json_extract(value, '$.meta_updated_at')
FROM json_each(?1)`;

export function vendorKeysText(name, repositoryUrl) {
  const keys = officialVendorsOf(name, repositoryUrl);
  return keys.length ? `,${keys.join(",")},` : "";
}

// Metadata columns for one registry item, as stored in `servers`.
export function metadataOf(item) {
  const release = toListRelease(item);
  const publisher = publisherOf(release.name);
  const vendorKeys = vendorKeysText(release.name, serverOf(item).repository?.url);
  return {
    name: release.name,
    title: release.title,
    description: release.description,
    publisher: capText(publisher ? publisher.label : null),
    ...(release.repoOwnerMatch === false && { repoOwnerMatch: false }),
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
// Resumes from a stored cursor the next day if the pages run out. Endpoints an
// entry no longer lists are retired, and come back if they are listed again.
export async function syncRegistry(db, nowMs, { fetchPage } = {}) {
  const fetcher = fetchPage ?? ((query) => registryFetch("/servers", query));
  const [metaRows, serverRows, remoteRows] = await Promise.all([
    db.prepare("SELECT key, value FROM meta WHERE key IN ('sync_updated_since', 'sync_cursor')").all(),
    db.prepare("SELECT name, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, removed_at, meta_updated_at, tier FROM servers").all(),
    db.prepare(ENDPOINT_ROWS_SQL).all(),
  ]);
  const meta = Object.fromEntries((metaRows.results ?? []).map((r) => [r.key, r.value]));
  const tracked = new Map((serverRows.results ?? []).map((r) => [r.name, r]));
  const endpoints = createEndpointIndex(remoteRows.results ?? []);
  const updatedSince = meta.sync_updated_since || rfc3339(nowMs - 2 * DAY_MS);
  let cursor = meta.sync_cursor || undefined;

  const updates = [];
  const tierDemotions = [];
  const tierRestorations = [];
  const entries = [];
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
      // Tier 1 is the official monitoring tier. A server whose repository now
      // belongs to a different GitHub owner is no longer official, so it
      // loses tier 1 and takes the tier discovery would give it (2 or 3).
      if (current.tier === 1 && m.repoOwnerMatch === false) {
        const tier = tierFor(item, nowMs);
        tierDemotions.push({ name, tier: tier === 2 ? 2 : 3 });
      } else if (
        current.tier !== 1 && m.official === 1 && !m.deleted && m.repoOwnerMatch !== false
        && repoOwnerMismatch(name, current.repository_url)
      ) {
        // The stored repository belonged to a different owner and now matches
        // again, so an official server gets tier 1 eligibility back. The
        // capacity pass afterwards still enforces the tier 1 probe budget.
        tierRestorations.push({ name, tier: 1 });
      }
      if (isLatestEntry(item)) entries.push({ name, listed: serverOf(item).remotes, remotes: m.remotes, deleted: m.deleted });
    }
    const next = body?.metadata?.nextCursor;
    cursor = typeof next === "string" && next ? next : undefined;
    if (!cursor) {
      done = true;
      break;
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const plan = planEndpoints(endpoints, entries, MAX_TRACKED_REMOTES);
  const newRemotes = plan.add.map((r) => ({ server_name: r.name, url: r.url, transport: r.transport, host: hostOf(r.url), next_check_at: nowIso }));

  const statements = [];
  if (updates.length) statements.push(db.prepare(UPDATE_META_SQL).bind(JSON.stringify(updates)));
  if (tierDemotions.length) {
    statements.push(
      db.prepare(`UPDATE servers SET tier = json_extract(u.value, '$.tier') FROM json_each(?1) AS u WHERE servers.name = json_extract(u.value, '$.name') AND servers.tier = 1`)
        .bind(JSON.stringify(tierDemotions)),
    );
  }
  if (tierRestorations.length) {
    statements.push(
      db.prepare(`UPDATE servers SET tier = 1 FROM json_each(?1) AS u WHERE servers.name = json_extract(u.value, '$.name') AND servers.tier <> 1`)
        .bind(JSON.stringify(tierRestorations)),
    );
  }
  statements.push(...endpointStatements(db, plan, nowIso));
  // INSERT OR IGNORE: remotes already tracked (same server and URL) are untouched.
  if (newRemotes.length) statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify(newRemotes)));
  statements.push(
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_updated_since', ?1), ('sync_cursor', ?2), ('sync_last_run', ?3)")
      .bind(done ? rfc3339(nowMs) : updatedSince, done ? null : cursor ?? null, new Date(nowMs).toISOString()),
  );
  return { statements, pages, seen, updated: updates.length, remotesOffered: newRemotes.length, done };
}

// Only the latest version says which endpoints are current.
function isLatestEntry(item) {
  return item?._meta?.["io.modelcontextprotocol.registry/official"]?.isLatest !== false;
}

const DISCOVER_META_KEYS = [
  "discover_recent_since",
  "discover_recent_cursor",
  "discover_backfill_cursor",
  "discover_last_run",
  "discover_day",
  "discover_day_count",
];

function nextCursorOf(body) {
  const next = body?.metadata?.nextCursor;
  return typeof next === "string" && next ? next : undefined;
}

async function walkRegistryPages(fetcher, query, maxPages, startCursor) {
  const items = [];
  let cursor = startCursor || undefined;
  let pages = 0;
  let done = false;
  while (pages < maxPages) {
    const body = await fetcher({ ...query, cursor });
    pages++;
    if (!Array.isArray(body?.servers)) {
      throw new Error("registry page missing servers array");
    }
    for (const item of body.servers) items.push(item);
    cursor = nextCursorOf(body);
    if (!cursor) {
      done = true;
      break;
    }
  }
  return { items, pages, cursor, done };
}

function discoverySkip(item, nowMs) {
  const status = registryStatus(item);
  if (status === "deleted" || status === "deprecated") return true;
  const name = serverOf(item).name;
  if (!name || isTestOrTemplateName(name)) return true;
  const m = metadataOf(item);
  if (m.remotes.length === 0) return true;
  const tier = tierFor(item, nowMs);
  return tier !== 1 && tier !== 2 && tier !== 3;
}

// Two capped registry walks that insert newly seen servers. Unknown servers
// stay skipped by syncRegistry; this is the only path that adds them. The walk
// also refreshes the endpoints of servers already tracked: the daily sync only
// sees entries that changed, but the backfill passes over every entry, so it
// also retires endpoints that were replaced before retiring existed. It adds a
// URL to a tracked server only when that server has no endpoint left.
function reportDiscoveryPause(tracked, checkpoint, metrics) {
  console.warn(JSON.stringify({ event: "discovery_paused_for_usage_check", tracked, checkpoint, acknowledge: "DISCOVERY_ACK_LEVEL" }));
  try {
    metrics?.writeDataPoint({ blobs: ["discover", "paused"], doubles: [tracked, checkpoint], indexes: ["discover"] });
  } catch {
    // Metrics are best effort.
  }
}

export async function discoverServers(db, nowMs, { fetchPage, ownServerLookup, pinnedXAds, discoveryAckLevel = DISCOVERY_ACK_LEVEL, metrics } = {}) {
  // Stubbed registry pages leave the pinned server out unless a test enables it.
  const pinXAds = pinnedXAds ?? !fetchPage;
  const fetcher = fetchPage ?? ((query) => registryFetch("/servers", query));
  const [metaRows, serverRows, aliasRows, remoteRows] = await Promise.all([
    db.prepare(`SELECT key, value FROM meta WHERE key IN (${DISCOVER_META_KEYS.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...DISCOVER_META_KEYS).all(),
    db.prepare("SELECT name, slug, removed_at FROM servers").all(),
    db.prepare("SELECT old_slug FROM slug_aliases").all(),
    db.prepare(ENDPOINT_ROWS_SQL).all(),
  ]);
  const meta = Object.fromEntries((metaRows.results ?? []).map((r) => [r.key, r.value]));
  const trackedNames = new Set((serverRows.results ?? []).map((r) => r.name));
  const takenSlugs = new Set([
    ...(serverRows.results ?? []).map((r) => r.slug),
    ...(aliasRows.results ?? []).map((r) => r.old_slug),
  ]);
  const removedNames = new Set((serverRows.results ?? []).filter((r) => r.removed_at).map((r) => r.name));
  const endpoints = createEndpointIndex(remoteRows.results ?? []);
  let remoteTotal = endpoints.active;
  const acknowledged = discoveryAckLevel === 20000 || discoveryAckLevel === 30000 ? discoveryAckLevel : 0;
  const checkpoint = [20000, 30000].find((level) => level > acknowledged);
  const discoveryLimit = Math.min(MAX_TRACKED_REMOTES, checkpoint ?? MAX_TRACKED_REMOTES);
  if (checkpoint !== undefined && remoteTotal >= checkpoint && remoteTotal < MAX_TRACKED_REMOTES) {
    reportDiscoveryPause(remoteTotal, checkpoint, metrics);
    return { statements: [], pages: 0, recentPages: 0, backfillPages: 0, inserted: 0, remotesOffered: 0 };
  }
  const today = isoDay(nowMs);
  const alreadyToday = meta.discover_day === today ? Number(meta.discover_day_count) || 0 : 0;

  const statements = [];
  const nowIso = new Date(nowMs).toISOString();
  const tierRemotes = endpoints.tiers;
  let newServers = alreadyToday;
  const seenNames = new Set();
  // Older records can sit beyond the backfill cursor. Keep stubbed runs offline.
  const directNames = ownServerLookup ? [OWN_SERVER_NAME] : fetchPage ? [] : [
    OWN_SERVER_NAME, "com.stripe/mcp", "com.notion/mcp", "com.supabase/mcp",
    "com.vercel/vercel-mcp", "io.elevenlabs/mcp", "io.github.opus-pro/opusclip",
  ];
  for (const name of directNames) {
    if (newServers >= DISCOVERY_MAX_NEW_SERVERS_PER_DAY || remoteTotal >= discoveryLimit) break;
    if (trackedNames.has(name)) continue;
    try {
      const entry = ownServerLookup
        ? await ownServerLookup()
        : await registryFetch(`/servers/${encodeURIComponent(name)}/versions/latest`);
      const status = entry?._meta?.["io.modelcontextprotocol.registry/official"]?.status;
      if (entry && status !== "deleted" && status !== "deprecated") {
        const m = metadataOf(entry);
        const remotes = m.remotes.filter((r) => endpoints.canTrack(name, r.url));
        if (m.name === name && remotes.length > 0 && remoteTotal + remotes.length <= discoveryLimit) {
          const slug = assignSlugs([name], takenSlugs).get(name);
          let tier = tierFor(entry, nowMs) ?? 3;
          if (tier === 1 && tierRemotes[1] + remotes.length > TIER1_REMOTE_CAP) tier = 2;
          if (tier === 2 && tierRemotes[2] + remotes.length > TIER2_REMOTE_CAP) tier = 3;
          statements.push(db.prepare(INSERT_SERVERS_SQL).bind(JSON.stringify([{
            name, slug, title: m.title ?? null, description: m.description ?? null,
            publisher: m.publisher ?? null, official: m.official, vendor_keys: m.vendor_keys,
            version: m.version ?? null, repository_url: m.repository_url ?? null,
            registry_updated_at: m.registry_updated_at ?? null, tier, added_at: nowIso, meta_updated_at: nowIso,
          }])));
          statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify(remotes.map((r) => ({
            server_name: name, url: r.url, transport: r.transport, host: hostOf(r.url), next_check_at: nowIso,
          })))));
          seenNames.add(name);
          takenSlugs.add(slug);
          for (const r of remotes) endpoints.track(name, r.url);
          tierRemotes[tier] += remotes.length;
          newServers++;
          remoteTotal = endpoints.active;
        }
      }
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : null;
      console.warn(JSON.stringify({ event: "direct_discovery_failed", name, status }));
      if (status === 429) break;
    }
  }

  const recentSince = meta.discover_recent_since || rfc3339(nowMs - 2 * DAY_MS);
  const recent = await walkRegistryPages(
    fetcher,
    { version: "latest", limit: 100, updated_since: recentSince },
    DISCOVER_RECENT_MAX_PAGES,
    meta.discover_recent_cursor,
  );
  const backfill = await walkRegistryPages(
    fetcher,
    { version: "latest", limit: 100 },
    DISCOVER_BACKFILL_MAX_PAGES,
    meta.discover_backfill_cursor,
  );

  const entries = new Map();
  for (const item of [...recent.items, ...backfill.items]) {
    const name = serverOf(item).name;
    // A removed server is brought back by the daily sync, not here.
    if (!trackedNames.has(name) || removedNames.has(name) || entries.has(name) || !isLatestEntry(item)) continue;
    const m = metadataOf(item);
    entries.set(name, { name, listed: serverOf(item).remotes, remotes: m.remotes, deleted: m.deleted });
  }
  const plan = planEndpoints(endpoints, [...entries.values()], discoveryLimit, { onlyIfEmpty: true });
  remoteTotal = endpoints.active;

  const candidates = [];
  for (const item of [...recent.items, ...backfill.items]) {
    const name = serverOf(item).name;
    if (!name || seenNames.has(name) || trackedNames.has(name) || discoverySkip(item, nowMs)) continue;
    seenNames.add(name);
    const remotes = metadataOf(item).remotes.filter((r) => endpoints.canTrack(name, r.url));
    if (remotes.length === 0) continue;
    candidates.push({ item, name, tier: tierFor(item, nowMs), remotes, meta: metadataOf(item) });
  }
  candidates.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));

  const admitted = [];
  for (const c of candidates) {
    if (newServers >= DISCOVERY_MAX_NEW_SERVERS_PER_DAY) break;
    if (remoteTotal >= discoveryLimit) break;
    if (c.tier === 2 && remoteTotal >= DISCOVERY_REMOTE_CAP) continue;
    const pending = [];
    for (const r of c.remotes) {
      if (!endpoints.canTrack(c.name, r.url)) continue;
      if (remoteTotal + pending.length >= discoveryLimit) break;
      pending.push(r);
      endpoints.hold(c.name, r.url);
    }
    let tier = c.tier;
    if (tier === 1 && tierRemotes[1] + pending.length > TIER1_REMOTE_CAP) tier = 2;
    if (tier === 2 && tierRemotes[2] + pending.length > TIER2_REMOTE_CAP) tier = 3;
    const remotes = [];
    for (const r of pending) {
      if (tier === 2 && remoteTotal + remotes.length >= DISCOVERY_REMOTE_CAP) break;
      remotes.push(r);
    }
    if (remotes.length === 0) continue;
    remoteTotal += remotes.length;
    tierRemotes[tier] = (tierRemotes[tier] ?? 0) + remotes.length;
    admitted.push({ ...c, tier, remotes });
    newServers++;
  }

  const slugs = assignSlugs(admitted.map((c) => c.name), takenSlugs);
  for (const slug of slugs.values()) takenSlugs.add(slug);
  const servers = admitted.map((c) => ({
    name: c.name,
    slug: slugs.get(c.name),
    title: c.meta.title ?? null,
    description: c.meta.description ?? null,
    publisher: c.meta.publisher ?? null,
    official: c.meta.official,
    vendor_keys: c.meta.vendor_keys,
    version: c.meta.version ?? null,
    repository_url: c.meta.repository_url ?? null,
    registry_updated_at: c.meta.registry_updated_at ?? null,
    tier: c.tier,
    added_at: nowIso,
    meta_updated_at: nowIso,
  }));
  const pendingRemotes = admitted.flatMap((c) =>
    c.remotes.map((r) => ({ server_name: c.name, url: r.url, transport: r.transport, host: hostOf(r.url) })),
  );
  const newRemotes = pendingRemotes.map((r, i) => ({
    ...r,
    next_check_at: spreadNextCheckAt(nowMs, i, pendingRemotes.length),
  }));

  const addedRemotes = plan.add.map((r) => ({ server_name: r.name, url: r.url, transport: r.transport, host: hostOf(r.url), next_check_at: nowIso }));

  statements.push(...endpointStatements(db, plan, nowIso));
  if (addedRemotes.length) statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify(addedRemotes)));
  if (servers.length) statements.push(db.prepare(INSERT_SERVERS_SQL).bind(JSON.stringify(servers)));
  if (newRemotes.length) statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify(newRemotes)));
  // One manually pinned server, checked for uptime only. Exempt this single
  // entry from the daily general discovery limit so its first check is prompt.
  let pinnedInserted = 0;
  if (pinXAds && !trackedNames.has(PINNED_X_ADS.name)
      && endpoints.canTrack(PINNED_X_ADS.name, PINNED_X_ADS.url)
      && remoteTotal < discoveryLimit) {
    const slug = assignSlugs([PINNED_X_ADS.name], takenSlugs).get(PINNED_X_ADS.name);
    statements.push(db.prepare(INSERT_SERVERS_SQL).bind(JSON.stringify([{
      name: PINNED_X_ADS.name,
      slug,
      title: PINNED_X_ADS.title,
      description: PINNED_X_ADS.label,
      publisher: null,
      official: 0,
      vendor_keys: "",
      version: null,
      repository_url: null,
      registry_updated_at: null,
      tier: 3,
      added_at: nowIso,
      meta_updated_at: nowIso,
    }])));
    statements.push(db.prepare(INSERT_REMOTES_SQL).bind(JSON.stringify([{
      server_name: PINNED_X_ADS.name,
      url: PINNED_X_ADS.url,
      transport: "streamable-http",
      host: hostOf(PINNED_X_ADS.url),
      next_check_at: nowIso,
    }])));
    pinnedInserted = 1;
    remoteTotal++;
  }
  // Keep the backfill cursor when capacity left one of its servers out.
  const admittedNames = new Set(admitted.map((c) => c.name));
  const backfillNames = new Set(backfill.items.map((item) => serverOf(item).name));
  const backfillDropped = candidates.some(
    (c) => backfillNames.has(c.name) && !admittedNames.has(c.name)
      && c.remotes.some((r) => endpoints.canTrack(c.name, r.url)),
  );

  // Revisit this slice after the usage check so candidates left out are not lost.
  const paused = checkpoint !== undefined && remoteTotal >= checkpoint && remoteTotal < MAX_TRACKED_REMOTES;
  statements.push(
    db.prepare(
      `INSERT OR REPLACE INTO meta (key, value) VALUES
        ('discover_recent_since', ?1), ('discover_recent_cursor', ?2), ('discover_backfill_cursor', ?3),
        ('discover_last_run', ?4), ('discover_day', ?5), ('discover_day_count', ?6)`,
    ).bind(
      paused ? recentSince : recent.done ? rfc3339(nowMs) : recentSince,
      paused ? meta.discover_recent_cursor ?? null : recent.done ? null : recent.cursor ?? null,
      paused || backfillDropped ? meta.discover_backfill_cursor ?? null : backfill.done ? null : backfill.cursor ?? null,
      nowIso,
      today,
      String(newServers),
    ),
  );
  await db.batch(statements);
  if (paused) reportDiscoveryPause(remoteTotal, checkpoint, metrics);
  return {
    statements,
    pages: recent.pages + backfill.pages,
    recentPages: recent.pages,
    backfillPages: backfill.pages,
    inserted: newServers - alreadyToday + pinnedInserted,
    remotesOffered: newRemotes.length + addedRemotes.length,
  };
}

// Deterministic, uniform spread of first checks across the next 24 hours so a
// 1,000-server burst does not all fall due at once.
export function spreadNextCheckAt(nowMs, index, total) {
  const n = Math.max(1, total);
  const offset = Math.floor((Math.max(0, index) * DISCOVER_SPREAD_MS) / n);
  return new Date(nowMs + offset).toISOString();
}

export async function runDiscoverySlice(db, options = {}) {
  const nowMs = (options.now ?? (() => Date.now()))();
  try {
    const discover = await discoverServers(db, nowMs, options);
    return {
      discover: { pages: discover.pages, recentPages: discover.recentPages, backfillPages: discover.backfillPages, inserted: discover.inserted, remotesOffered: discover.remotesOffered },
      discoverError: null,
      statements: discover.statements.length,
    };
  } catch (err) {
    return {
      discover: null,
      discoverError: err instanceof Error ? err.message : String(err),
      statements: 0,
    };
  }
}

async function pruneSecurityEvents(db, bucket, nowMs) {
  const cutoff = new Date(dayStart(nowMs) - CHECKS_RETENTION_DAYS * DAY_MS).toISOString();
  if (!bucket) {
    await db.prepare("DELETE FROM security_events WHERE seen_at < ?1").bind(cutoff).run();
    return;
  }
  const archive = await archiveCompletedSecurityEvents(db, bucket, nowMs);
  if (archive.archived.length) {
    await db
      .prepare("DELETE FROM security_events WHERE seen_at < ?1 AND substr(seen_at, 1, 10) IN (SELECT value FROM json_each(?2))")
      .bind(cutoff, JSON.stringify(archive.archived))
      .run();
  }
}


// The incremental sync only sees servers the registry reports as updated, so a
// stored server whose repository owner differs from its namespace owner would
// keep its official badge and tier 1 until its upstream metadata changes.
// Re-check every stored row from its saved repository_url on each daily run.
export async function reclassifyStoredOwnerMismatches(db, nowMs) {
  const { results = [] } = await db
    .prepare(
      `SELECT s.name, s.repository_url, s.title, s.description, s.registry_updated_at, s.tier, s.official, s.vendor_keys,
              EXISTS (SELECT 1 FROM remotes r WHERE r.server_name = s.name AND ${ACTIVE_REMOTE_SQL("r")}) AS has_remotes
       FROM servers s
       WHERE s.name LIKE 'io.github.%' AND s.repository_url IS NOT NULL`,
    )
    .all();
  const updates = [];
  for (const row of results) {
    if (!repoOwnerMismatch(row.name, row.repository_url)) continue;
    let tier = row.tier;
    if (tier === 1) {
      const updated = Date.parse(row.registry_updated_at ?? "");
      const fresh = Number.isFinite(updated) && nowMs - updated <= TIER2_MAX_AGE_DAYS * 24 * 3600_000;
      const tier2 = row.has_remotes && fresh && row.repository_url && (row.title || row.description) && !isTestOrTemplateName(row.name);
      tier = tier2 ? 2 : 3;
    }
    if (row.official !== 0 || row.vendor_keys !== "" || tier !== row.tier) updates.push({ name: row.name, tier });
  }
  if (updates.length) {
    await db
      .prepare(`UPDATE servers SET official = 0, vendor_keys = '', tier = json_extract(u.value, '$.tier') FROM json_each(?1) AS u WHERE servers.name = json_extract(u.value, '$.name')`)
      .bind(JSON.stringify(updates))
      .run();
  }
  return updates.length;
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
  // Metadata first, so the indexable recompute sees it. Rollups and opt-out
  // purges commit before R2 archival so an archive timeout cannot starve them.
  const ready = await toolWatchReady(db);
  const telemetry = await permanentTelemetryReady(db);
  const trustSignals = await trustSignalsReady(db);
  const statements = [
    ...(sync?.statements ?? []),
    ...maintenanceStatements(db, nowMs, {
      toolWatch: ready.watch,
      telemetry: telemetry.rollup && telemetry.transitions,
      pruneChecks: false,
    }),
  ];
  await db.batch(statements);
  let shadowCleanupOk = !trustSignals;
  if (trustSignals) {
    try {
      await db.batch([db.prepare(PURGE_OPTED_OUT_SECURITY_SQL), db.prepare(CLEAR_OPTED_OUT_SECURITY_SQL)]);
      shadowCleanupOk = true;
    } catch (err) {
      console.error("mcp-status: shadow security cleanup failed:", err instanceof Error ? err.message : String(err));
    }
  }
  try {
    await cleanupNologin(db);
  } catch (err) {
    console.error("mcp-status: nologin cleanup failed:", err instanceof Error ? err.message : String(err));
  }
  let archive = { bound: false, archived: [], failed: [], keys: [] };
  try {
    archive = await archiveCompletedChecks(db, options.archiveBucket ?? null, nowMs);
  } catch (err) {
    console.error("mcp-status: archive failed:", err instanceof Error ? err.message : String(err));
    if (options.archiveBucket) archive = { bound: true, archived: [], failed: ["*"], keys: [] };
  }
  await pruneChecksStatement(db, nowMs, archive.bound ? archive.archived : null).run();
  if (trustSignals && shadowCleanupOk) {
    try {
      await pruneSecurityEvents(db, options.archiveBucket ?? null, nowMs);
    } catch (err) {
      console.error("mcp-status: security archive failed:", err instanceof Error ? err.message : String(err));
    }
  }
  await reclassifyStoredOwnerMismatches(db, nowMs);
  await demoteExcessTiers(db);
  return {
    sync: sync && { pages: sync.pages, seen: sync.seen, updated: sync.updated, remotesOffered: sync.remotesOffered, done: sync.done },
    syncError,
    archive: { bound: archive.bound, archived: archive.archived.length, failed: archive.failed.length },
    statements: statements.length + 1,
  };
}
