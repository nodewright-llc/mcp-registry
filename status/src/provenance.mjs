// Read-only provenance and diff JSON API (/status/api/provenance.json).
// Uses existing D1 tables (servers, remotes, optouts, slug_aliases, tool_changes)
// with zero schema migrations. Never selects or exposes private security-signal
// columns (security_flags_json, security_checked_at) or security_events.

import { ORIGIN } from "./config.mjs";
import { safeHttpsUrl, trackableRemotes } from "./daily.mjs";
import { UNTRUSTED_THIRD_PARTY_LABEL, repoOwnerMismatch } from "./core-bridge.mjs";
import { OPTOUT_HOST_SQL, getOptouts } from "./db.mjs";
import { isOptedOut } from "./scheduler.mjs";
import { registryFetch } from "./core-bridge.mjs";
import { toolWatchReady } from "./schema.mjs";
import { effectiveState, serverState } from "./state.mjs";
import { changeImpact } from "./tool-watch.mjs";


// Remotes are inserted and never deleted, so the remotes table keeps endpoints a
// publisher has since replaced. The current set is whatever the official registry
// lists for the server's latest version right now. Returns a Set of comparison
// keys, or null when the registry no longer lists the server (nothing is current).
function remoteKey(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    // Keep trailing slashes: /mcp and /mcp/ can be different endpoints, so a
    // replaced path must not stay eligible just because only the slash changed.
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

export async function defaultRegistryLookup(serverName) {
  const path = `/servers/${encodeURIComponent(serverName)}/versions/latest`;
  try {
    return await registryFetch(path);
  } catch (err) {
    if (err && err.status === 404) return null;
    throw err;
  }
}

async function loadCurrentRemoteKeys(serverNames, lookup, repoByServer = new Map()) {
  const out = new Map();
  await Promise.all(
    serverNames.map(async (name) => {
      const entry = await lookup(name);
      if (entry === null || entry === undefined) {
        out.set(name, new Set());
        return;
      }
      const server = entry && typeof entry === "object" && entry.server && typeof entry.server === "object" ? entry.server : entry;
      const official = entry?._meta?.["io.modelcontextprotocol.registry/official"];
      // Repository metadata from the same live registry record, so an owner
      // change is visible before the next daily sync updates D1.
      // A successfully fetched registry record is authoritative: an omitted
      // repository means the publisher removed it.
      if (server && typeof server === "object") {
        const liveRepo = typeof server.repository?.url === "string" ? server.repository.url : null;
        repoByServer.set(name, { known: true, url: liveRepo });
      }
      const keys = new Set();
      if (official?.status === "deleted") {
        out.set(name, keys);
        return;
      }
      for (const r of Array.isArray(server?.remotes) ? server.remotes : []) {
        const key = remoteKey(r?.url);
        if (key) keys.add(key);
      }
      out.set(name, keys);
    }),
  );
  return out;
}

function stripUrlSecrets(value) {
  if (typeof value !== "string") return value ?? null;
  try {
    const parsed = new URL(value);
    parsed.search = "";
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return null;
  }
}

function withLiveRepository(server, repoByServer) {
  const live = repoByServer.get(server.name);
  if (!live?.known) return server;
  // Keep the raw registry value for the ownership check, which also accepts
  // ssh, git, and http repository URLs. Output is sanitized separately.
  return { ...server, repository_url: live.url, repository_from_registry: true };
}

function onlyCurrentRemotes(remotes, currentKeys) {
  if (!currentKeys) return [];
  return remotes.filter((r) => {
    const key = remoteKey(r.url);
    return key !== null && currentKeys.has(key);
  });
}

export const PROVENANCE_MAX_BATCH = 50;
export const PROVENANCE_MAX_CHANGES = 20;
const MAX_QUERY_LEN = 512;

export function normalizeRemoteUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QUERY_LEN) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password || parsed.search) return null;
    parsed.hash = "";
    // Trailing slashes are kept so /mcp and /mcp/ resolve to their own rows.
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function parseProvenanceQuery(url) {
  const serverRaw = url.searchParams.get("server");
  const urlRaw = url.searchParams.get("url");
  const serversRaw = url.searchParams.get("servers");

  const provided = [serverRaw !== null, urlRaw !== null, serversRaw !== null].filter(Boolean).length;
  if (provided === 0) {
    return {
      error: "missing_query",
      status: 400,
      message: "Provide ?server=<name-or-slug>, ?url=<remote-url>, or ?servers=<a,b,c>.",
    };
  }
  if (provided > 1) {
    return {
      error: "ambiguous_query",
      status: 400,
      message: "Use only one of ?server=, ?url=, or ?servers= per request.",
    };
  }

  if (serverRaw !== null) {
    const q = serverRaw.trim();
    if (!q || q.length > MAX_QUERY_LEN) {
      return { error: "invalid_server", status: 400, message: "Provide a non-empty server name or slug." };
    }
    return { mode: "server", query: q };
  }

  if (urlRaw !== null) {
    const normalizedUrl = normalizeRemoteUrl(urlRaw);
    if (!normalizedUrl) {
      return { error: "invalid_url", status: 400, message: "Provide a valid http or https remote URL without embedded credentials." };
    }
    return { mode: "url", query: normalizedUrl, normalizedUrl };
  }

  const rawParts = serversRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (rawParts.length === 0) {
    return { error: "invalid_servers", status: 400, message: "Provide at least one server name or slug in ?servers=." };
  }
  const seen = new Set();
  const queries = [];
  for (const part of rawParts) {
    if (part.length > MAX_QUERY_LEN) {
      return { error: "invalid_servers", status: 400, message: "Server identifier exceeds maximum length." };
    }
    const key = part;
    if (!seen.has(key)) {
      seen.add(key);
      queries.push(part);
    }
  }
  if (queries.length > PROVENANCE_MAX_BATCH) {
    return {
      error: "too_many_servers",
      status: 400,
      message: `Batch lookup accepts at most ${PROVENANCE_MAX_BATCH} unique servers.`,
      max: PROVENANCE_MAX_BATCH,
    };
  }
  return { mode: "servers", queries };
}

export function provenanceCacheSuffix(url) {
  if (url.pathname !== "/status/api/provenance.json") return "";
  const parsed = parseProvenanceQuery(url);
  if (parsed.error) return "";
  const params = new URLSearchParams();
  if (parsed.mode === "server") params.set("server", parsed.query);
  else if (parsed.mode === "url") params.set("url", parsed.normalizedUrl);
  else if (parsed.mode === "servers") {
    params.set("servers", [...parsed.queries].sort().join(","));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

const SERVER_COLUMNS = `
  name, slug, title, publisher, official, version, repository_url,
  registry_updated_at, tier, opted_out
`;

function remoteColumnsSql(hasToolWatch) {
  const base = `
    id, server_name, url, transport, host, state,
    last_checked_at, backoff_until, last_auth_hint, last_http_status,
    last_state_change_at, last_latency_ms
  `;
  return hasToolWatch
    ? `${base}, spec_version, tool_count, list_hash, tools_checked_at`
    : base;
}

async function resolveServerByIdentifier(db, identifier) {
  const lower = identifier.toLowerCase();
  const { results: rows = [] } = await db
    .prepare(
      `SELECT ${SERVER_COLUMNS} FROM servers
       WHERE removed_at IS NULL
         AND (name = ?1 OR lower(name) = ?2 OR slug = ?2)
       ORDER BY (name = ?1) DESC, name
       LIMIT 3`,
    )
    .bind(identifier, lower)
    .all();
  const exact = rows.find((r) => r.name === identifier);
  if (exact) return exact;
  // A case-insensitive spelling that fits more than one server is ambiguous.
  if (rows.length === 1) return rows[0];
  if (rows.length > 1) return null;

  const aliased = await db
    .prepare(
      `SELECT s.name, s.slug, s.title, s.publisher, s.official, s.version, s.repository_url,
              s.registry_updated_at, s.tier, s.opted_out
       FROM slug_aliases a
       JOIN servers s ON s.name = a.name
       WHERE a.old_slug = ?1 AND s.removed_at IS NULL
       LIMIT 1`,
    )
    .bind(lower)
    .first();
  return aliased ?? null;
}

async function resolveServersBatch(db, queries) {
  const lowered = queries.map((q) => q.toLowerCase());
  const loweredJson = JSON.stringify(lowered);
  const [{ results: direct = [] }, { results: aliased = [] }] = await Promise.all([
    db
      .prepare(
        `SELECT ${SERVER_COLUMNS} FROM servers
         WHERE removed_at IS NULL
           AND (
             lower(name) IN (SELECT value FROM json_each(?1))
             OR slug IN (SELECT value FROM json_each(?1))
           )`,
      )
      .bind(loweredJson)
      .all(),
    db
      .prepare(
        `SELECT a.old_slug, s.name, s.slug, s.title, s.publisher, s.official, s.version, s.repository_url,
                s.registry_updated_at, s.tier, s.opted_out
         FROM slug_aliases a
         JOIN servers s ON s.name = a.name
         WHERE a.old_slug IN (SELECT value FROM json_each(?1)) AND s.removed_at IS NULL`,
      )
      .bind(loweredJson)
      .all(),
  ]);

  // Registry names are case-sensitive, so two names that differ only by case
  // are different servers. Index exact names first; a lowercase key is only a
  // fallback when it identifies exactly one server.
  const byExact = new Map();
  const byLower = new Map();
  const addLower = (key, row) => {
    const k = key.toLowerCase();
    if (!byLower.has(k)) byLower.set(k, row);
    else if (byLower.get(k) && byLower.get(k).name !== row.name) byLower.set(k, null); // ambiguous
  };
  for (const row of direct) {
    byExact.set(row.name, row);
    addLower(row.name, row);
    if (row.slug) addLower(row.slug, row);
  }
  for (const row of aliased) {
    const { old_slug, ...server } = row;
    addLower(old_slug, server);
  }

  const matched = [];
  const seenNames = new Set();
  const notFound = [];
  for (const q of queries) {
    const found = byExact.get(q) ?? byLower.get(q.toLowerCase()) ?? null;
    if (!found) {
      notFound.push(q);
    } else if (!seenNames.has(found.name)) {
      seenNames.add(found.name);
      matched.push(found);
    }
  }
  return { matched, notFound };
}

async function resolveServerByUrl(db, normalizedUrl) {
  const host = new URL(normalizedUrl).hostname.toLowerCase();
  const { results = [] } = await db
    .prepare(
      `SELECT s.name, s.slug, s.title, s.publisher, s.official, s.version, s.repository_url,
              s.registry_updated_at, s.tier, s.opted_out, r.url AS matched_url, r.host AS matched_host
       FROM remotes r
       JOIN servers s ON s.name = r.server_name
       WHERE lower(r.host) = ?1 AND s.removed_at IS NULL
       ORDER BY s.tier, s.name, r.id`,
    )
    .bind(host)
    .all();

  const candidates = [];
  const seen = new Set();
  for (const row of results) {
    const candidateKey = `${row.name}\n${row.matched_url}`;
    if (normalizeRemoteUrl(row.matched_url) === normalizedUrl && !seen.has(candidateKey)) {
      seen.add(candidateKey);
      const { matched_url, matched_host, ...server } = row;
      candidates.push({ server, matchedUrl: matched_url, matchedHost: matched_host });
    }
  }
  return candidates;
}

async function loadRemotesForServers(db, serverNames, hasToolWatch) {
  const byServer = new Map(serverNames.map((n) => [n, []]));
  if (serverNames.length === 0) return byServer;
  const { results = [] } = await db
    .prepare(
      `SELECT ${remoteColumnsSql(hasToolWatch)}
       FROM remotes
       WHERE server_name IN (SELECT value FROM json_each(?1))
       ORDER BY server_name, id`,
    )
    .bind(JSON.stringify(serverNames))
    .all();
  for (const r of results) {
    const list = byServer.get(r.server_name);
    if (list) list.push(r);
  }
  return byServer;
}

async function loadRecentChangesForServers(db, serverNames, optouts, hasToolWatch) {
  const byServer = new Map(serverNames.map((n) => [n, []]));
  if (!hasToolWatch || serverNames.length === 0) return byServer;
  try {
    const { results = [] } = await db
      .prepare(
        `WITH ranked AS (
           SELECT c.server_name, c.seen_at, c.spec_version, c.change_type, c.tool_name,
                  c.tool_hash, c.previous_hash, c.list_hash, c.previous_list_hash,
                  c.tool_count, c.fields_json, r.host,
                  ROW_NUMBER() OVER (PARTITION BY c.server_name ORDER BY c.seen_at DESC, c.id DESC) AS rn
           FROM tool_changes c
           JOIN remotes r ON r.id = c.remote_id
           WHERE c.server_name IN (SELECT value FROM json_each(?1))
             AND NOT (${OPTOUT_HOST_SQL("r.host")})
         )
         SELECT server_name, seen_at, spec_version, change_type, tool_name,
                tool_hash, previous_hash, list_hash, previous_list_hash,
                tool_count, fields_json, host
         FROM ranked
         WHERE rn <= ?2
         ORDER BY server_name, rn`,
      )
      .bind(JSON.stringify(serverNames), PROVENANCE_MAX_CHANGES)
      .all();

    for (const row of results) {
      if (isOptedOut(row.host, optouts)) continue;
      const list = byServer.get(row.server_name);
      if (!list || list.length >= PROVENANCE_MAX_CHANGES) continue;
      list.push({
        seen_at: row.seen_at,
        change_type: row.change_type,
        tool_name: row.tool_name,
        impact: changeImpact(row),
        spec_version: row.spec_version ?? null,
        tool_hash: row.tool_hash ?? null,
        previous_hash: row.previous_hash ?? null,
        list_hash: row.list_hash ?? null,
        previous_list_hash: row.previous_list_hash ?? null,
        tool_count: typeof row.tool_count === "number" ? row.tool_count : null,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table|no such column/i.test(msg)) return byServer;
    throw err;
  }
  return byServer;
}

function serializeProvenance(server, rawRemotes, recentChanges, optouts, nowMs, preferredUrl = null, forceOptedOut = false) {
  const all = rawRemotes.map((r) => ({ ...r, effective: effectiveState(r, server.tier, nowMs) }));
  const visible = all.filter((r) => !isOptedOut(r.host, optouts));
  const hostOptedOut = all.length > 0 && visible.length === 0;

  if (forceOptedOut || server.opted_out || hostOptedOut) {
    return {
      id: server.name,
      slug: server.slug,
      name: server.name,
      opted_out: true,
      note: "The owner asked not to be monitored.",
    };
  }

  const mismatch = repoOwnerMismatch(server.name, server.repository_url);
  const status = serverState(visible.map((r) => r.effective));
  const preferredNorm = preferredUrl ? normalizeRemoteUrl(preferredUrl) : null;
  const primary =
    (preferredNorm && visible.find((r) => normalizeRemoteUrl(r.url) === preferredNorm)) ||
    visible.find((r) => r.list_hash) ||
    visible.find((r) => r.effective === "up") ||
    visible[0] ||
    null;

  const observedCandidates = visible
    .flatMap((r) => [r.tools_checked_at, r.last_checked_at])
    .filter((v) => typeof v === "string" && v.length > 0)
    .sort();
  const observedAt = primary?.tools_checked_at ?? primary?.last_checked_at ?? observedCandidates.pop() ?? null;

  return {
    id: server.name,
    slug: server.slug,
    name: server.name,
    title: server.title ?? null,
    publisher: server.publisher ?? null,
    version: server.version ?? null,
    remote_url: primary?.url ?? null,
    repo_url: stripUrlSecrets(server.repository_from_registry ? safeHttpsUrl(server.repository_url) : server.repository_url ?? null),
    official: Boolean(server.official) && !mismatch,
    repo_owner_mismatch: Boolean(mismatch),
    tier: server.tier,
    status,
    auth_mode: primary?.last_auth_hint ?? null,
    tool_count: typeof primary?.tool_count === "number" ? primary.tool_count : null,
    schema_hash: primary?.list_hash ?? null,
    spec_version: primary?.spec_version ?? null,
    remotes: visible.map((r) => ({
      url: r.url,
      transport: r.transport,
      status: r.effective,
      auth_mode: r.last_auth_hint ?? null,
      tool_count: typeof r.tool_count === "number" ? r.tool_count : null,
      schema_hash: r.list_hash ?? null,
      spec_version: r.spec_version ?? null,
      tools_checked_at: r.tools_checked_at ?? null,
      last_checked_at: r.last_checked_at ?? null,
      last_state_change_at: r.last_state_change_at ?? null,
    })),
    recent_changes: recentChanges,
    observed_at: observedAt,
    status_url: `${ORIGIN}/status/${server.slug}`,
  };
}


// NodeWright's own hosted server (io.github.nodewright-llc/mcp-registry,
// https://mcp.nodewright.com/mcp) is listed in the official registry, but the
// status seed predates it and discovery backfill has not reached it yet, so it
// can be missing from D1. Until discovery tracks it, answer lookups for this
// one server from its live official registry record instead of 404.
export const OWN_SERVER_NAME = "io.github.nodewright-llc/mcp-registry";
export const OWN_SERVER_SLUG = "io-github-nodewright-llc--mcp-registry";
export const OWN_SERVER_URL = "https://mcp.nodewright.com/mcp";

function isOwnServerIdentifier(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === OWN_SERVER_NAME || v === OWN_SERVER_SLUG;
}

async function ownServerFallbackRecord(registryLookup, optouts, nowMs, preferredUrl = null) {
  if (isOptedOut("mcp.nodewright.com", optouts)) return null;
  let entry;
  try {
    entry = await registryLookup(OWN_SERVER_NAME);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;
  const server = entry.server && typeof entry.server === "object" ? entry.server : entry;
  const status = entry._meta?.["io.modelcontextprotocol.registry/official"]?.status;
  if (status === "deleted" || status === "deprecated") return null;
  if (server?.name !== OWN_SERVER_NAME) return null;
  const safeUrls = new Set(trackableRemotes(server.remotes).map((r) => r.url));
  const remotes = (Array.isArray(server?.remotes) ? server.remotes : [])
    .filter((r) => typeof r?.url === "string" && safeUrls.has(r.url.trim()) && normalizeRemoteUrl(r.url))
    .map((r) => ({
      url: r.url.trim(),
      transport: String(r.type).toLowerCase() === "sse" ? "sse" : "streamable-http",
      host: new URL(r.url.trim()).hostname.toLowerCase(),
      state: "unknown",
    }));
  if (!remotes.some((r) => normalizeRemoteUrl(r.url) === OWN_SERVER_URL)) return null;
  const row = {
    name: OWN_SERVER_NAME,
    slug: OWN_SERVER_SLUG,
    title: typeof server.title === "string" ? server.title : null,
    publisher: null,
    official: 1,
    version: typeof server.version === "string" ? server.version : null,
    repository_url: typeof server.repository?.url === "string" ? server.repository.url : null,
    repository_from_registry: true,
    tier: 1,
    opted_out: 0,
  };
  return serializeProvenance(row, remotes, [], optouts, nowMs, preferredUrl);
}

function ownServerResponse(record, generatedAt) {
  return {
    status: 200,
    body: {
      notice: UNTRUSTED_THIRD_PARTY_LABEL,
      generated_at: generatedAt,
      server: record,
      servers: [record],
      not_found: [],
    },
  };
}

export async function queryProvenance(db, parsed, nowMs, { registryLookup = defaultRegistryLookup } = {}) {
  const generatedAt = new Date(nowMs).toISOString();
  const repoByServer = new Map();
  const [optouts, watchState] = await Promise.all([getOptouts(db), toolWatchReady(db)]);
  const hasToolWatch = Boolean(watchState?.watch);

  if (parsed.mode === "server") {
    const server = await resolveServerByIdentifier(db, parsed.query);
    if (!server) {
      if (isOwnServerIdentifier(parsed.query)) {
        const stored = await db.prepare("SELECT opted_out, removed_at FROM servers WHERE name = ?1").bind(OWN_SERVER_NAME).first();
        const own = stored ? null : await ownServerFallbackRecord(registryLookup, optouts, nowMs);
        if (own) return ownServerResponse(own, generatedAt);
      }
      return { status: 404, maxAge: 60, body: { error: "not_found" } };
    }
    const [remotesMap, changesMap, currentKeys] = await Promise.all([
      loadRemotesForServers(db, [server.name], hasToolWatch),
      loadRecentChangesForServers(db, [server.name], optouts, hasToolWatch),
      server.opted_out ? Promise.resolve(new Map()) : loadCurrentRemoteKeys([server.name], registryLookup, repoByServer),
    ]);
    const record = serializeProvenance(
      withLiveRepository(server, repoByServer),
      server.opted_out ? [] : onlyCurrentRemotes(remotesMap.get(server.name) ?? [], currentKeys.get(server.name)),
      changesMap.get(server.name) ?? [],
      optouts,
      nowMs,
    );
    return {
      status: 200,
      body: {
        notice: UNTRUSTED_THIRD_PARTY_LABEL,
        generated_at: generatedAt,
        server: record,
        servers: [record],
        not_found: [],
      },
    };
  }

  if (parsed.mode === "url") {
    const candidates = await resolveServerByUrl(db, parsed.normalizedUrl);
    if (candidates.length === 0) {
      if (parsed.normalizedUrl === OWN_SERVER_URL) {
        // A stored NodeWright server row with no stored remote still owns its
        // opt-out and removal state, so do not answer around it.
        const stored = await db.prepare("SELECT opted_out, removed_at FROM servers WHERE name = ?1").bind(OWN_SERVER_NAME).first();
        const own = stored ? null : await ownServerFallbackRecord(registryLookup, optouts, nowMs, OWN_SERVER_URL);
        if (own) return ownServerResponse(own, generatedAt);
      }
      return { status: 404, maxAge: 0, body: { error: "not_found" } };
    }
    // Historical remotes stay in D1, so the first stored match may belong to a
    // server that has since replaced this endpoint. Prefer a candidate whose
    // registry entry still lists the URL; keep opted-out matches hidden.
    let found = null;
    let matchedOptedOut = false;
    let currentRemotes = [];
    for (const candidate of candidates) {
      const candidateOptedOut = isOptedOut(candidate.matchedHost, optouts);
      if (candidateOptedOut || candidate.server.opted_out) {
        if (!found) {
          found = candidate;
          matchedOptedOut = candidateOptedOut;
          currentRemotes = [];
        }
        continue;
      }
      const [remotesMap, currentKeys] = await Promise.all([
        loadRemotesForServers(db, [candidate.server.name], hasToolWatch),
        loadCurrentRemoteKeys([candidate.server.name], registryLookup, repoByServer),
      ]);
      const current = onlyCurrentRemotes(remotesMap.get(candidate.server.name) ?? [], currentKeys.get(candidate.server.name));
      const matchedKey = remoteKey(candidate.matchedUrl);
      if (current.some((r) => remoteKey(r.url) === matchedKey)) {
        found = candidate;
        matchedOptedOut = false;
        currentRemotes = current;
        break;
      }
    }
    if (!found || (!matchedOptedOut && !found.server.opted_out && currentRemotes.length === 0)) {
      // The URL only matches remotes the publishers have since replaced.
      return { status: 404, maxAge: 0, body: { error: "not_found" } };
    }
    const changesMap = matchedOptedOut || found.server.opted_out
      ? new Map()
      : await loadRecentChangesForServers(db, [found.server.name], optouts, hasToolWatch);
    const record = serializeProvenance(
      withLiveRepository(found.server, repoByServer),
      currentRemotes,
      changesMap.get(found.server.name) ?? [],
      optouts,
      nowMs,
      found.matchedUrl,
      matchedOptedOut,
    );
    return {
      status: 200,
      body: {
        notice: UNTRUSTED_THIRD_PARTY_LABEL,
        generated_at: generatedAt,
        server: record,
        servers: [record],
        not_found: [],
      },
    };
  }

  const { matched, notFound } = await resolveServersBatch(db, parsed.queries);
  const names = matched.map((s) => s.name);
  const lookupNames = matched.filter((s) => !s.opted_out).map((s) => s.name);
  const [remotesMap, changesMap, currentKeys] = await Promise.all([
    loadRemotesForServers(db, names, hasToolWatch),
    loadRecentChangesForServers(db, names, optouts, hasToolWatch),
    loadCurrentRemoteKeys(lookupNames, registryLookup, repoByServer),
  ]);
  const records = matched.map((s) =>
    serializeProvenance(
      withLiveRepository(s, repoByServer),
      s.opted_out ? [] : onlyCurrentRemotes(remotesMap.get(s.name) ?? [], currentKeys.get(s.name)),
      changesMap.get(s.name) ?? [],
      optouts,
      nowMs,
    ),
  );
  let missing = notFound;
  if (notFound.some(isOwnServerIdentifier) && !matched.some((s) => s.name === OWN_SERVER_NAME)) {
    const stored = await db.prepare("SELECT opted_out, removed_at FROM servers WHERE name = ?1").bind(OWN_SERVER_NAME).first();
    const own = stored ? null : await ownServerFallbackRecord(registryLookup, optouts, nowMs);
    if (own) {
      records.push(own);
      missing = notFound.filter((q) => !isOwnServerIdentifier(q));
    }
  }
  return {
    status: 200,
    body: {
      notice: UNTRUSTED_THIRD_PARTY_LABEL,
      generated_at: generatedAt,
      servers: records,
      not_found: missing,
    },
  };
}
