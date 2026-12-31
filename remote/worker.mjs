// Cloudflare Workers entry for the remote MCP endpoint. wrangler bundles this
// file with esbuild, which inlines package.json, so the version comes from the
// same place as the npm package. Deploy config: wrangler.toml at the repo root.
//
// Free-plan protections, both configured in wrangler.toml:
// - env.MCP_RATE_LIMITER (Cloudflare's rate-limit binding): 600 requests per
//   60 seconds per client IP, per Cloudflare location. Over the limit gets
//   HTTP 429 with Retry-After.
// - env.MCP_HEALTH_RATE_LIMITER: 30 check_server_health calls per 60 seconds per
//   client IP, per Cloudflare location, on top of the general limit. Each call
//   can make up to 5 outbound probes. Without the binding, only the general
//   limit applies.
// - 5-minute caches (remote/registry-cache.mjs) of registry GET responses and
//   of finished search_servers results: in memory per isolate, plus
//   caches.default once on a custom domain.
//
// ownEndpoint: a health probe of this Worker's hosted URL is answered in
// process (lib/health.mjs). Fetching mcp.nodewright.com from this Worker is a
// same-zone request, which Cloudflare answers with HTTP 522.
//
// env.STATUS_WORKER: free Service Binding to nodewright-mcp-status. The hosted
// Worker reads /status/api/<slug>.json through this binding, because a public
// fetch() of that same-zone URL does not reach the status Worker. Without the
// binding, search_servers and get_server fall back to global fetch.
//
// Optional, also free: env.MCP_ANALYTICS (Workers Analytics Engine dataset).
// When bound, each tools/call writes one aggregate data point (tool, result
// count, latency, status class, match tier; no search query text, IP, headers,
// tokens or session ids). See remote/analytics.mjs and docs/analytics.md.
// Without the binding nothing is recorded.

import pkg from "../package.json";
import { setPackageVersion } from "../lib/core.mjs";
import { createAnalytics } from "./analytics.mjs";
import { smitheryResponse } from "./smithery-page.mjs";
import { claudeStartResponse } from "./claude-start.mjs";
import { handleMcpHttp } from "./http.mjs";
import { createRegistryCache, createSearchResultCache } from "./registry-cache.mjs";

setPackageVersion(pkg.version);

// Keep in step with both [ratelimits.simple] periods in wrangler.toml.
const RATE_LIMIT_PERIOD_SECONDS = 60;

// One of each per isolate, so warm requests share the memory layers.
const registryCache = createRegistryCache();
const resultCache = createSearchResultCache();

function logError(err) {
  console.error("mcp-registry: internal error:", err instanceof Error ? err.stack || err.message : String(err));
}

export default {
  async fetch(request, env, ctx) {
    const page = smitheryResponse(request);
    if (page) return page;
    const claude = claudeStartResponse(request);
    if (claude) return claude;
    const waitUntil = ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : undefined;
    return handleMcpHttp(request, {
      onError: logError,
      rateLimit: env?.MCP_RATE_LIMITER
        ? { limiter: env.MCP_RATE_LIMITER, retryAfterSeconds: RATE_LIMIT_PERIOD_SECONDS }
        : undefined,
      healthRateLimit: env?.MCP_HEALTH_RATE_LIMITER
        ? { limiter: env.MCP_HEALTH_RATE_LIMITER, retryAfterSeconds: RATE_LIMIT_PERIOD_SECONDS }
        : undefined,
      ownEndpoint: "https://mcp.nodewright.com/mcp",
      registryCache: registryCache.forRequest(waitUntil),
      resultCache: resultCache.forRequest(waitUntil),
      statusFetch: typeof env?.STATUS_WORKER?.fetch === "function"
        ? (input, init) => env.STATUS_WORKER.fetch(input, init)
        : undefined,
      analytics: createAnalytics(env?.MCP_ANALYTICS, { waitUntil, version: pkg.version, onError: logError }),
    });
  },
};
