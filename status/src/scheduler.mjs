// The probe cron: pick due remotes, probe them, advance each remote's state,
// and write status in one D1 batch. Tool snapshots and change rows go in a
// second batch so a failure there cannot roll back the status write.
//
// Budget per run: Workers Paid, MAX_PROBES_PER_RUN logical checks including
// canaries, at most 2 per host. Writes use json_each(?) so each statement
// has one bound parameter.

import { blockedReason, probeRemotes } from "../../lib/health.mjs";
import { isUptimeOnlyRemote } from "./pinned.mjs";
import { failureReason } from "./failure.mjs";
import { permanentTelemetryReady, toolWatchReady, trustSignalsReady } from "./schema.mjs";
import { cleanupNologin, nologinReady, writeNologin } from "./nologin-store.mjs";
import { planToolWrite } from "./tool-watch.mjs";
import { compactFlags, parseStoredFlags, reconcileTrustFlags, scanSilentDescDrift, storedFlagsJson } from "./trust-signals.mjs";
import {
  BREAKER_FAILURE_RATIO,
  NOLOGIN_COLLECT,
  NOLOGIN_TRIAL_ENDS_AT,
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

// Candidate rows omit tools_json so a 5,000-row due fetch cannot pull tool-list
// blobs into Worker memory. The selected batch loads tools_json afterwards.
export const DUE_SQL = `SELECT r.id, r.server_name, r.url, r.transport, r.host, r.state,
       r.consecutive_failures, r.consecutive_successes, r.consecutive_unexpected,
       r.first_failure_at, r.first_checked_at, r.last_checked_at, r.last_ok_at,
       r.last_state_change_at, r.last_http_status, r.last_latency_ms, r.last_auth_hint,
       r.recent_latencies, r.next_check_at, r.backoff_until, s.tier AS tier
FROM remotes r JOIN servers s ON s.name = r.server_name
WHERE r.next_check_at <= ?1
  AND (r.backoff_until IS NULL OR r.backoff_until <= ?1)
  AND s.opted_out = 0 AND s.removed_at IS NULL
ORDER BY CASE WHEN s.tier = 1 THEN 0 WHEN r.last_checked_at IS NULL THEN 1 ELSE s.tier END, r.next_check_at
LIMIT ?2`;

// D1 rejects a bound value or row over 2_000_000 bytes. Stay under that for
// every tool-list statement and for each batch of them.
export const TOOL_VALUE_BUDGET = 1_000_000;
export const TOOL_BATCH_BUDGET = 1_500_000;

export const LEASE_MS = 5 * 60 * 1000;

export const CLAIM_REMOTE_SQL = `UPDATE remotes SET next_check_at = ?
WHERE id = ? AND (next_check_at IS NULL OR next_check_at <= ?)`;

const STALE_GUARD_SQL = "id = ? AND (last_checked_at IS NULL OR last_checked_at < ?) AND next_check_at = ?";

// One remote, guarded by this run's start timestamp. Tool-list JSON stays out
// of the legacy statement so a pre-0002 schema still updates status.
export const UPDATE_REMOTES_SQL = `UPDATE remotes SET
  state = ?,
  consecutive_failures = CASE ?
    WHEN 'ok' THEN 0
    WHEN 'fail' THEN consecutive_failures + 1
    WHEN 'unexpected' THEN 0
    WHEN 'blocked' THEN 0
    ELSE consecutive_failures
  END,
  consecutive_successes = CASE ?
    WHEN 'ok' THEN consecutive_successes + 1
    WHEN 'fail' THEN 0
    WHEN 'unexpected' THEN 0
    WHEN 'blocked' THEN 0
    ELSE consecutive_successes
  END,
  consecutive_unexpected = ?,
  first_failure_at = ?,
  first_checked_at = ?,
  last_checked_at = ?,
  last_ok_at = ?,
  last_state_change_at = ?,
  last_http_status = ?,
  last_latency_ms = ?,
  last_auth_hint = ?,
  recent_latencies = ?,
  next_check_at = ?,
  backoff_until = ?
WHERE ${STALE_GUARD_SQL}`;

export const INSERT_CHECK_IF_APPLIED_LEGACY_SQL = `INSERT OR IGNORE INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok)
SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`;

export const INSERT_CHECK_IF_APPLIED_SQL = `INSERT OR IGNORE INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`;

export const UPDATE_TOOL_STATE_SQL = `UPDATE remotes SET
  spec_version = ?, tool_count = ?, list_hash = ?, tools_json = ?, tools_checked_at = ?
WHERE id = ? AND last_checked_at = ?`;

export const UPDATE_TOOL_READ_SQL = `UPDATE remotes SET tools_checked_at = ?
WHERE id = ? AND last_checked_at = ?`;

export const INSERT_SNAPSHOTS_SQL = `INSERT INTO tool_snapshots (remote_id, server_name, checked_at, spec_version, tool_count, list_hash, tools_json)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'), json_extract(value, '$.checked_at'),
       json_extract(value, '$.spec_version'), json_extract(value, '$.tool_count'), json_extract(value, '$.list_hash'),
       json_extract(value, '$.tools_json')
FROM json_each(?)
WHERE EXISTS (SELECT 1 FROM remotes WHERE id = ? AND last_checked_at = ?)`;

export const INSERT_STATE_TRANSITION_SQL = `INSERT OR IGNORE INTO state_transitions
  (remote_id, server_name, from_state, to_state, changed_at, failure_reason, http_status)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'),
       json_extract(value, '$.from_state'), json_extract(value, '$.to_state'),
       json_extract(value, '$.changed_at'), json_extract(value, '$.failure_reason'),
       json_extract(value, '$.http_status')
FROM json_each(?1)
WHERE EXISTS (
  SELECT 1 FROM remotes
  WHERE id = json_extract(value, '$.remote_id')
    AND last_checked_at = json_extract(value, '$.changed_at')
    AND state = json_extract(value, '$.to_state')
)`;

export const UPDATE_TRUST_SQL = `UPDATE remotes SET security_flags_json = ?, security_checked_at = ?
WHERE id = ? AND last_checked_at = ?`;

export const INSERT_SECURITY_EVENTS_SQL = `INSERT INTO security_events (remote_id, server_name, seen_at, rule_id, severity, list_hash)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'), json_extract(value, '$.seen_at'),
       json_extract(value, '$.rule_id'), json_extract(value, '$.severity'), json_extract(value, '$.list_hash')
FROM json_each(?)
WHERE EXISTS (SELECT 1 FROM remotes WHERE id = ? AND last_checked_at = ?)`;

export const INSERT_CHANGES_SQL = `INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, previous_hash, list_hash, previous_list_hash, tool_count, fields_json)
SELECT json_extract(value, '$.remote_id'), json_extract(value, '$.server_name'), json_extract(value, '$.seen_at'),
       json_extract(value, '$.spec_version'), json_extract(value, '$.change_type'), json_extract(value, '$.tool_name'),
       json_extract(value, '$.tool_hash'), json_extract(value, '$.previous_hash'), json_extract(value, '$.list_hash'),
       json_extract(value, '$.previous_list_hash'), json_extract(value, '$.tool_count'), json_extract(value, '$.fields_json')
FROM json_each(?)
WHERE EXISTS (SELECT 1 FROM remotes WHERE id = ? AND last_checked_at = ?)`;

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

// A list that cannot fit in one bound value becomes a small marker. The list
// hash is kept so a later check can still see that the list changed.
export function capToolJson(toolsJson, listHash, budget = TOOL_VALUE_BUDGET) {
  const text = typeof toolsJson === "string" ? toolsJson : JSON.stringify(toolsJson ?? null);
  if (byteLength(text) <= budget) return { json: text, skipped: false, bytes: byteLength(text) };
  return {
    json: JSON.stringify({ skipped: true, listHash: listHash ?? null }),
    skipped: true,
    bytes: byteLength(text),
  };
}

// Groups whose JSON text stays within budget. A single item is its own group
// even if it is large; callers cap items before grouping.
export function chunkByBytes(items, budget = TOOL_BATCH_BUDGET) {
  const groups = [];
  let current = [];
  for (const item of items) {
    if (current.length === 0) {
      current = [item];
      continue;
    }
    const next = [...current, item];
    if (byteLength(JSON.stringify(next)) > budget) {
      groups.push(current);
      current = [item];
    } else {
      current = next;
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

function fitRow(row, label, valueBudget, batchBudget) {
  const capped = capToolJson(row.tools_json, row.list_hash, valueBudget);
  row.tools_json = capped.json;
  // Quotes inside the list are escaped again when the row is bound, so check
  // the size of the value D1 actually receives.
  if (byteLength(JSON.stringify([row])) > batchBudget) {
    row.tools_json = JSON.stringify({ skipped: true, listHash: row.list_hash ?? null });
    console.error(`mcp-status: ${label} is ${capped.bytes} bytes; stored a skipped marker and list hash`);
    return;
  }
  if (capped.skipped) {
    console.error(`mcp-status: ${label} is ${capped.bytes} bytes; stored a skipped marker and list hash`);
  }
}

function shrinkToolPayloads(toolStates, snapshots, valueBudget, batchBudget) {
  for (const state of toolStates) fitRow(state, `tool list for remote ${state.id}`, valueBudget, batchBudget);
  for (const snap of snapshots) fitRow(snap, `tool snapshot for ${snap.server_name}`, valueBudget, batchBudget);
}

function groupToolWrites(toolStates, snapshots, toolChanges) {
  const map = new Map();
  const slot = (id) => {
    if (!map.has(id)) map.set(id, { id, state: null, snapshots: [], changes: [] });
    return map.get(id);
  };
  for (const state of toolStates) slot(state.id).state = state;
  for (const snap of snapshots) slot(snap.remote_id).snapshots.push(snap);
  for (const change of toolChanges) slot(change.remote_id).changes.push(change);
  return [...map.values()];
}

function previousTrustFlags(remote) {
  if (!remote?.security_checked_at) return null;
  return parseStoredFlags(remote.security_flags_json);
}

function statusBindValues(update) {
  const kind = update.counter_kind ?? "keep";
  return [
    update.state ?? null,
    kind,
    kind,
    update.consecutive_unexpected ?? 0,
    update.first_failure_at ?? null,
    update.first_checked_at ?? null,
    update.last_checked_at ?? null,
    update.last_ok_at ?? null,
    update.last_state_change_at ?? null,
    update.last_http_status ?? null,
    update.last_latency_ms ?? null,
    update.last_auth_hint ?? null,
    update.recent_latencies ?? "[]",
    update.next_check_at ?? null,
    update.backoff_until ?? null,
  ];
}

async function claimRemotes(db, remotes, leaseUntil, runStartedAt) {
  if (!remotes.length) return [];
  const results = await db.batch(
    remotes.map((remote) => db.prepare(CLAIM_REMOTE_SQL).bind(leaseUntil, remote.id, runStartedAt)),
  );
  return remotes.filter((_, i) => (results[i]?.meta?.changes ?? 0) === 1);
}

async function reloadClaimed(db, remotes, watchReady, trustReady = false) {
  if (!remotes.length) return remotes;
  const ids = JSON.stringify(remotes.map((remote) => remote.id));
  const toolCols = watchReady ? ", list_hash, tools_json, tools_checked_at" : "";
  const trustCols = trustReady ? ", security_flags_json, security_checked_at" : "";
  const { results = [] } = await db
    .prepare(
      `SELECT id, state, consecutive_failures, consecutive_successes, consecutive_unexpected,
              first_failure_at, first_checked_at, last_checked_at, last_ok_at, last_state_change_at,
              last_http_status, last_latency_ms, last_auth_hint, recent_latencies, next_check_at, backoff_until${toolCols}${trustCols}
       FROM remotes WHERE id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(ids)
    .all();
  const byId = new Map(results.map((row) => [row.id, row]));
  return remotes.map((remote) => ({ ...remote, ...(byId.get(remote.id) ?? {}) }));
}

function checkBindValues(check, watchReady) {
  const base = [check.remote_id, check.checked_at, check.auth_hint, check.http_status, check.latency_ms, check.ok];
  return watchReady ? [...base, check.spec_version ?? null, check.tool_count ?? null, check.list_hash ?? null] : base;
}

// Batch 1: each guarded status UPDATE is followed immediately by its check
// insert, which runs only when changes() = 1. The runs row closes the batch.
async function commitStatusBatch(db, { updates, checks, watchReady, runRow, transitions = [], transitionsReady = false }) {
  const checkById = new Map(checks.map((row) => [row.remote_id, row]));
  const statements = [];
  const updateIndexes = [];
  for (const update of updates) {
    updateIndexes.push(statements.length);
    statements.push(db.prepare(UPDATE_REMOTES_SQL).bind(...statusBindValues(update), update.id, update.run_started_at, update.lease_until));
    const check = checkById.get(update.id);
    if (check) {
      statements.push(
        db.prepare(watchReady ? INSERT_CHECK_IF_APPLIED_SQL : INSERT_CHECK_IF_APPLIED_LEGACY_SQL).bind(...checkBindValues(check, watchReady)),
      );
    }
  }
  // Same batch as the remotes UPDATE so a failed write cannot advance state
  // without recording the transition. EXISTS gates on the applied row.
  if (transitionsReady && transitions.length) {
    statements.push(db.prepare(INSERT_STATE_TRANSITION_SQL).bind(JSON.stringify(transitions)));
  }
  statements.push(db.prepare(INSERT_RUN_SQL).bind(...runRow));
  const results = await db.batch(statements);
  const applied = new Set();
  updateIndexes.forEach((index, i) => {
    if ((results[index]?.meta?.changes ?? 0) === 1) applied.add(updates[i].id);
  });
  return applied;
}

// Batch 2: tool hash/JSON and history rows commit together, and only while
// this run still owns last_checked_at.
async function writeTrustSignals(db, rows, runStartedAt) {
  for (const row of rows) {
    const statements = [
      db.prepare(UPDATE_TRUST_SQL).bind(row.flags_json, row.checked_at, row.id, runStartedAt),
    ];
    if (row.events.length) {
      statements.push(db.prepare(INSERT_SECURITY_EVENTS_SQL).bind(JSON.stringify(row.events), row.id, runStartedAt));
    }
    try {
      await db.batch(statements);
    } catch (err) {
      console.error("mcp-status: trust-signal write failed:", err instanceof Error ? err.message : String(err));
    }
  }
}

async function writeToolFeeds(db, servers, runStartedAt, readTimes = []) {
  const readById = new Map(readTimes.map((row) => [row.id, row.tools_checked_at]));
  for (const server of servers) {
    const statements = [];
    if (server.state) {
      statements.push(
        db.prepare(UPDATE_TOOL_STATE_SQL).bind(
          server.state.spec_version ?? null,
          server.state.tool_count ?? null,
          server.state.list_hash ?? null,
          server.state.tools_json ?? null,
          server.state.tools_checked_at ?? null,
          server.id,
          runStartedAt,
        ),
      );
    } else if (readById.has(server.id)) {
      statements.push(db.prepare(UPDATE_TOOL_READ_SQL).bind(readById.get(server.id), server.id, runStartedAt));
    }
    if (server.changes.length) {
      statements.push(db.prepare(INSERT_CHANGES_SQL).bind(JSON.stringify(server.changes), server.id, runStartedAt));
    }
    if (server.snapshots.length) {
      statements.push(db.prepare(INSERT_SNAPSHOTS_SQL).bind(JSON.stringify(server.snapshots), server.id, runStartedAt));
    }
    if (!statements.length) continue;
    try {
      await db.batch(statements);
    } catch (err) {
      // Status is already stored. Hash and JSON stay at the previous values
      // when this batch rolls back, so the next check emits the event again.
      console.error("mcp-status: tool-watch write failed:", err instanceof Error ? err.message : String(err));
    }
  }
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
  const transitionsReady = (await permanentTelemetryReady(db)).transitions;
  const trustReady = await trustSignalsReady(db);
  const startedMs = now();
  const startedAt = new Date(startedMs).toISOString();
  const runStartedAt = startedAt;

  const [{ results: candidates = [] }, { results: optoutRows = [] }] = await Promise.all([
    db.prepare(DUE_SQL).bind(startedAt, CANDIDATE_POOL).all(),
    db.prepare("SELECT host FROM optouts").all(),
  ]);
  const optouts = optoutRows.map((r) => r.host);
  const budget = Math.max(0, MAX_PROBES_PER_RUN - canaries.length);
  const selected = selectBatch(candidates, { optouts, budget });
  const leaseUntil = new Date(startedMs + LEASE_MS).toISOString();
  // Claim before any probe so an overlapping run cannot select the same due
  // remote. A crashed Worker drops the lease after LEASE_MS.
  const claimed = await claimRemotes(db, selected.batch, leaseUntil, runStartedAt);
  const claimedOptOut = await claimRemotes(db, selected.optedOut, leaseUntil, runStartedAt);
  const batch = await reloadClaimed(db, claimed, watchReady, trustReady);
  const optedOut = claimedOptOut;

  const probeOptions = {
    userAgent: STATUS_USER_AGENT,
    cache: null, // D1 is the cache
    timeoutMs: PROBE_TIMEOUT_MS,
    concurrency: PROBE_CONCURRENCY,
    captureRetryAfter: true,
    now,
    optouts,
  };
  // probeRemotes de-duplicates by transport + URL, so a canary that is also a
  // tracked remote is left out to keep results aligned with the batch.
  const batchKeys = new Set(batch.map((r) => `${r.transport === "sse" ? "sse" : "streamable-http"} ${String(r.url).trim()}`));
  const canaryTargets = canaries.filter((url) => !batchKeys.has(`streamable-http ${url.trim()}`));
  const targets = [
    ...batch.map((r) => ({ url: String(r.url).trim(), type: r.transport, watchTools: !isUptimeOnlyRemote(r) })),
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
  const transitions = [];
  const toolStates = [];
  const snapshots = [];
  const toolChanges = [];
  const toolReads = [];
  const trustRows = [];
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
      updates.push({ ...deferredUpdate(remote, { now: finishedMs, rng }), run_started_at: runStartedAt, lease_until: leaseUntil, counter_kind: "keep" });
      return;
    }
    if (breaker.tripped && kind === "fail" && !inFailureStreak(remote)) {
      // Our own problem, most likely: do not start a failure streak. Remotes
      // already in a streak are not deferred, or a few dead hosts would be
      // re-queued every 5-10 minutes and never reach "down".
      updates.push({ ...deferredUpdate(remote, { now: finishedMs, rng }), run_started_at: runStartedAt, lease_until: leaseUntil, counter_kind: "keep" });
      return;
    }
    const { update, check } = applyOutcome(remote, result, { now: startedMs, rng });
    update.run_started_at = runStartedAt;
    update.lease_until = leaseUntil;
    update.counter_kind = kind;
    const prevState = remote.state || "unknown";
    if (transitionsReady && update.state !== prevState) {
      transitions.push({
        remote_id: remote.id,
        server_name: remote.server_name,
        from_state: prevState,
        to_state: update.state,
        changed_at: update.last_checked_at,
        failure_reason: failureReason(
          { last_auth_hint: update.last_auth_hint, last_http_status: update.last_http_status },
          update.state,
        ),
        http_status: update.last_http_status ?? null,
      });
    }
    if (watchReady) {
      update.tools_checked_at =
        check && result.toolSnapshot?.listHash ? check.checked_at : (remote.tools_checked_at ?? null);
    }
    updates.push(update);
    let plannedChanges = [];
    if (watchReady && check && result.toolSnapshot) {
      check.spec_version = result.toolSnapshot.specVersion ?? null;
      check.tool_count = result.toolSnapshot.toolCount ?? null;
      check.list_hash = result.toolSnapshot.listHash ?? null;
      if (result.toolSnapshot.listHash) toolReads.push({ id: remote.id, tools_checked_at: check.checked_at });
      const planned = planToolWrite(remote, result.toolSnapshot, check.checked_at);
      if (planned) {
        toolStates.push(planned.state);
        if (planned.snapshot) snapshots.push(planned.snapshot);
        toolChanges.push(...planned.changes);
        plannedChanges = planned.changes;
      }
    }
    if (trustReady && check && Array.isArray(result.trustFlags)) {
      const observed = compactFlags([...result.trustFlags, ...scanSilentDescDrift(plannedChanges)]);
      const previous = previousTrustFlags(remote);
      const answered = typeof result.httpStatus === "number" && result.httpStatus >= 200 && result.httpStatus < 500;
      const oauthChecked = result.trustMeta?.oauthChecked ?? answered;
      const oauthPkceChecked = result.trustMeta?.oauthPkceChecked ?? oauthChecked;
      const toolsChecked = result.trustMeta?.toolsChecked ?? Boolean(result.toolSnapshot);
      const { flags, fresh } = reconcileTrustFlags(previous, observed, { answered, oauthChecked, oauthPkceChecked, toolsChecked });
      trustRows.push({
        id: remote.id,
        server_name: remote.server_name,
        checked_at: check.checked_at,
        flags_json: storedFlagsJson(flags),
        events: fresh.map((flag) => ({
          remote_id: remote.id,
          server_name: remote.server_name,
          seen_at: check.checked_at,
          rule_id: flag.rule_id,
          severity: flag.severity,
          list_hash: result.toolSnapshot?.listHash ?? remote.list_hash ?? null,
        })),
      });
    }
    if (check) checks.push(check);
  });
  for (const remote of optedOut) {
    updates.push({
      ...pickMutable(remote),
      next_check_at: new Date(finishedMs + OPTOUT_RECHECK_MS).toISOString(),
      run_started_at: runStartedAt,
      lease_until: leaseUntil,
      counter_kind: "keep",
    });
  }

  const finishedAt = new Date(finishedMs).toISOString();
  const valueBudget = options.toolValueBudget ?? TOOL_VALUE_BUDGET;
  if (watchReady) shrinkToolPayloads(toolStates, snapshots, valueBudget, options.toolBatchBudget ?? TOOL_BATCH_BUDGET);
  // Batch 1 commits status, checks, and the run row together. A stale or tied
  // UPDATE reports 0 changes, so its check insert is skipped by changes() = 1.
  const applied = await commitStatusBatch(db, {
    updates,
    checks,
    watchReady,
    transitions,
    transitionsReady,
    runRow: [
      startedAt,
      finishedAt,
      batch.length,
      counts.probed,
      counts.ok,
      counts.failed,
      counts.rateLimited,
      breaker.tripped ? 1 : 0,
      breaker.reason,
    ],
  });
  const freshChecks = checks.filter((row) => applied.has(row.remote_id));
  const freshToolStates = toolStates.filter((row) => applied.has(row.id));
  const freshSnapshots = snapshots.filter((row) => applied.has(row.remote_id));
  const freshChanges = toolChanges.filter((row) => applied.has(row.remote_id));
  const freshReads = toolReads.filter((row) => applied.has(row.id));
  const freshTrust = trustRows.filter((row) => applied.has(row.id));

  if (watchReady) {
    const servers = groupToolWrites(freshToolStates, freshSnapshots, freshChanges);
    for (const read of freshReads) {
      if (!servers.some((server) => server.id === read.id)) servers.push({ id: read.id, state: null, snapshots: [], changes: [] });
    }
    await writeToolFeeds(db, servers, runStartedAt, freshReads);
  }
  if (trustReady && freshTrust.length) await writeTrustSignals(db, freshTrust, runStartedAt);
  try {
    if (await nologinReady(db)) {
      try {
        if ((options.nologinCollect ?? NOLOGIN_COLLECT) && finishedMs <= Date.parse(NOLOGIN_TRIAL_ENDS_AT)) {
          await writeNologin(db, batch, remoteResults, applied, startedAt);
        }
      } finally {
        await cleanupNologin(db);
      }
    } else {
      console.log("mcp-status: nologin private table missing; skipping nologin collection");
    }
  } catch (err) {
    console.error("mcp-status: nologin write failed: " + String(err?.message ?? err));
  }

  return {
    selected: batch.length,
    optedOut: optedOut.length,
    canaries: canaryTargets.length,
    fetches: targets.length,
    checksWritten: freshChecks.length,
    updatesWritten: applied.size,
    breaker,
    ...counts,
  };
}
