// Cron dispatch for the status Worker, separate from worker.mjs so tests can
// import it (worker.mjs imports package.json, which only wrangler bundles).

import { runDaily, runDiscoverySlice } from "./daily.mjs";
import { parseCanaries, runProbeCycle } from "./scheduler.mjs";
import { watchRemotes } from "./tool-watch.mjs";
import { runAlertsAfterProbe } from "./alerts.mjs";
import { deleteCanceledAlertTeamsSafely, reconcileAlertTeams } from "./alerts-setup.mjs";

export const DAILY_CRON = "17 3 * * *";
export const DISCOVERY_CRON = "7,22,37,52 * * * *";
export const PROBE_CRON = "0-6,8-16,18-21,23-36,38-51,53-59 * * * *";

export function logError(err) {
  console.error("mcp-status: error:", err instanceof Error ? err.stack || err.message : String(err));
}

function recordRun(env, kind, summary, wallMs) {
  try {
    env?.STATUS_METRICS?.writeDataPoint({
      blobs: [kind, summary?.breaker?.tripped ? "breaker" : "ok"],
      doubles: [summary?.probed ?? 0, summary?.ok ?? 0, summary?.failed ?? 0, summary?.rateLimited ?? 0, wallMs],
      indexes: [kind],
    });
  } catch {
    // Metrics are best effort.
  }
}

export async function scheduled(event, env, options = {}) {
  const db = env?.STATUS_DB;
  if (!db) {
    console.error("mcp-status: STATUS_DB binding is missing; nothing to do.");
    return null;
  }
  const started = Date.now();
  let probeRan = false;
  try {
    if (event?.cron === DAILY_CRON) {
      const summary = await runDaily(db, { ...options, archiveBucket: options.archiveBucket ?? env?.ARCHIVE_BUCKET ?? null });
      // Team Drift Alerts: delete teams canceled more than 30 days ago.
      // Independent of ALERTS_SENDING, and never throws.
      try {
        await reconcileAlertTeams(env, (options.now ?? Date.now)(), options.fetch);
      } catch (err) {
        console.error("mcp-status: alerts reconcile failed:", err instanceof Error ? err.name : "error");
      }
      await deleteCanceledAlertTeamsSafely(db, (options.now ?? Date.now)());
      recordRun(env, "daily", null, Date.now() - started);
      console.log("mcp-status: daily", JSON.stringify(summary));
      return summary;
    }
    if (event?.cron === DISCOVERY_CRON) {
      const summary = await runDiscoverySlice(db, { ...options, metrics: env?.STATUS_METRICS });
      recordRun(env, "discover", null, Date.now() - started);
      console.log("mcp-status: discover", JSON.stringify(summary));
      return summary;
    }
    probeRan = true;
    const summary = await runProbeCycle(db, {
      ...options,
      canaries: options.canaries ?? parseCanaries(env?.STATUS_CANARY_URLS),
      probe: options.probe ?? watchRemotes,
    });
    recordRun(env, "probe", summary, Date.now() - started);
    if (summary.breaker.tripped) console.warn("mcp-status: circuit breaker:", summary.breaker.reason);
    return summary;
  } catch (err) {
    // next_check_at is only advanced by a successful batch write, so every
    // remote stays due and the next run retries. Never marks anything down.
    logError(err);
    return null;
  } finally {
    // Team Drift Alerts, after probe runs only: does nothing unless
    // ALERTS_SENDING is "on", and never throws, so it cannot change the
    // probe result.
    if (probeRan) await runAlertsAfterProbe(db, env, options);
  }
}
