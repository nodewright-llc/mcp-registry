// Cloudflare Workers entry for the Live MCP Server Status & Directory
// (nodewright-mcp-status). A separate Worker from the /mcp endpoint
// (remote/worker.mjs), deployed from status/wrangler.toml, so a rendering bug
// or CPU spike here can't take down /mcp. It reuses lib/health.mjs (probes and
// SSRF guard) and lib/core.mjs (official-vendor allowlist, registry client).
//
// Bindings (status/wrangler.toml):
// - STATUS_DB (D1, required): servers, remotes, checks, daily, runs, optouts.
// - STATUS_METRICS (Analytics Engine, optional): one data point per cron run.
// - STATUS_CANARY_URLS (var, optional): up to 3 known-good MCP URLs probed each
//   run as a canary for our own network (counts toward the 40-probe budget).
//
// Crons: "0-6,8-16,18-21,23-36,38-51,53-59 * * * *" probes due remotes;
// "7,22,37,52 * * * *" runs a discovery slice; "17 3 * * *" runs the daily job.

import pkg from "../package.json";
import { setPackageVersion } from "./src/core-bridge.mjs";
import { logError, scheduled } from "./src/cron.mjs";
import { handleStatusRequest } from "./src/routes.mjs";

setPackageVersion(pkg.version);

export default {
  async fetch(request, env, ctx) {
    return handleStatusRequest(request, env, ctx, { onError: logError });
  },
  async scheduled(event, env, ctx) {
    const work = scheduled(event, env);
    if (ctx?.waitUntil) ctx.waitUntil(work);
    await work;
  },
};
