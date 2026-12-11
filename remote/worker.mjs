// Cloudflare Workers entry for the remote MCP endpoint. wrangler bundles this
// file with esbuild, which inlines package.json, so the version comes from the
// same place as the npm package. Deploy config: wrangler.toml at the repo root.
//
// Free-plan protections, both configured in wrangler.toml:
// - env.MCP_RATE_LIMITER (Cloudflare's rate-limit binding): per client IP, per
//   Cloudflare location. Over the limit gets HTTP 429 with Retry-After.
// - 5-minute caches (remote/registry-cache.mjs) of registry GET responses and
//   of finished search_servers results: in memory per isolate, plus
//   caches.default once on a custom domain.

import pkg from "../package.json";
import { setPackageVersion } from "../lib/core.mjs";
import { handleMcpHttp } from "./http.mjs";
import { createRegistryCache, createSearchResultCache } from "./registry-cache.mjs";

setPackageVersion(pkg.version);

// Keep in step with [ratelimits.simple] period in wrangler.toml.
const RATE_LIMIT_PERIOD_SECONDS = 60;

// One of each per isolate, so warm requests share the memory layers.
const registryCache = createRegistryCache();
const resultCache = createSearchResultCache();

function logError(err) {
  console.error("mcp-registry: internal error:", err instanceof Error ? err.stack || err.message : String(err));
}

export default {
  async fetch(request, env, ctx) {
    const waitUntil = ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : undefined;
    return handleMcpHttp(request, {
      onError: logError,
      rateLimit: env?.MCP_RATE_LIMITER
        ? { limiter: env.MCP_RATE_LIMITER, retryAfterSeconds: RATE_LIMIT_PERIOD_SECONDS }
        : undefined,
      registryCache: registryCache.forRequest(waitUntil),
      resultCache: resultCache.forRequest(waitUntil),
    });
  },
};
