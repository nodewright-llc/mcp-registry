// Compact map payload and grouping helpers. Public fields only: never copies
// security-signal columns even if a caller passes a full D1 row.

import { classifyServer, MAP_CATEGORIES } from "./map-categories.mjs";

const STATE_RANK = { up: 0, degraded: 1, down: 2, unknown: 3, blocked: 3 };

export function mapState(state) {
  return state === "up" || state === "degraded" || state === "down" ? state : "unknown";
}

export function compareMapServers(a, b) {
  const rank = (STATE_RANK[mapState(a.state)] ?? 3) - (STATE_RANK[mapState(b.state)] ?? 3);
  if (rank) return rank;
  const official = Number(!!b.official) - Number(!!a.official);
  if (official) return official;
  const an = String(a.title || a.name || "");
  const bn = String(b.title || b.name || "");
  return an.localeCompare(bn) || String(a.slug).localeCompare(String(b.slug));
}

export function emptyCounts() {
  return { up: 0, degraded: 0, down: 0, unknown: 0 };
}

export function addCount(counts, state) {
  const key = mapState(state);
  counts[key] += 1;
}

export function compactMapServer(server, health = {}) {
  return {
    slug: server.slug,
    remoteHost: server.remotes?.[0]?.host,
    title: server.title ?? null,
    name: server.name,
    state: mapState(server.state),
    category: classifyServer(server),
    official: !!server.official,
    uptime_7d: health.uptime_7d ?? server.uptime_7d ?? server.uptime7d ?? null,
    latency_ms: health.latency_ms ?? server.latency_ms ?? server.latencyMs ?? null,
  };
}

export function buildMapModel({ servers, health = new Map(), lastRun = null, nowMs }) {
  const visible = (servers ?? []).filter((s) => !s.opted_out);
  const items = visible.map((s) => compactMapServer(s, health.get(s.name) ?? {})).sort(compareMapServers);
  const counts = emptyCounts();
  const byCategory = new Map(MAP_CATEGORIES.map((c) => [c.id, { ...c, count: 0, counts: emptyCounts(), servers: [] }]));
  for (const item of items) {
    addCount(counts, item.state);
    const bucket = byCategory.get(item.category) ?? byCategory.get("other");
    bucket.count += 1;
    addCount(bucket.counts, item.state);
    bucket.servers.push(item);
  }
  const categories = MAP_CATEGORIES.map((c) => {
    const bucket = byCategory.get(c.id);
    return { id: c.id, name: c.name, count: bucket.count, counts: bucket.counts };
  });
  return {
    generatedAt: new Date(nowMs).toISOString(),
    lastRunAt: lastRun?.finished_at ?? null,
    total: items.length,
    counts,
    categories,
    servers: items,
    clusters: MAP_CATEGORIES.map((c) => byCategory.get(c.id)).filter((c) => c.count > 0),
  };
}

export function publicMapJson(model, notice) {
  return {
    notice,
    generatedAt: model.generatedAt,
    lastRunAt: model.lastRunAt,
    total: model.total,
    counts: model.counts,
    categories: model.categories,
    servers: model.servers.map((s) => ({
      slug: s.slug,
      title: s.title,
      name: s.name,
      state: s.state,
      category: s.category,
      official: s.official,
      uptime_7d: s.uptime_7d,
      latency_ms: s.latency_ms,
    })),
  };
}
