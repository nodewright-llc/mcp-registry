// Which stored endpoints are still current, and who may track a URL.
//
// Rows in `remotes` are never deleted, so their history stays. An endpoint the
// publisher no longer lists is retired by setting next_check_at to RETIRED_AT.
// next_check_at is the scheduler key, so a retired row is never due, and a
// probe that already claimed the row cannot write over it (its UPDATE needs its
// own lease time). If the URL is listed again, the row goes back in the queue.

import { remoteDedupKey } from "./pinned.mjs";

export const RETIRED_AT = "9999-12-31T23:59:59.999Z";

// "<>" and not "<", so SQLite does not pick the next_check_at index for it.
export const ACTIVE_REMOTE_SQL = (alias) => `${alias}.next_check_at <> '${RETIRED_AT}'`;

// The old HTTP+SSE transport, or a URL whose path ends in /sse. When a server
// also lists another endpoint, this one is secondary. The JS and SQL forms must
// stay the same: the pages use the first, the counters and summary.json the second.
export function isLegacyEndpoint(remote) {
  const path = String(remote?.url ?? "").split("?")[0].replace(/\/+$/, "").toLowerCase();
  return remote?.transport === "sse" || path.endsWith("/sse");
}

export const LEGACY_ENDPOINT_SQL = (alias) =>
  `(${alias}.transport = 'sse' OR lower(rtrim(substr(${alias}.url, 1, instr(${alias}.url || '?', '?') - 1), '/')) LIKE '%/sse')`;

// Every endpoint with what is needed to decide whether it still counts.
export const ENDPOINT_ROWS_SQL = `SELECT r.id, r.server_name, r.url, r.next_check_at, s.tier, s.removed_at
FROM remotes r JOIN servers s ON s.name = r.server_name`;

export const RETIRE_REMOTES_SQL = `UPDATE remotes SET next_check_at = '${RETIRED_AT}'
WHERE id IN (SELECT value FROM json_each(?1))`;

// Old failure counts are cleared so one new failure is not read as a long outage.
export const RESTORE_REMOTES_SQL = `UPDATE remotes SET next_check_at = ?2,
  consecutive_failures = 0, consecutive_successes = 0, consecutive_unexpected = 0, first_failure_at = NULL
WHERE next_check_at = '${RETIRED_AT}' AND id IN (SELECT value FROM json_each(?1))`;

// The registry verifies namespaces by domain or GitHub account, so com.acme/*
// speaks for acme.com and its subdomains, and io.github.acme/* for acme.github.io.
export function namespaceOwnsUrl(name, url) {
  const labels = String(name ?? "").split("/")[0].toLowerCase().split(".");
  if (labels.length < 2 || labels.some((label) => !label)) return false;
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (labels[0] === "io" && labels[1] === "github") {
    return labels.length === 3 && host === `${labels[2]}.github.io`;
  }
  const domain = labels.reverse().join(".");
  return host === domain || host.endsWith(`.${domain}`);
}

// In-memory view of the stored endpoints for one sync or discovery run.
// Removed servers and retired rows hold no URL and use no budget.
export function createEndpointIndex(rows) {
  const holders = new Map(); // dedup key -> server names that track it now
  const byServer = new Map();
  const tiers = { 1: 0, 2: 0, 3: 0 };
  let active = 0;

  const hold = (name, url) => {
    const key = remoteDedupKey(url);
    if (!holders.has(key)) holders.set(key, new Set());
    holders.get(key).add(name);
  };
  const release = (name, url) => holders.get(remoteDedupKey(url))?.delete(name);
  // Turns one stored row on or off, keeping the URL holders and counts in step.
  const setActive = (row, on) => {
    if (on) hold(row.server_name, row.url);
    else release(row.server_name, row.url);
    if (row.active === on) return;
    row.active = on;
    active += on ? 1 : -1;
    tiers[row.tier] += on ? 1 : -1;
  };

  for (const stored of rows) {
    const row = { ...stored, retired: stored.next_check_at === RETIRED_AT, active: false };
    if (!byServer.has(row.server_name)) byServer.set(row.server_name, []);
    byServer.get(row.server_name).push(row);
    if (!row.retired && !row.removed_at) setActive(row, true);
  }

  // One server per URL, except that the namespace that owns the host is never
  // kept out by another server that listed the URL first.
  const canTrack = (name, url) => {
    const names = holders.get(remoteDedupKey(url));
    if (!names?.size) return true;
    if (names.has(name) || !namespaceOwnsUrl(name, url)) return false;
    return ![...names].some((other) => namespaceOwnsUrl(other, url));
  };

  // The server was deleted from the registry: its URLs no longer block others.
  const releaseServer = (name) => {
    for (const row of byServer.get(name) ?? []) setActive(row, false);
  };

  // Retires a server's stored rows that its registry entry no longer lists.
  // `listed` is the raw registry list, not the capped list of trackable URLs.
  const retireUnlisted = (name, listed) => {
    const keys = new Set((Array.isArray(listed) ? listed : []).filter((r) => typeof r?.url === "string").map((r) => remoteDedupKey(r.url)));
    const current = (byServer.get(name) ?? []).filter((row) => !row.retired);
    const gone = current.filter((row) => !keys.has(remoteDedupKey(row.url)));
    for (const row of gone) {
      setActive(row, false);
      row.retired = true;
    }
    // A server that was removed and is listed again holds its URLs again.
    for (const row of current) if (!row.retired) setActive(row, true);
    return gone.map((row) => row.id);
  };

  const hasActive = (name) => (byServer.get(name) ?? []).some((row) => row.active);

  const retiredRow = (name, url) => {
    const key = remoteDedupKey(url);
    return (byServer.get(name) ?? []).find((row) => row.retired && remoteDedupKey(row.url) === key) ?? null;
  };

  // Starts tracking a URL, on its retired row when it has one.
  const track = (name, url, row = null) => {
    if (row) {
      row.retired = false;
      setActive(row, true);
      return;
    }
    hold(name, url);
    active++;
  };

  return {
    get active() {
      return active;
    },
    tiers,
    canTrack,
    hasActive,
    hold,
    releaseServer,
    retireUnlisted,
    retiredRow,
    track,
  };
}

// Compares registry entries with the stored endpoints of tracked servers.
// entries: [{ name, listed, remotes, deleted }]; remotes is the trackable subset.
// Everything is released first, so the order of entries does not matter.
// Returns row ids to retire and restore, and new { name, url, transport } rows.
// With onlyIfEmpty, new rows are added only for servers left with no endpoint.
export function planEndpoints(index, entries, limit, { onlyIfEmpty = false } = {}) {
  const retire = [];
  const restore = [];
  const add = [];
  for (const entry of entries) {
    if (entry.deleted) index.releaseServer(entry.name);
    else retire.push(...index.retireUnlisted(entry.name, entry.listed));
  }
  for (const entry of entries) {
    if (entry.deleted) continue;
    const mayAdd = !onlyIfEmpty || !index.hasActive(entry.name);
    for (const r of entry.remotes) {
      if (index.active >= limit) break;
      if (!index.canTrack(entry.name, r.url)) continue;
      const row = index.retiredRow(entry.name, r.url);
      if (!row && !mayAdd) continue;
      index.track(entry.name, r.url, row);
      if (row) restore.push(row.id);
      else add.push({ name: entry.name, url: r.url, transport: r.transport });
    }
  }
  return { retire, restore, add };
}

export function endpointStatements(db, { retire, restore }, nowIso) {
  const statements = [];
  if (retire.length) statements.push(db.prepare(RETIRE_REMOTES_SQL).bind(JSON.stringify(retire)));
  if (restore.length) statements.push(db.prepare(RESTORE_REMOTES_SQL).bind(JSON.stringify(restore), nowIso));
  return statements;
}
