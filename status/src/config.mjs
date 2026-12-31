// Limits and constants for the status Worker. The Cloudflare account is on
// Workers Paid (10,000 subrequests per invocation, no daily request cap).
// The probe batch is 80 because that plan can make the calls. D1 Paid allows
// 10,000 queries per invocation and 100 bound parameters per query. Fetch
// wait does not count as CPU.

export const ORIGIN = "https://mcp.nodewright.com";
export const MCP_ENDPOINT = `${ORIGIN}/mcp`;
export const ABOUT_URL = `${ORIGIN}/status/about`;
// Verified 200 image/png, 1200x630. https://nodewright.com/opengraph-image is 404.
export const OG_IMAGE = "https://nodewright.com/og/nodewright-og.png";
export const STATUS_USER_AGENT = `NodeWright-MCP-Status/1.0 (+${ABOUT_URL})`;
export const REPO_URL = "https://github.com/nodewright-llc/mcp-registry";
export const GLAMA_URL = "https://glama.ai/mcp/connectors/io.github.nodewright-llc/mcp-registry";

// Logical checks per scheduled run, canaries included. 100 per probe minute on
// Workers Paid (was 80). A tool list is a few HTTP calls on top of the
// reachability request, still far under 10,000 subrequests. At most 2 remotes
// per host.
//
// Why 100 is safe:
// - Subrequests: worst case per remote is 5 counted MCP calls + 1 session
//   DELETE + 2 OAuth GETs = 8 fetches. 100 x 8 = 800, the existing
//   MAX_FETCHES_PER_RUN ceiling, and 8% of the Paid 10,000 cap.
// - Wall clock: 12 probes at a time, so 100 probes is 9 waves. If every one
//   of the 8 fetches hit the 4 s timeout, a wave is at most 32 s and a run at
//   most about 288 s, inside the 5 minute claim lease (LEASE_MS) and the
//   15 minute cron wall limit. Fetch wait is not CPU time.
// - Throughput: 55 probe minutes/hour x 100 = 5,500 checks/hour (was 4,400).
export const MAX_PROBES_PER_RUN = 100;
export const MAX_PER_HOST_PER_RUN = 2;
// Due rows read per run before the per-host cap and opt-outs are applied.
// 5,000 so one host with thousands of remotes cannot fill the pool and starve
// every other host.
export const CANDIDATE_POOL = 5000;
export const PROBE_CONCURRENCY = 12;
export const PROBE_TIMEOUT_MS = 4000;
// Extra GETs after a 401/403: protected-resource metadata, then the
// authorization-server metadata. Counted on top of the MCP handshake.
export const MAX_OAUTH_FETCHES_PER_REMOTE = 2;
// Worst case per remote: 5 counted MCP calls, one session DELETE, two OAuth
// GETs. 100 remotes stay at or under 800 fetches, far under the Paid 10,000 cap.
export const MAX_FETCHES_PER_RUN = 800;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Tier 1: official / verified namespaces, every 10 minutes (inside 5-10).
// Tier 2: active known servers, hourly. Tier 3: long-tail, daily.
export const TIER_INTERVAL_MS = { 1: 10 * MINUTE, 2: 60 * MINUTE, 3: 24 * HOUR };
export const TIER_LABEL = { 1: "10 minutes", 2: "60 minutes", 3: "24 hours" };
// Probe cron skips 5 minutes each hour, so 55 * 100 = 5,500 checks/hour.
export const PROBE_MINUTES_PER_HOUR = 55;
export const HOURLY_PROBE_BUDGET = PROBE_MINUTES_PER_HOUR * MAX_PROBES_PER_RUN;
export const TIER1_REMOTE_CAP = 150;
export const TIER2_REMOTE_CAP = 1500;
/**
 * Kept pending a decision on whether to enforce or remove it.
 * @knipignore
 */
export const TRACKED_REMOTE_BUDGET = 40000;
export const JITTER = 0.1; // next_check_at = interval * (1 +/- 10%)

// Honest status (spec §5).
export const DOWN_MIN_FAILURES = 3;
export const DOWN_MIN_SPAN_MS = 15 * MINUTE;
export const CONFIRM_MIN_MS = 5 * MINUTE;
export const CONFIRM_MAX_MS = 10 * MINUTE;
export const RECOVER_MIN_SUCCESSES = 2;
export const UNEXPECTED_DEGRADED_AFTER = 3;
export const SLOW_P50_MS = 3000;
export const RECENT_LATENCIES = 6;
export const STALE_FACTOR = 3;
// /status coverage readout: servers whose newest check is within this window.
// 24 hours matches the slowest tier interval (tier 3, daily).
export const COVERAGE_WINDOW_HOURS = 24; // unknown when not checked for 3x the tier interval
export const RATE_LIMIT_MIN_BACKOFF_MS = HOUR;
export const FORBIDDEN_BACKOFF_MS = 24 * HOUR;
export const BLOCKED_RECHECK_MS = 24 * HOUR;
export const OPTOUT_RECHECK_MS = 24 * HOUR;

// Circuit breaker: when at least this share of one run's probes fail (and the
// run probed at least BREAKER_MIN_SAMPLE remotes), or a majority of canaries
// fail, the run is treated as our own network problem.
export const BREAKER_FAILURE_RATIO = 0.3;
export const BREAKER_MIN_SAMPLE = 5;

// Retention. `daily` rollups, `tool_changes`, and `state_transitions` are kept
// permanently. Hot raw `checks` stay 30 days in D1; completed UTC days are
// copied to R2 first. `runs` stay 8 days (operational logs, not archived).
// DAILY_RETENTION_DAYS is the feed lookback cap, not a prune window.
export const CHECKS_RETENTION_DAYS = 30;
export const DAILY_RETENTION_DAYS = 90;
export const RUNS_RETENTION_DAYS = 8;

// Daily registry sync: pages of 100 per day, each registryFetch retries at
// most 3 times, so <= 15 external subrequests.
export const SYNC_MAX_PAGES = 5;

// Discovery every 15 minutes allows up to 3 attempts per request.
// Recent and backfill pages plus direct lookups use at most (3 + 12 + 7) * 3 = 66 registry fetches per slice.
// 96 slices/day * 12 backfill pages = 1,152 pages/day, more than one full
// registry pass.
export const DISCOVER_RECENT_MAX_PAGES = 3;
export const DISCOVER_BACKFILL_MAX_PAGES = 12;
export const MAX_TRACKED_REMOTES = 40000;
export const DISCOVERY_REMOTE_CAP = 40000;
export const DISCOVERY_MAX_NEW_SERVERS_PER_DAY = 3000;
// Discovery pauses at 20,000 and 30,000 tracked remotes for a usage check.
// After checking usage, set this to 20000, then 30000, in a separate PR.
// Acknowledging a check never raises MAX_TRACKED_REMOTES.
export const DISCOVERY_ACK_LEVEL = 0;
export const DISCOVER_SPREAD_MS = 1 * HOUR;

// Keep the newest tool-list snapshots per remote so a flapping list cannot
// grow D1 without bound. Quiet remotes keep their remaining snapshots.
export const TOOL_SNAPSHOTS_PER_REMOTE = 3;

// /status/api/summary.json paging.
export const SUMMARY_PAGE_SIZE = 500;
export const SUMMARY_MAX_PAGE_SIZE = 1000;

// SEO quality bar (spec §6.4).
export const INDEX_MIN_DESCRIPTION_CHARS = 40;
export const INDEX_MIN_HISTORY_MS = 24 * HOUR;

// Shadow mode: write D1 security_events and remotes.security_* only.
// Public /status HTML, JSON, feeds, badges, and /mcp tools stay unchanged
// while this is false.
// Consecutive clean answered probes required before clearing an active trust-signal flag.
export const TRUST_CLEAR_CONSECUTIVE = 3;
export const SECURITY_SIGNALS_PUBLIC = false;

export const CACHE_TTL = {
  page: 300,
  vendor: 600,
  about: 86400,
  api: 300,
  slice: 60,
  sitemap: 3600,
  robots: 86400,
};

export const NOLOGIN_COLLECT = true; // Internal collection only. No public reader.
export const NOLOGIN_TRIAL_ENDS_AT = "2027-01-13T23:59:59.000Z";
export const NOLOGIN_CLASSIFIER_VERSION = 1;
export const NOLOGIN_CONFIRM_MS = 20 * 60 * 60 * 1000;
