// The */5 cron: pick due remotes, probe them, advance each remote's state,
// and write status in one D1 batch. Tool snapshots and change rows go in a
// second batch so a failure there cannot roll back the status write.
//
// Budget per run: Workers Paid, MAX_PROBES_PER_RUN logical checks including
// canaries, at most 2 per host. Writes use json_each(?) so each statement
// has one bound parameter.

import { blockedReason, probeRemotes } from "../../lib/health.mjs";
import { toolWatchReady } from "./schema.mjs";
import { planToolWrite } from "./tool-watch.mjs";
import {
  BREAKER_FAILURE_RATIO,
  BREAKER_MIN_SAMPLE,
  CANDIDATE_POOL,
  MAX_PER_HOST_PER_RUN,
  MAX_PROBES_PER_RUN,
  OPTOUT_RECHECK_MS,
  PROBE_CONCURRENCY,
  PROBE_TIMEOUT_MS,
  STATUS_USER_AGENT,
} from "./config.mjs";
import { applyOutcome, classify, deferredUpdate, pickMutable } from "./state.mjs";

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

// True when host is an opted-out host or a subdomain of one.
export function isOptedOut(host, optouts) {
  const h = String(host || "").toLowerCase();
  for (const raw of optouts) {
    const o = String(raw || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (!o) continue;
    if (h === o || h.endsWith(`.${o}`)) return true;
  }
  return false;
}

export function parseCanaries(text) {
  return String(text ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s && blockedReason(s) === null)
    .slice(0, 3);
}

// candidates: due rows in priority order (tier, next_check_at). Returns
// { batch, optedOut, deferred }: batch respects the probe budget, the per-host
// cap and URL de-duplication; optedOut rows are re-queued without a probe;
// deferred rows stay due for the next run.
export function selectBatch(candidates, { optouts = [], budget = MAX_PROBES_PER_RUN, perHost = MAX_PER_HOST_PER_RUN } = {}) {
  const batch = [];
  const optedOut = [];
  const deferred = [];
  const perHostCount = new Map();
  const seenUrls = new Set();
  for (const row of candidates) {
    const host = (row.host || hostOf(row.url)).toLowerCase();
    if (isOptedOut(host, optouts)) {
      optedOut.push(row);
      continue;
    }
    const key = `${row.transport === "sse" ? "sse" : "streamable-http"} ${String(row.url).trim()}`;
    if (batch.length >= budget || seenUrls.has(key) || (perHostCount.get(host) ?? 0) >= perHost) {
      deferred.push(row);
      continue;
    }
    seenUrls.add(key);
    perHostCount.set(host, (perHostCount.get(host) ?? 0) + 1);
    batch.push(row);
  }
  return { batch, optedOut, deferred };
}

// True when the remote looked healthy before this probe: up or degraded with
// no failure streak. Only these remotes count toward the breaker ratio, so
// servers that are already failing (permanently dead hosts) can't trip it.
export function wasHealthy(remote) {
  return (remote?.state === "up" || remote?.state === "degraded") && (remote?.consecutive_failures ?? 0) === 0;
}

// True when the remote is already in a failure streak. Its failures are never
// deferred by the breaker, so it reaches "down" on its normal schedule instead
// of being re-queued every 5-10 minutes forever.
export function inFailureStreak(remote) {
  return (remote?.consecutive_failures ?? 0) > 0;
}

// True when this run looks like our own network problem: at least 30% of the
// probes of previously healthy remotes failed (with a minimum sample of such
// remotes), or most canaries failed. kinds and healthy are parallel arrays;
// when healthy is omitted every probe counts (for unit tests of the ratio).
export function breakerTripped(kinds, canaryKinds = [], healthy = null) {
  const probed = kinds.filter((k, i) => (k === "ok" || k === "fail" || k === "unexpected") && (!healthy || healthy[i]));
  const failed = probed.filter((k) => k === "fail").length;
  if (probed.length >= BREAKER_MIN_SAMPLE && failed / probed.length >= BREAKER_FAILURE_RATIO) {
    const of = healthy ? "previously healthy probes" : "probes";
    return { tripped: true, reason: `${failed} of ${probed.length} ${of} failed` };
  }
  if (canaryKinds.length > 0) {
    const canaryFails = canaryKinds.filter((k) => k === "fail").length;
    if (canaryFails * 2 > canaryKinds.length) {
      return { tripped: true, reason: `${canaryFails} of ${canaryKinds.length} canaries failed` };
    }
  }
  return { tripped: false, reason: null };
}

export const DUE_SQL = `SELECT r.*, s.tier AS tier
FROM remotes r JOIN servers s ON s.name = r.server_name
WHERE r.next_check_at <= ?1
  AND (r.backoff_until IS NULL OR r.backoff_until <= ?1)
  AND s.opted_out = 0 AND s.removed_at IS NULL
ORDER BY s.tier, r.next_check_at
LIMIT ?2`;

const TOOL_STATE_COLUMNS = ["spec_version", "tool_count", "list_hash", "tools_json", "tools_checked_at"];
export const TOOL_WRITE_CHUNK = 20;

const UPDATE_COLUMNS = [
  "state",
  "consecutive_failures",
  "consecutive_successes",
  "consecutive_unexpected",
  "first_failure_at",
  "first_checked_at",
  "last_checked_at",
  "last_ok_at",
  "last_state_change_at",
  "last_http_status",
  "last_latency_ms",
  "last_auth_hint",
  "recent_latencies",
  "next_check_at",
  "backoff_until",
];

function remotesUpdateSql(columns) {
  return `UPDATE remotes SET
${columns.map((c) => `  ${c} = json_extract(u.value, '$.${c}')`).join(",\n")}
FROM json_each(?1) AS u
WHERE remotes.id = json_extract(u.value, '$.id')`;
}

// Status columns only. Used when migration 0002 is not applied.
export const UPDATE_REMOTES_SQL = remotesUpdateSql(UPDATE_COLUMNS);
// One statement for status and tool columns, so a remote is written once.
export const UPDATE_REMOTES_WITH_TOOLS_SQL = remotesUpdateSql([...UPDATE_COLUMNS, ...TOOL_STATE_COLUMNS]);

export const INSERT_CHECKS_LEGACY_SQL = `INSERT OR IGNORE INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.checked_at'), json_extract(value, '$.auth_hint'),
       json_extract(value, '$.http_status'), json_extract(value, '$.latency_ms'), json_extract(value, '$.ok')
FROM json_each(?1)`;

export const INSERT_CHECKS_SQL = `INSERT OR IGNORE INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.checked_at'), json_extract(value, '$.auth_hint'),
       json_extract(value, '$.http_status'), json_extract(value, '$.latency_ms'), json_extract(value, '$.ok'),
       json_extract(value, '$.spec_version'), json_extract(value, '$.tool_count'), json_extract(value, '$.list_hash')
FROM json_each(?1)`;

export const INSERT_SNAPSHOTS_SQL = `INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'), json_extract(value, '$.checked_at'),
       json_extract(value, '$.spec_version'), json_extract(value, '$.tool_count'), json_extract(value, '$.list_hash'),
       json_extract(value, '$.tools_json')
FROM json_each(?1)`;

export const INSERT_CHANGES_SQL = `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, previous_hash, list_hash, previous_list_hash, tool_count, fields_json)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'), json_extract(value, '$.seen_at'),
       json_extract(value, '$.spec_version'), json_extract(value, '$.change_type'), json_extract(value, '$.tool_name'),
       json_extract(value, '$.tool_hash'), json_extract(value, '$.previous_hash'), json_extract(value, '$.list_hash'),
       json_extract(value, '$.previous_list_hash'), json_extract(value, '$.tool_count'), json_extract(value, '$.fields_json')
FROM json_each(?1)`;

function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Keep the previous tool columns when this check has no new list, so the
// merged UPDATE does not clear them.
function withToolColumns(update, remote, fresh) {
  const src = fresh ?? remote ?? {};
  return {
    ...update,
    spec_version: src.spec_version ?? null,
    tool_count: src.tool_count ?? null,
    list_hash: src.list_hash ?? null,
    tools_json: src.tools_json ?? null,
    tools_checked_at: src.tools_checked_at ?? null,
  };
}

export const INSERT_RUN_SQL = `INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited, breaker, note)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`;

// One scheduled run. db: a D1Database. Options for tests: now() (ms),
// rng(), canaries (URLs), probe (defaults to probeRemotes).
export async function runProbeCycle(db, options = {}) {
  const now = options.now ?? (() => Date.now());
  const rng = options.rng ?? Math.random;
  const probe = options.probe ?? probeRemotes;
  const canaries = options.canaries ?? [];
  const watchReady = (await toolWatchReady(db)).watch;
  const startedMs = now();
  const startedAt = new Date(startedMs).toISOString();

  const [{ results: candidates = [] }, { results: optoutRows = [] }] = await Promise.all([
    db.prepare(DUE_SQL).bind(startedAt, CANDIDATE_POOL).all(),
    db.prepare("SELECT host FROM optouts").all(),
  ]);
  const optouts = optoutRows.map((r) => r.host);
  const budget = Math.max(0, MAX_PROBES_PER_RUN - canaries.length);
  const { batch, optedOut } = selectBatch(candidates, { optouts, budget });

  const probeOptions = {
    userAgent: STATUS_USER_AGENT,
    cache: null, // D1 is the cache
    timeoutMs: PROBE_TIMEOUT_MS,
    concurrency: PROBE_CONCURRENCY,
    captureRetryAfter: true,
    now,
  };
  // probeRemotes de-duplicates by transport + URL, so a canary that is also a
  // tracked remote is left out to keep results aligned with the batch.
  const batchKeys = new Set(batch.map((r) => `${r.transport === "sse" ? "sse" : "streamable-http"} ${String(r.url).trim()}`));
  const canaryTargets = canaries.filter((url) => !batchKeys.has(`streamable-http ${url.trim()}`));
  const targets = [
    ...batch.map((r) => ({ url: String(r.url).trim(), type: r.transport, watchTools: true })),
    ...canaryTargets.map((url) => ({ url: url.trim(), type: "streamable-http", watchTools: false })),
  ];
  let results = [];
  if (targets.length > 0) {
    ({ results } = await probe(targets, { ...probeOptions, maxRemotes: targets.length }));
  }
  const remoteResults = results.slice(0, batch.length);
  const canaryKinds = results.slice(batch.length).map(classify);
  const kinds = remoteResults.map(classify);
  const breaker = breakerTripped(kinds, canaryKinds, batch.map(wasHealthy));

  const updates = [];
  const checks = [];
  const toolStates = [];
  const snapshots = [];
  const toolChanges = [];
  const counts = { probed: 0, ok: 0, failed: 0, rateLimited: 0 };
  const finishedMs = now();
  batch.forEach((remote, i) => {
    const result = remoteResults[i];
    const kind = kinds[i];
    if (kind !== "blocked") counts.probed++;
    if (kind === "ok" || kind === "unexpected") counts.ok++;
    if (kind === "fail") counts.failed++;
    if (kind === "rate_limited") counts.rateLimited++;
    if (!result) {
      // probeRemotes returned fewer results than asked (should not happen).
      updates.push(deferredUpdate(remote, { now: finishedMs, rng }));
      return;
    }
    if (breaker.tripped && kind === "fail" && !inFailureStreak(remote)) {
      // Our own problem, most likely: do not start a failure streak. Remotes
      // already in a streak are not deferred, or a few dead hosts would be
      // re-queued every 5-10 minutes and never reach "down".
      updates.push(deferredUpdate(remote, { now: finishedMs, rng }));
      return;
    }
    const { update, check } = applyOutcome(remote, result, { now: finishedMs, rng });
    updates.push(update);
    if (watchReady && check && result.toolSnapshot) {
      check.spec_version = result.toolSnapshot.specVersion ?? null;
      check.tool_count = result.toolSnapshot.toolCount ?? null;
      check.list_hash = result.toolSnapshot.listHash ?? null;
      const planned = planToolWrite(remote, result.toolSnapshot, check.checked_at);
      if (planned) {
        toolStates.push(planned.state);
        if (planned.snapshot) snapshots.push(planned.snapshot);
        toolChanges.push(...planned.changes);
      }
    }
    if (check) checks.push(check);
  });
  for (const remote of optedOut) {
    updates.push({ ...pickMutable(remote), next_check_at: new Date(finishedMs + OPTOUT_RECHECK_MS).toISOString() });
  }

  const remoteById = new Map([...batch, ...optedOut].map((remote) => [remote.id, remote]));
  const toolById = new Map(toolStates.map((state) => [state.id, state]));
  const remoteUpdates = watchReady
    ? updates.map((update) => withToolColumns(update, remoteById.get(update.id), toolById.get(update.id)))
    : updates;
  const statements = [];
  if (checks.length) {
    statements.push(db.prepare(watchReady ? INSERT_CHECKS_SQL : INSERT_CHECKS_LEGACY_SQL).bind(JSON.stringify(checks)));
  }
  if (remoteUpdates.length) {
    statements.push(db.prepare(watchReady ? UPDATE_REMOTES_WITH_TOOLS_SQL : UPDATE_REMOTES_SQL).bind(JSON.stringify(remoteUpdates)));
  }
  statements.push(
    db.prepare(INSERT_RUN_SQL).bind(
      startedAt,
      new Date(finishedMs).toISOString(),
      batch.length,
      counts.probed,
      counts.ok,
      counts.failed,
      counts.rateLimited,
      breaker.tripped ? 1 : 0,
      breaker.reason,
    ),
  );
  await db.batch(statements);

  const toolStatements = [];
  if (watchReady) {
    for (const part of chunks(snapshots, TOOL_WRITE_CHUNK)) {
      toolStatements.push(db.prepare(INSERT_SNAPSHOTS_SQL).bind(JSON.stringify(part)));
    }
    for (const part of chunks(toolChanges, TOOL_WRITE_CHUNK)) {
      toolStatements.push(db.prepare(INSERT_CHANGES_SQL).bind(JSON.stringify(part)));
    }
  }
  if (toolStatements.length) {
    try {
      await db.batch(toolStatements);
    } catch (err) {
      // Status is already stored. A tool-feed write must not undo it.
      console.error("mcp-status: tool-watch write failed:", err instanceof Error ? err.message : String(err));
    }
  }

  return {
    selected: batch.length,
    optedOut: optedOut.length,
    canaries: canaryTargets.length,
    fetches: targets.length,
    checksWritten: checks.length,
    updatesWritten: updates.length,
    breaker,
    ...counts,
  };
}
