// Honest status: classify one probe result and advance one remote's state.
// Pure functions with an injected clock and random source, so every rule is
// unit-tested without network or D1.
//
// Rules (spec §3 and §5):
// - ok: open (2xx), oauth or auth_required (401/403). The endpoint answered.
// - fail: timeout, unreachable, or HTTP 5xx. Only fails move toward "down".
// - rate_limited: HTTP 429. Backs off (Retry-After, at least 1 h), leaves the
//   state and counters unchanged, and is not logged as a check.
// - unexpected: redirect or any other 4xx (400/404/405/406...). The host
//   answered, so it is never "down"; 3 in a row show "degraded".
// - blocked: the SSRF guard refused the URL. No request was made.
// - down needs >= 3 consecutive failures spanning >= 15 minutes; the scheduler
//   queues a confirmation re-check 5-10 min after the 2nd failure.
// - up needs 2 consecutive oks (1 when the state was unknown or blocked).

import {
  BLOCKED_RECHECK_MS,
  CONFIRM_MAX_MS,
  CONFIRM_MIN_MS,
  DOWN_MIN_FAILURES,
  DOWN_MIN_SPAN_MS,
  FORBIDDEN_BACKOFF_MS,
  JITTER,
  RATE_LIMIT_MIN_BACKOFF_MS,
  RECENT_LATENCIES,
  RECOVER_MIN_SUCCESSES,
  SLOW_P50_MS,
  STALE_FACTOR,
  TIER_INTERVAL_MS,
  UNEXPECTED_DEGRADED_AFTER,
  TIER_LABEL,
} from "./config.mjs";
import { isLegacyEndpoint } from "./endpoints.mjs";

export function classify(result) {
  const hint = result?.authHint;
  const status = result?.httpStatus;
  if (hint === "blocked") return "blocked";
  if (hint === "open" || hint === "oauth" || hint === "auth_required" || hint === "oauth_broken") return "ok";
  if (hint === "timeout" || hint === "unreachable" || hint === "ssl_error" || hint === "ssl_expired" || hint === "dns_error") return "fail";
  if (hint === "mcp_error") return "unexpected";
  if (status === 429) return "rate_limited";
  if (typeof status === "number" && status >= 500) return "fail";
  // redirect, 400, 404, 405, 406, other 4xx, 1xx: it answered.
  return "unexpected";
}

export function intervalFor(tier) {
  return TIER_INTERVAL_MS[tier] ?? TIER_INTERVAL_MS[3];
}

export function jittered(ms, rng = Math.random) {
  return Math.round(ms * (1 - JITTER + 2 * JITTER * rng()));
}

export function median(values) {
  const list = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (list.length === 0) return null;
  return list[Math.floor((list.length - 1) / 2)];
}

function parseRecent(text) {
  if (Array.isArray(text)) return text;
  try {
    const parsed = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "number") : [];
  } catch {
    return [];
  }
}

const iso = (ms) => new Date(ms).toISOString();

// remote: a remotes row (snake_case columns, as read from D1) plus tier.
// result: one probeRemotes() result. Returns { kind, update, check }:
// update is the full set of mutable remote columns; check is the checks row to
// insert, or null (429s and blocked URLs are not logged).
export function applyOutcome(remote, result, { now, rng = Math.random } = {}) {
  const nowMs = typeof now === "number" ? now : Date.now();
  const at = iso(nowMs);
  const kind = classify(result);
  const interval = intervalFor(remote.tier);
  const prev = remote.state || "unknown";
  const u = {
    id: remote.id,
    state: prev,
    consecutive_failures: remote.consecutive_failures ?? 0,
    consecutive_successes: remote.consecutive_successes ?? 0,
    consecutive_unexpected: remote.consecutive_unexpected ?? 0,
    first_failure_at: remote.first_failure_at ?? null,
    first_checked_at: remote.first_checked_at ?? null,
    last_checked_at: remote.last_checked_at ?? null,
    last_ok_at: remote.last_ok_at ?? null,
    last_state_change_at: remote.last_state_change_at ?? null,
    last_http_status: remote.last_http_status ?? null,
    last_latency_ms: remote.last_latency_ms ?? null,
    last_auth_hint: remote.last_auth_hint ?? null,
    recent_latencies: parseRecent(remote.recent_latencies),
    next_check_at: iso(nowMs + jittered(interval, rng)),
    backoff_until: null,
  };
  const httpStatus = typeof result?.httpStatus === "number" ? result.httpStatus : null;
  const latency = typeof result?.latencyMs === "number" ? result.latencyMs : null;
  let check = null;

  const markChecked = () => {
    u.last_checked_at = at;
    u.first_checked_at = u.first_checked_at ?? at;
    u.last_http_status = httpStatus;
    u.last_latency_ms = latency;
    u.last_auth_hint = result?.authHint ?? null;
  };
  const pushLatency = () => {
    if (latency !== null) u.recent_latencies = [...u.recent_latencies, latency].slice(-RECENT_LATENCIES);
  };

  switch (kind) {
    case "blocked": {
      u.state = "blocked";
      u.consecutive_failures = 0;
      u.consecutive_successes = 0;
      u.consecutive_unexpected = 0;
      u.first_failure_at = null;
      u.last_checked_at = at;
      u.last_auth_hint = "blocked";
      u.last_http_status = null;
      u.last_latency_ms = null;
      u.next_check_at = iso(nowMs + BLOCKED_RECHECK_MS);
      break;
    }
    case "rate_limited": {
      // State and counters unchanged; not logged; not counted against uptime.
      const retryMs = typeof result?.retryAfterSeconds === "number" ? result.retryAfterSeconds * 1000 : 0;
      const until = nowMs + Math.max(RATE_LIMIT_MIN_BACKOFF_MS, retryMs);
      u.last_checked_at = at;
      u.last_http_status = 429;
      u.last_auth_hint = result?.authHint ?? "http_error";
      u.backoff_until = iso(until);
      u.next_check_at = iso(until);
      break;
    }
    case "ok": {
      markChecked();
      pushLatency();
      u.consecutive_successes += 1;
      u.consecutive_failures = 0;
      u.consecutive_unexpected = 0;
      u.first_failure_at = null;
      u.last_ok_at = at;
      const needed = prev === "unknown" || prev === "blocked" || prev === "up" ? 1 : RECOVER_MIN_SUCCESSES;
      let next = u.consecutive_successes >= needed ? "up" : prev;
      if (next === "up") {
        const p50 = u.recent_latencies.length >= 3 ? median(u.recent_latencies) : null;
        if (p50 !== null && p50 > SLOW_P50_MS) next = "degraded";
      }
      u.state = next;
      // Repeated 403 without an auth challenge: some hosts block bots. Back off.
      if (httpStatus === 403 && result?.authHint === "auth_required" && remote.last_http_status === 403) {
        u.next_check_at = iso(nowMs + FORBIDDEN_BACKOFF_MS);
      }
      check = { ok: 1 };
      break;
    }
    case "unexpected": {
      markChecked();
      pushLatency();
      u.consecutive_unexpected += 1;
      u.consecutive_failures = 0;
      u.consecutive_successes = 0;
      u.first_failure_at = null;
      if (prev === "down" || u.consecutive_unexpected >= UNEXPECTED_DEGRADED_AFTER) {
        // It answered, so it is never down.
        u.state = "degraded";
      } else if (prev === "blocked") {
        u.state = "unknown";
      }
      check = { ok: 1 };
      break;
    }
    case "fail": {
      markChecked();
      u.consecutive_failures += 1;
      u.consecutive_successes = 0;
      u.consecutive_unexpected = 0;
      u.first_failure_at = u.first_failure_at ?? at;
      const span = nowMs - Date.parse(u.first_failure_at);
      const confirmed = u.consecutive_failures >= DOWN_MIN_FAILURES && span >= DOWN_MIN_SPAN_MS;
      u.state = confirmed ? "down" : prev === "down" ? "down" : "degraded";
      if (u.state !== "down" && u.consecutive_failures >= 2) {
        // Confirmation re-check 5-10 minutes later, normally from another run.
        u.next_check_at = iso(nowMs + CONFIRM_MIN_MS + Math.round((CONFIRM_MAX_MS - CONFIRM_MIN_MS) * rng()));
      }
      check = { ok: 0 };
      break;
    }
    default:
      break;
  }

  // The handshake reached the server. Keep that record and back off further probes.
  if (result?.toolListRateLimit && kind !== "rate_limited" && kind !== "blocked") {
    const limited = applyOutcome(
      remote,
      { httpStatus: 429, retryAfterSeconds: result.toolListRateLimit.retryAfterSeconds },
      { now: nowMs, rng },
    ).update;
    u.backoff_until = limited.backoff_until;
    if (u.next_check_at < limited.next_check_at) u.next_check_at = limited.next_check_at;
  }

  if (u.state !== prev) u.last_state_change_at = at;
  if (check) {
    check = {
      remote_id: remote.id,
      checked_at: at,
      auth_hint: result?.authHint ?? "unknown",
      http_status: httpStatus,
      latency_ms: latency,
      ok: check.ok,
    };
  }
  return { kind, update: { ...u, recent_latencies: JSON.stringify(u.recent_latencies) }, check };
}

// A failure dropped by the circuit breaker: nothing about the remote changes
// except that it is re-queued 5-10 minutes later. The scheduler only defers
// remotes that were not already in a failure streak, so a dead host can't be
// re-queued forever.
export function deferredUpdate(remote, { now, rng = Math.random } = {}) {
  const nowMs = typeof now === "number" ? now : Date.now();
  return {
    ...pickMutable(remote),
    next_check_at: iso(nowMs + CONFIRM_MIN_MS + Math.round((CONFIRM_MAX_MS - CONFIRM_MIN_MS) * rng())),
  };
}

export function pickMutable(remote) {
  return {
    id: remote.id,
    state: remote.state || "unknown",
    consecutive_failures: remote.consecutive_failures ?? 0,
    consecutive_successes: remote.consecutive_successes ?? 0,
    consecutive_unexpected: remote.consecutive_unexpected ?? 0,
    first_failure_at: remote.first_failure_at ?? null,
    first_checked_at: remote.first_checked_at ?? null,
    last_checked_at: remote.last_checked_at ?? null,
    last_ok_at: remote.last_ok_at ?? null,
    last_state_change_at: remote.last_state_change_at ?? null,
    last_http_status: remote.last_http_status ?? null,
    last_latency_ms: remote.last_latency_ms ?? null,
    last_auth_hint: remote.last_auth_hint ?? null,
    recent_latencies: typeof remote.recent_latencies === "string" ? remote.recent_latencies : JSON.stringify(remote.recent_latencies ?? []),
    next_check_at: remote.next_check_at,
    backoff_until: remote.backoff_until ?? null,
    tools_checked_at: remote.tools_checked_at ?? null,
  };
}

// A repeated plain 403 is rechecked after FORBIDDEN_BACKOFF_MS, not after the
// tier interval. Such a remote keeps its state until that planned recheck is
// this much overdue. Same rule in SQL: visibleServersSql() in db.mjs.
export const FORBIDDEN_GRACE_MS = STALE_FACTOR * TIER_INTERVAL_MS[1];

const isPlainForbidden = (remote) => remote.last_http_status === 403 && remote.last_auth_hint === "auth_required";

// The last check time caps the wait, so a run that keeps claiming the remote
// (which moves next_check_at) but never finishes a check still goes stale.
function awaitsForbiddenRecheck(remote, nowMs) {
  const due = Math.min(Date.parse(remote.next_check_at), Date.parse(remote.last_checked_at) + FORBIDDEN_BACKOFF_MS);
  return nowMs <= due + FORBIDDEN_GRACE_MS;
}

// How often a server is really checked: its tier interval, or 24 hours when
// every endpoint behind its headline keeps answering a plain 403.
export function checkIntervalLabel(remotes, tier) {
  const main = mainRemotes(remotes);
  const slowed = (r) =>
    isPlainForbidden(r) &&
    Date.parse(r.next_check_at) - Date.parse(r.last_checked_at) > STALE_FACTOR * intervalFor(tier);
  if (main.length > 0 && main.every(slowed)) return TIER_LABEL[3];
  return TIER_LABEL[tier] ?? TIER_LABEL[3];
}

// The state to show for a remote right now. A remote our checker has not
// checked for 3x its tier interval is "unknown" (our checker stalled), never
// "down". A remote in 429 backoff, or waiting for its planned recheck after
// repeated 403s, keeps its last state.
export function effectiveState(remote, tier, nowMs = Date.now()) {
  const state = remote.state || "unknown";
  if (state === "blocked") return "blocked";
  if (!remote.last_checked_at) return "unknown";
  const backoff = remote.backoff_until ? Date.parse(remote.backoff_until) : 0;
  if (backoff > nowMs) return state;
  if (isPlainForbidden(remote) && remote.next_check_at) {
    return awaitsForbiddenRecheck(remote, nowMs) ? state : "unknown";
  }
  const age = nowMs - Date.parse(remote.last_checked_at);
  if (age > STALE_FACTOR * intervalFor(tier)) return "unknown";
  return state;
}

// The endpoints that stand for the server: every endpoint except legacy ones,
// or all of them when only legacy endpoints are listed.
export function mainRemotes(remotes) {
  const main = remotes.filter((r) => !isLegacyEndpoint(r));
  return main.length ? main : remotes;
}

// The endpoints that decide the headline state. A legacy endpoint never drags
// down a working server. It counts only when the main endpoints have no known
// state, or when they are down and it still answers (then the server is
// degraded: not plain "up", and not "down"). Same rule in SQL:
// visibleServersSql() in db.mjs. remotes need .effective.
export function headlineRemotes(remotes) {
  const main = mainRemotes(remotes);
  if (main.length === remotes.length) return remotes;
  const state = serverState(main.map((r) => r.effective));
  if (state === "up" || state === "degraded") return main;
  const legacyAnswers = remotes.some((r) => isLegacyEndpoint(r) && (r.effective === "up" || r.effective === "degraded"));
  return state === "down" && !legacyAnswers ? main : remotes;
}

// One server's state from its remotes, legacy rule included.
export function serverStateOf(remotes) {
  return serverState(headlineRemotes(remotes).map((r) => r.effective));
}

// Combines effective states that count equally.
export function serverState(states) {
  const list = states.filter(Boolean);
  if (list.length === 0) return "unknown";
  if (list.every((s) => s === list[0])) return list[0];
  if (list.includes("down") || list.includes("degraded")) return "degraded";
  if (list.includes("up")) return "up";
  return "unknown";
}

export const STATE_LABEL = {
  up: "Reachable",
  degraded: "Degraded",
  down: "Not reachable",
  unknown: "Unknown",
  blocked: "Not checked",
};
