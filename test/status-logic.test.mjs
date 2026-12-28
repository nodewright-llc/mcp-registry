// Status Worker, pure logic: classification, the honest-status state machine
// (3 strikes over >= 15 min, 404/405 never down, 429 backoff), batch
// selection (40-probe budget, <= 2 per host, opt-outs), the 30% circuit
// breaker, slugs, and the opt-in Retry-After capture in lib/health.mjs.
// No network, no D1: runs on every Node version CI uses.

import assert from "node:assert/strict";
import test from "node:test";

import { parseRetryAfterSeconds, probeRemotes } from "../lib/health.mjs";
import {
  DOWN_MIN_SPAN_MS,
  MAX_PER_HOST_PER_RUN,
  MAX_PROBES_PER_RUN,
  STATUS_USER_AGENT,
  TIER_INTERVAL_MS,
  TIER_LABEL,
} from "../status/src/config.mjs";
import {
  TOOL_BATCH_BUDGET,
  TOOL_VALUE_BUDGET,
  UPDATE_REMOTES_SQL,
  breakerTripped,
  capToolJson,
  chunkByBytes,
  inFailureStreak,
  isOptedOut,
  parseCanaries,
  selectBatch,
  wasHealthy,
} from "../status/src/scheduler.mjs";
import { applyOutcome, classify, effectiveState, median, serverState } from "../status/src/state.mjs";
import { assignSlugs, isValidSlug, slugify } from "../status/src/slug.mjs";

const T0 = Date.parse("2026-12-12T00:00:00Z");
const MIN = 60_000;
const rng = () => 0.5;

const r = (authHint, httpStatus = null, extra = {}) => ({ authHint, httpStatus, latencyMs: 100, ...extra });
const OK = r("oauth", 401);
const OPEN = r("open", 200);
const TIMEOUT = r("timeout");
const UNREACHABLE = r("unreachable");
const E500 = r("http_error", 503);

function fresh(extra = {}) {
  return { id: 1, tier: 1, state: "unknown", recent_latencies: "[]", next_check_at: new Date(T0).toISOString(), ...extra };
}

// Applies results one after another, each at its own time, like the cron.
function run(remote, steps) {
  let row = { ...remote };
  const out = [];
  for (const [atMs, result] of steps) {
    const { update, check, kind } = applyOutcome(row, result, { now: atMs, rng });
    row = { ...row, ...update };
    out.push({ state: row.state, kind, check, row });
  }
  return out;
}

// --- classification -----------------------------------------------------------

test("tier 1 is 10 minutes; tier 2 is 60 minutes; tier 3 is 24 hours", () => {
  assert.equal(TIER_INTERVAL_MS[1], 10 * MIN);
  assert.equal(TIER_INTERVAL_MS[2], 60 * MIN);
  assert.equal(TIER_INTERVAL_MS[3], 24 * 60 * MIN);
  assert.equal(TIER_LABEL[1], "10 minutes");
  assert.equal(TIER_LABEL[2], "60 minutes");
  assert.equal(TIER_LABEL[3], "24 hours");
});

test("classify: auth challenges and 2xx are ok; timeouts, unreachable and 5xx fail", () => {
  assert.equal(classify(r("open", 200)), "ok");
  assert.equal(classify(r("oauth", 401)), "ok");
  assert.equal(classify(r("auth_required", 403)), "ok");
  assert.equal(classify(r("timeout")), "fail");
  assert.equal(classify(r("unreachable")), "fail");
  assert.equal(classify(r("ssl_error")), "fail");
  assert.equal(classify(r("ssl_expired")), "fail");
  assert.equal(classify(r("dns_error")), "fail");
  assert.equal(classify(r("oauth_broken", 401)), "ok");
  assert.equal(classify(r("mcp_error", 200)), "unexpected");
  assert.equal(classify(r("http_error", 500)), "fail");
  assert.equal(classify(r("http_error", 503)), "fail");
});

test("classify: 404, 405, other 4xx and redirects are unexpected, never failures", () => {
  for (const status of [400, 404, 405, 406, 410, 418]) assert.equal(classify(r("http_error", status)), "unexpected", String(status));
  assert.equal(classify(r("redirect", 302)), "unexpected");
  assert.equal(classify(r("http_error", 429)), "rate_limited");
  assert.equal(classify(r("blocked")), "blocked");
});

// --- 3-strike state machine ------------------------------------------------------

test("down only after 3 consecutive failures spanning at least 15 minutes", () => {
  const steps = run(fresh({ state: "up" }), [
    [T0, TIMEOUT],
    [T0 + 5 * MIN, TIMEOUT],
    [T0 + 10 * MIN, TIMEOUT], // 3 failures, but only 10 minutes
    [T0 + 14 * MIN, UNREACHABLE], // 4 failures, 14 minutes
    [T0 + 15 * MIN, E500], // 15 minutes: confirmed
  ]);
  assert.deepEqual(steps.map((s) => s.state), ["degraded", "degraded", "degraded", "degraded", "down"]);
  assert.equal(steps[4].row.consecutive_failures, 5);
  assert.equal(steps[4].row.first_failure_at, new Date(T0).toISOString());
});

test("3 failures over 15+ minutes with the scheduler's own timing go down on the 3rd", () => {
  const steps = run(fresh({ state: "up" }), [
    [T0, TIMEOUT],
    [T0 + 30 * MIN, TIMEOUT],
    [T0 + 37 * MIN, TIMEOUT],
  ]);
  assert.deepEqual(steps.map((s) => s.state), ["degraded", "degraded", "down"]);
});

test("2 failures never mean down, and the 2nd queues a 5-10 minute confirmation re-check", () => {
  const steps = run(fresh({ state: "up" }), [
    [T0, TIMEOUT],
    [T0 + 30 * MIN, TIMEOUT],
  ]);
  assert.equal(steps[1].state, "degraded");
  const wait = Date.parse(steps[1].row.next_check_at) - (T0 + 30 * MIN);
  assert.ok(wait >= 5 * MIN && wait <= 10 * MIN, `confirmation in ${wait / MIN} min`);
  // After the first failure the normal tier interval applies.
  const first = Date.parse(steps[0].row.next_check_at) - T0;
  assert.ok(first >= TIER_INTERVAL_MS[1] * 0.9 && first <= TIER_INTERVAL_MS[1] * 1.1);
});

test("a success in between resets the strike count", () => {
  const steps = run(fresh({ state: "up" }), [
    [T0, TIMEOUT],
    [T0 + 10 * MIN, TIMEOUT],
    [T0 + 20 * MIN, OK],
    [T0 + 30 * MIN, TIMEOUT],
    [T0 + 40 * MIN, TIMEOUT],
  ]);
  assert.ok(steps.every((s) => s.state !== "down"));
  assert.equal(steps[4].row.consecutive_failures, 2);
});

test("404 and 405 are never down, even forever; 3 in a row show degraded", () => {
  for (const status of [404, 405]) {
    const steps = run(
      fresh({ state: "up" }),
      Array.from({ length: 12 }, (_, i) => [T0 + i * 30 * MIN, r("http_error", status)]),
    );
    assert.ok(steps.every((s) => s.state !== "down"), `${status} never down`);
    assert.deepEqual(steps.slice(0, 3).map((s) => s.state), ["up", "up", "degraded"]);
    assert.equal(steps.at(-1).row.consecutive_failures, 0);
    assert.ok(steps.every((s) => s.check.ok === 1), "logged as answered, not failed");
  }
});

test("a 404 interrupts a failure streak, and a down server that answers 404 is degraded", () => {
  const steps = run(fresh({ state: "up" }), [
    [T0, TIMEOUT],
    [T0 + 30 * MIN, TIMEOUT],
    [T0 + 37 * MIN, r("http_error", 404)],
    [T0 + 60 * MIN, TIMEOUT],
  ]);
  assert.equal(steps[3].row.consecutive_failures, 1);
  assert.notEqual(steps[3].state, "down");
  const down = run(fresh({ state: "down", consecutive_failures: 5, first_failure_at: new Date(T0).toISOString() }), [[T0 + 90 * MIN, r("http_error", 405)]]);
  assert.equal(down[0].state, "degraded");
});

test("429 backs off at least 1 hour, honors a longer Retry-After, and changes nothing else", () => {
  const before = fresh({ state: "degraded", consecutive_failures: 2, first_failure_at: new Date(T0).toISOString() });
  const [short] = run(before, [[T0 + 10 * MIN, r("http_error", 429, { retryAfterSeconds: 30 })]]);
  assert.equal(short.kind, "rate_limited");
  assert.equal(short.check, null, "429 is not logged and never counts against uptime");
  assert.equal(short.state, "degraded");
  assert.equal(short.row.consecutive_failures, 2);
  assert.equal(Date.parse(short.row.backoff_until) - (T0 + 10 * MIN), 60 * MIN);
  assert.equal(short.row.next_check_at, short.row.backoff_until);
  const [long] = run(before, [[T0, r("http_error", 429, { retryAfterSeconds: 6 * 3600 })]]);
  assert.equal(Date.parse(long.row.backoff_until) - T0, 6 * 3600_000);
  const [none] = run(fresh({ state: "up" }), [[T0, r("http_error", 429)]]);
  assert.equal(none.state, "up");
  assert.equal(Date.parse(none.row.backoff_until) - T0, 60 * MIN);
});

test("recovery: unknown -> up after 1 ok; down -> up only after 2 oks", () => {
  assert.equal(run(fresh(), [[T0, OK]])[0].state, "up");
  const steps = run(fresh({ state: "down", consecutive_failures: 4, first_failure_at: new Date(T0).toISOString() }), [
    [T0 + 60 * MIN, OPEN],
    [T0 + 90 * MIN, OPEN],
  ]);
  assert.deepEqual(steps.map((s) => s.state), ["down", "up"]);
  assert.equal(steps[1].row.first_failure_at, null);
  assert.equal(steps[1].row.last_state_change_at, new Date(T0 + 90 * MIN).toISOString());
});

test("a p50 latency over 3 s over recent checks is degraded, not down", () => {
  const slow = r("open", 200, { latencyMs: 3500 });
  const steps = run(fresh(), [
    [T0, slow],
    [T0 + 30 * MIN, slow],
    [T0 + 60 * MIN, slow],
  ]);
  assert.deepEqual(steps.map((s) => s.state), ["up", "up", "degraded"]);
  assert.deepEqual(JSON.parse(steps[2].row.recent_latencies), [3500, 3500, 3500]);
});

test("repeated 403 without an auth challenge backs off 24 h and still counts as up", () => {
  const forbidden = r("auth_required", 403);
  const steps = run(fresh(), [
    [T0, forbidden],
    [T0 + 30 * MIN, forbidden],
  ]);
  assert.equal(steps[1].state, "up");
  assert.equal(Date.parse(steps[1].row.next_check_at) - (T0 + 30 * MIN), 24 * 3600_000);
});

test("blocked URLs are marked blocked and re-checked daily, with no check logged", () => {
  const [step] = run(fresh(), [[T0, r("blocked")]]);
  assert.equal(step.state, "blocked");
  assert.equal(step.check, null);
  assert.equal(Date.parse(step.row.next_check_at) - T0, 24 * 3600_000);
});

test("stale data shows unknown (checker stalled), never down", () => {
  const remote = { state: "down", last_checked_at: new Date(T0).toISOString() };
  assert.equal(effectiveState(remote, 1, T0 + 20 * MIN), "down");
  assert.equal(effectiveState(remote, 1, T0 + 31 * MIN), "unknown");
  assert.equal(effectiveState({ state: "down", last_checked_at: new Date(T0).toISOString() }, 2, T0 + 2 * 3600_000), "down");
  assert.equal(effectiveState({ state: "down", last_checked_at: new Date(T0).toISOString() }, 2, T0 + 4 * 3600_000), "unknown");
  assert.equal(effectiveState({ state: "up" }, 1, T0), "unknown", "never checked");
  const backoff = { state: "up", last_checked_at: new Date(T0).toISOString(), backoff_until: new Date(T0 + 10 * 3600_000).toISOString() };
  assert.equal(effectiveState(backoff, 1, T0 + 5 * 3600_000), "up", "429 backoff keeps the last state");
});

test("server state aggregates its remotes", () => {
  assert.equal(serverState(["up", "up"]), "up");
  assert.equal(serverState(["up", "down"]), "degraded");
  assert.equal(serverState(["down", "down"]), "down");
  assert.equal(serverState(["up", "unknown"]), "up");
  assert.equal(serverState([]), "unknown");
  assert.equal(median([5, 1, 3, 2]), 2);
});

// --- batching, per-host cap, opt-outs ---------------------------------------------

function candidates(n, hostOf = (i) => `h${i}.example.com`) {
  return Array.from({ length: n }, (_, i) => ({ id: i + 1, url: `https://${hostOf(i)}/mcp/${i}`, host: hostOf(i), transport: "streamable-http", tier: 1 }));
}

test("a batch never exceeds the probe budget", () => {
  const { batch, deferred } = selectBatch(candidates(200));
  assert.equal(MAX_PROBES_PER_RUN, 100);
  assert.equal(batch.length, MAX_PROBES_PER_RUN);
  assert.equal(deferred.length, 200 - MAX_PROBES_PER_RUN);
  assert.equal(selectBatch(candidates(200), { budget: 37 }).batch.length, 37);
});

test("at most 2 remotes per host per batch; the rest wait for the next run", () => {
  const rows = candidates(50, (i) => (i < 30 ? "big.example.com" : `h${i}.example.com`));
  const { batch, deferred } = selectBatch(rows);
  const perHost = new Map();
  for (const row of batch) perHost.set(row.host, (perHost.get(row.host) ?? 0) + 1);
  assert.equal(perHost.get("big.example.com"), MAX_PER_HOST_PER_RUN);
  assert.ok([...perHost.values()].every((n) => n <= 2));
  assert.equal(batch.length, 22);
  assert.equal(deferred.length, 28);
  // Priority order is kept: the first two big-host rows go first.
  assert.deepEqual(batch.slice(0, 2).map((r) => r.id), [1, 2]);
});

test("the per-host cap is case-insensitive", () => {
  const rows = ["A.example.com", "a.example.com", "a.EXAMPLE.com"].map((host, i) => ({ id: i, url: `https://${host}/m${i}`, host, transport: "sse" }));
  assert.equal(selectBatch(rows).batch.length, 2);
});

test("the same URL is probed once per batch", () => {
  const rows = [1, 2, 3].map((id) => ({ id, url: "https://dup.example.com/mcp", host: "dup.example.com", transport: "streamable-http" }));
  const { batch, deferred } = selectBatch(rows);
  assert.equal(batch.length, 1);
  assert.equal(deferred.length, 2);
});

test("opted-out hosts and their subdomains are never probed", () => {
  const rows = [
    { id: 1, url: "https://optout.example.com/mcp", host: "optout.example.com", transport: "sse" },
    { id: 2, url: "https://api.optout.example.com/mcp", host: "api.optout.example.com", transport: "sse" },
    { id: 3, url: "https://notoptout.example.com/mcp", host: "notoptout.example.com", transport: "sse" },
  ];
  const { batch, optedOut } = selectBatch(rows, { optouts: ["optout.example.com"] });
  assert.deepEqual(batch.map((r) => r.id), [3]);
  assert.deepEqual(optedOut.map((r) => r.id), [1, 2]);
  assert.equal(isOptedOut("evil-optout.example.com", ["optout.example.com"]), false);
  assert.equal(isOptedOut("OPTOUT.example.com", ["optout.example.com."]), true);
});

// --- circuit breaker ---------------------------------------------------------------

test("30% or more failures in a batch trips the breaker; 29% does not", () => {
  const kinds = (fails, total) => [...Array(fails).fill("fail"), ...Array(total - fails).fill("ok")];
  assert.equal(breakerTripped(kinds(3, 10)).tripped, true);
  assert.equal(breakerTripped(kinds(12, 40)).tripped, true);
  assert.equal(breakerTripped(kinds(11, 40)).tripped, false);
  assert.equal(breakerTripped(kinds(29, 100)).tripped, false);
  assert.equal(breakerTripped(kinds(30, 100)).tripped, true);
});

test("the breaker needs a minimum sample, ignores 429s and blocked URLs, and listens to canaries", () => {
  assert.equal(breakerTripped(["fail", "ok"]).tripped, false, "2 probes are too few to blame ourselves");
  assert.equal(breakerTripped(["fail", "ok", "ok", "ok", "rate_limited", "rate_limited", "blocked"]).tripped, false);
  assert.equal(breakerTripped(["ok", "ok"], ["fail", "fail", "ok"]).tripped, true);
  assert.equal(breakerTripped(["ok", "ok"], ["fail", "ok"]).tripped, false);
  assert.match(breakerTripped(Array(10).fill("fail")).reason, /10 of 10/);
});

test("the breaker ratio counts only previously healthy remotes, with the minimum sample on that set", () => {
  // 4 already-failing remotes fail again, 6 healthy ones answer: no trip.
  const kinds = [...Array(4).fill("fail"), ...Array(6).fill("ok")];
  const healthy = [...Array(4).fill(false), ...Array(6).fill(true)];
  assert.equal(breakerTripped(kinds).tripped, true, "the old ratio would trip");
  assert.equal(breakerTripped(kinds, [], healthy).tripped, false);
  // 2 of 6 previously healthy fail (33%): trips.
  const k2 = ["fail", "fail", "ok", "ok", "ok", "ok", "fail", "fail"];
  const h2 = [true, true, true, true, true, true, false, false];
  const out = breakerTripped(k2, [], h2);
  assert.equal(out.tripped, true);
  assert.match(out.reason, /2 of 6 previously healthy/);
  // Only 4 previously healthy: below the minimum sample, so no ratio trip.
  assert.equal(breakerTripped(["fail", "fail", "fail", "fail", "fail"], [], [true, true, true, true, false]).tripped, false);
  // Canaries still trip it whatever the remotes did.
  assert.equal(breakerTripped(["ok"], ["fail", "fail"], [true]).tripped, true);
});

test("wasHealthy and inFailureStreak", () => {
  assert.equal(wasHealthy({ state: "up", consecutive_failures: 0 }), true);
  assert.equal(wasHealthy({ state: "degraded", consecutive_failures: 0 }), true);
  assert.equal(wasHealthy({ state: "degraded", consecutive_failures: 1 }), false);
  assert.equal(wasHealthy({ state: "down", consecutive_failures: 5 }), false);
  assert.equal(wasHealthy({ state: "unknown", consecutive_failures: 0 }), false);
  assert.equal(inFailureStreak({ consecutive_failures: 1 }), true);
  assert.equal(inFailureStreak({ consecutive_failures: 0 }), false);
  assert.equal(inFailureStreak({}), false);
});

test("canary URLs must pass the SSRF guard, at most 3", () => {
  assert.deepEqual(parseCanaries("https://a.example.com/mcp, http://b.example.com, https://127.0.0.1/x https://c.example.com https://d.example.com https://e.example.com"), [
    "https://a.example.com/mcp",
    "https://c.example.com",
    "https://d.example.com",
  ]);
  assert.deepEqual(parseCanaries(undefined), []);
});

// --- slugs -----------------------------------------------------------------------------

test("slugify follows the spec's rule", () => {
  assert.equal(slugify("io.github.owner/repo"), "io-github-owner--repo");
  assert.equal(slugify("com.stripe/mcp"), "com-stripe--mcp");
  assert.equal(slugify("IO.GitHub.Foo/Bar_Baz"), "io-github-foo--bar-baz");
  assert.equal(slugify("x/<script>"), "x---script");
  assert.ok(isValidSlug(slugify("a/b/c")));
  assert.equal(isValidSlug("../etc"), false);
  assert.equal(isValidSlug("Upper"), false);
});

test("slug collisions get -2, -3 and respect slugs already taken", () => {
  const map = assignSlugs(["io.github.Foo/bar", "io.github.foo/bar", "io.github.FOO/bar"], new Set());
  assert.deepEqual([...map.values()], ["io-github-foo--bar", "io-github-foo--bar-2", "io-github-foo--bar-3"]);
  const again = assignSlugs(["io.github.fOo/bar"], new Set(map.values()));
  assert.equal(again.get("io.github.fOo/bar"), "io-github-foo--bar-4");
});

// --- lib/health.mjs reuse ------------------------------------------------------------

test("Retry-After parsing: seconds, HTTP date, garbage", () => {
  assert.equal(parseRetryAfterSeconds("120"), 120);
  assert.equal(parseRetryAfterSeconds(new Date(T0 + 90_000).toUTCString(), T0), 90);
  assert.equal(parseRetryAfterSeconds("soon"), null);
  assert.equal(parseRetryAfterSeconds(null), null);
  assert.equal(parseRetryAfterSeconds("99999999"), 7 * 24 * 3600);
});

async function withFetch(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("probeRemotes output is unchanged unless captureRetryAfter is set", async () => {
  const mock = async () => new Response("slow down", { status: 429, headers: { "retry-after": "7200" } });
  await withFetch(mock, async () => {
    const plain = await probeRemotes([{ type: "streamable-http", url: "https://ratelimited.example.com/mcp" }], { cache: null });
    assert.equal("retryAfterSeconds" in plain.results[0], false, "check_server_health shape is unchanged");
    const opted = await probeRemotes([{ type: "streamable-http", url: "https://ratelimited.example.com/mcp" }], { cache: null, captureRetryAfter: true });
    assert.equal(opted.results[0].retryAfterSeconds, 7200);
    assert.equal(classify(opted.results[0]), "rate_limited");
  });
});

test("status probes send the polite User-Agent and never send credentials", async () => {
  const seen = [];
  const mock = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="x"' } });
  };
  await withFetch(mock, async () => {
    const { results } = await probeRemotes(
      [
        { type: "streamable-http", url: "https://ok.example.com/mcp" },
        { type: "sse", url: "https://ok.example.com/sse" },
        { type: "streamable-http", url: "https://user:pass@creds.example.com/mcp" },
      ],
      { cache: null, userAgent: STATUS_USER_AGENT, maxRemotes: 3 },
    );
    assert.equal(results[2].authHint, "blocked", "a URL with credentials is never fetched");
  });
  assert.equal(seen.length, 2);
  for (const { url, init } of seen) {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("user-agent"), STATUS_USER_AGENT);
    assert.match(STATUS_USER_AGENT, /^NodeWright-MCP-Status\/1\.0 \(\+https:\/\/mcp\.nodewright\.com\/status\/about\)$/);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, undefined);
    assert.doesNotMatch(url, /@/);
  }
});

test("DOWN_MIN_SPAN_MS is 15 minutes", () => {
  assert.equal(DOWN_MIN_SPAN_MS, 15 * MIN);
});

test("tool writes stay under the D1 bound-value cap", () => {
  assert.ok(TOOL_VALUE_BUDGET <= 1_000_000);
  assert.ok(TOOL_BATCH_BUDGET < 2_000_000);
  assert.doesNotMatch(UPDATE_REMOTES_SQL, /tools_json/);
  assert.match(UPDATE_REMOTES_SQL, /last_checked_at IS NULL OR last_checked_at </);
  const hash = "ab".repeat(32);
  const small = capToolJson(JSON.stringify([{ name: "alpha", hash }]), hash);
  assert.equal(small.skipped, false);
  const huge = "x".repeat(TOOL_VALUE_BUDGET + 1);
  const capped = capToolJson(huge, hash);
  assert.equal(capped.skipped, true);
  assert.ok(new TextEncoder().encode(capped.json).length < 200);
  const marker = JSON.parse(capped.json);
  assert.equal(marker.skipped, true);
  assert.equal(marker.listHash, hash);
  const items = Array.from({ length: 8 }, (_, i) => ({ id: i, tools_json: "y".repeat(40) }));
  const groups = chunkByBytes(items, 100);
  assert.ok(groups.length > 1);
  for (const group of groups) {
    assert.ok(new TextEncoder().encode(JSON.stringify(group)).length <= 100);
  }
});
