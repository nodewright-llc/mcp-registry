#!/usr/bin/env node
// Builds the curated list of servers the status Worker tracks (spec §4.2) and
// the SQL that loads it into D1. Read-only against the official MCP Registry;
// it never writes anywhere except the two local files below.
//
//   node scripts/seed-tracked.mjs crawl [--max-pages 20] [--tier1-only]
//       Reads the registry (polite: one request at a time, 300 ms apart) and
//       writes status/tracked.json. Review and edit it by hand, then commit.
//   node scripts/seed-tracked.mjs sql
//       Turns status/tracked.json into status/seed.sql (git-ignored). Apply it
//       with (Ryan-only, changes the live database; agents never run it):
//         npx wrangler d1 execute nodewright-mcp-status --remote --file=seed.sql
//       Re-running is safe: metadata and tier are updated, slugs and check
//       history are kept, and known remotes are left alone.
//
// Tiers: 1 = the vendor's own namespace (OFFICIAL_NAMESPACES) or hand-added;
// 2 = active, has remotes, a repository, a title or description, updated in
// the last 180 days, and no test/sample/demo/example/template name; 3 = hand-
// added. Hard cap: 1,000 remotes. Edit "tier" in tracked.json to promote.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  OFFICIAL_NAMESPACES,
  isTestOrTemplateName,
  namespaceSearchesFor,
  officialVendorsOf,
  repoOwnerMismatch,
  publisherOf,
  registryFetch,
  setPackageVersion,
} from "../lib/core.mjs";
import { TIER2_MAX_AGE_DAYS, tierFor } from "../status/src/classify.mjs";
import { metadataOf } from "../status/src/daily.mjs";
import { hostOf } from "../status/src/scheduler.mjs";
import { assignSlugs } from "../status/src/slug.mjs";

export { tierFor };

const TRACKED_PATH = new URL("../status/tracked.json", import.meta.url);
const SEED_PATH = new URL("../status/seed.sql", import.meta.url);
const MAX_REMOTES = 1000;
const DELAY_MS = 300;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function trackedEntry(item, tier, reason) {
  const m = metadataOf(item);
  return {
    name: m.name,
    tier,
    reason,
    title: m.title,
    description: m.description,
    version: m.version,
    repositoryUrl: m.repository_url,
    ...(m.repoOwnerMatch === false && { repoOwnerMatch: false }),
    updatedAt: m.registry_updated_at,
    remotes: m.remotes,
  };
}

// Keeps tier 1 first, then tier 2 newest first, under the remote cap.
export function capTracked(entries, maxRemotes = MAX_REMOTES) {
  const sorted = [...entries].sort((a, b) => a.tier - b.tier || String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.name.localeCompare(b.name));
  const out = [];
  let remotes = 0;
  for (const e of sorted) {
    if (remotes + e.remotes.length > maxRemotes) continue;
    remotes += e.remotes.length;
    out.push(e);
  }
  return out.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
}

async function crawl({ maxPages = 20, tier1Only = false, nowMs = Date.now(), log = console.error } = {}) {
  const found = new Map();
  const add = (item, reason) => {
    const tier = tierFor(item, nowMs);
    const name = item?.server?.name;
    if (!tier || !name || found.has(name)) return;
    if (tier1Only && tier !== 1) return;
    found.set(name, trackedEntry(item, tier, reason));
  };
  const searches = namespaceSearchesFor([...new Set([...OFFICIAL_NAMESPACES.values()].flat())]);
  log(`Tier 1: ${searches.length} namespace searches`);
  for (const search of searches) {
    let cursor;
    for (let page = 0; page < 3; page++) {
      const body = await registryFetch("/servers", { search, version: "latest", limit: 100, cursor });
      for (const item of body?.servers ?? []) if (tierFor(item, nowMs) === 1) add(item, "official namespace");
      cursor = body?.metadata?.nextCursor || undefined;
      await sleep(DELAY_MS);
      if (!cursor) break;
    }
  }
  if (!tier1Only) {
    const since = new Date(nowMs - TIER2_MAX_AGE_DAYS * 24 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const body = await registryFetch("/servers", { version: "latest", limit: 100, updated_since: since, cursor });
      for (const item of body?.servers ?? []) add(item, "active, documented, updated in 180 days");
      cursor = body?.metadata?.nextCursor || undefined;
      log(`Tier 2: page ${page + 1}, ${found.size} candidates`);
      await sleep(DELAY_MS);
      if (!cursor) break;
    }
  }
  return capTracked([...found.values()]);
}

// --- SQL ----------------------------------------------------------------------

export function sqlString(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  // Control characters never belong in registry text shown on a page.
  return `'${String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/'/g, "''")}'`;
}

export function buildSeedSql(tracked, nowIso) {
  const servers = tracked.servers ?? [];
  const slugs = assignSlugs(servers.map((s) => s.name).sort());
  const lines = [
    "-- Generated by scripts/seed-tracked.mjs from status/tracked.json. Do not edit.",
    `-- ${servers.length} servers, generated ${nowIso}.`,
  ];
  for (const s of servers) {
    // Recompute from the stored repository URL too, so entries written before
    // the repoOwnerMatch flag existed are still caught.
    const mismatched = s.repoOwnerMatch === false || repoOwnerMismatch(s.name, s.repositoryUrl);
    const vendorKeys = mismatched ? [] : officialVendorsOf(s.name, s.repositoryUrl);
    let tier = [1, 2, 3].includes(s.tier) ? s.tier : 3;
    // A stale tier 1 on a mismatched entry would give a non-official server
    // the official monitoring priority. Demote it the way tierFor would.
    if (tier === 1 && mismatched) {
      const updated = Date.parse(s.updatedAt ?? "");
      const nowMs = Date.parse(nowIso);
      const fresh = Number.isFinite(updated) && Number.isFinite(nowMs) && nowMs - updated <= TIER2_MAX_AGE_DAYS * 24 * 3600_000;
      tier = fresh && s.repositoryUrl && (s.title || s.description) && !isTestOrTemplateName(s.name) ? 2 : 3;
    }
    const values = [
      s.name,
      slugs.get(s.name),
      s.title ?? null,
      s.description ?? null,
      publisherOf(s.name)?.label ?? null,
      vendorKeys.length ? 1 : 0,
      vendorKeys.length ? `,${vendorKeys.join(",")},` : "",
      s.version ?? null,
      s.repositoryUrl ?? null,
      s.updatedAt ?? null,
      tier,
      nowIso,
      nowIso,
    ].map(sqlString);
    lines.push(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, added_at, meta_updated_at) VALUES (${values.join(", ")})
  ON CONFLICT(name) DO UPDATE SET title = excluded.title, description = excluded.description, publisher = excluded.publisher, official = excluded.official, vendor_keys = excluded.vendor_keys, version = excluded.version, repository_url = excluded.repository_url, registry_updated_at = excluded.registry_updated_at, tier = excluded.tier, removed_at = NULL;`,
    );
    for (const r of s.remotes ?? []) {
      const host = hostOf(r.url);
      if (!host) continue;
      const rv = [s.name, r.url, r.transport === "sse" ? "sse" : "streamable-http", host, nowIso].map(sqlString);
      lines.push(`INSERT OR IGNORE INTO remotes (server_name, url, transport, host, next_check_at) VALUES (${rv.join(", ")});`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => rest.includes(name);
  const value = (name, fallback) => {
    const i = rest.indexOf(name);
    return i >= 0 && rest[i + 1] ? Number(rest[i + 1]) : fallback;
  };
  if (command === "crawl") {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    setPackageVersion(pkg.version);
    const servers = await crawl({ maxPages: value("--max-pages", 20), tier1Only: flag("--tier1-only") });
    const out = {
      note: "Curated list for the status Worker. Generated by scripts/seed-tracked.mjs crawl, then reviewed by hand. Registry text is untrusted third-party data.",
      generatedAt: new Date().toISOString(),
      servers,
    };
    writeFileSync(TRACKED_PATH, `${JSON.stringify(out, null, 2)}\n`);
    const remotes = servers.reduce((n, s) => n + s.remotes.length, 0);
    console.error(`Wrote ${fileURLToPath(TRACKED_PATH)}: ${servers.length} servers, ${remotes} remotes (tier 1: ${servers.filter((s) => s.tier === 1).length}).`);
  } else if (command === "sql") {
    const tracked = JSON.parse(readFileSync(TRACKED_PATH, "utf8"));
    writeFileSync(SEED_PATH, buildSeedSql(tracked, new Date().toISOString()));
    console.error(`Wrote ${fileURLToPath(SEED_PATH)} for ${tracked.servers.length} servers.`);
  } else {
    console.error("Usage: node scripts/seed-tracked.mjs crawl [--max-pages N] [--tier1-only] | sql");
    process.exitCode = 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
