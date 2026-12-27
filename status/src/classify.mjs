// Tier rules shared by the seed script and daily auto-discovery.
// 1 = official vendor namespace with a trackable remote; 2 = active,
// documented, has a repository, updated in the last 180 days, not a
// test/sample/demo/example/template name; 3 = other trackable remotes
// (long-tail / newly discovered / unverified); otherwise null.

import { isTestOrTemplateName, officialVendorsOf, toListRelease } from "./core-bridge.mjs";
import { metadataOf } from "./daily.mjs";

export const TIER2_MAX_AGE_DAYS = 180;

// Registry lifecycle from `_meta["io.modelcontextprotocol.registry/official"].status`.
export function registryStatus(item) {
  return toListRelease(item).status ?? null;
}

// The tier a registry item qualifies for by rule, or null.
export function tierFor(item, nowMs) {
  const m = metadataOf(item);
  if (!m.name || m.deleted || m.remotes.length === 0) return null;
  if (officialVendorsOf(m.name).length > 0) return 1;
  if (isTestOrTemplateName(m.name)) return null;
  const updated = Date.parse(m.registry_updated_at ?? "");
  const fresh = Number.isFinite(updated) && nowMs - updated <= TIER2_MAX_AGE_DAYS * 24 * 3600_000;
  if (fresh && m.repository_url && (m.title || m.description)) return 2;
  return 3;
}
