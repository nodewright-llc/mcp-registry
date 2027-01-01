// HTTP routes of the status Worker (served on mcp.nodewright.com/status*,
// /sitemap*.xml and /robots.txt). GET and HEAD only (plus OPTIONS for the JSON
// API). Lowercase, no-trailing-slash URLs are canonical; anything else 301s.
// Rendered responses are cached in caches.default (when available) keyed by
// the canonical URL without the query string, so query strings can't bust it.
// Requests the cache did not answer are counted per client (rate-limit.mjs).

import { OFFICIAL_NAMESPACES, UNTRUSTED_THIRD_PARTY_LABEL } from "./core-bridge.mjs";
import { handleAlertsRequest, isAlertsPath } from "./alerts-setup.mjs";
import { CACHE_TTL, DAILY_RETENTION_DAYS, ORIGIN, SUMMARY_MAX_PAGE_SIZE, SUMMARY_PAGE_SIZE } from "./config.mjs";
import {
  getDaily,
  getLastRun,
  getOptouts,
  getRelated,
  getRemoteStats,
  getRemotes,
  getServerBySlug,
  getToolHistory,
  groupServers,
  isIndexable,
  listCorrections,
  listSummaryPage,
  listToolChanges,
  listTracked,
  listTrackedHosts,
  summaryCounts,
  summaryHealth,
  recentBreakingServers,
} from "./db.mjs";
import { failureReason, uptimePercent } from "./failure.mjs";
import { keyIdFromPublicKey, publicKeyFromPem, signatureHeaders } from "./feed-sign.mjs";
import { changesAtom, changesFeed, changesRss, feedNextUrl, historyFeed } from "./feeds.mjs";
import { esc } from "./html.mjs";
import { WEBMCP_ORIGIN_TRIAL, webmcpResponse } from "../../remote/webmcp.mjs";
import { MAP_CATEGORY_IDS } from "./map-categories.mjs";
import { addCount, emptyCounts, buildMapModel, publicMapJson } from "./map-data.mjs";
import { blank, faviconResponse, isFaviconHost } from "./map-favicon.mjs";
import { displayName, MAP_JS, renderMap } from "./map-page.mjs";
import { LOCK_COPY_JS, OVERVIEW_SHEET_CSS, renderAbout, renderCorrections, renderError, renderNotFound, renderOverview, renderPricing, renderServerPage, renderVendorPage } from "./pages.mjs";
import { parseProvenanceQuery, provenanceCacheSuffix, queryProvenance } from "./provenance.mjs";
import { clientKey, createRateLimiter } from "./rate-limit.mjs";
import { isOptedOut } from "./scheduler.mjs";
import { STATE_LABEL, checkIntervalLabel, effectiveState, headlineRemotes, mainRemotes, serverStateOf } from "./state.mjs";
import { isValidSlug } from "./slug.mjs";

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

// Only the map allows the inline filter script by hash.
async function mapCsp() {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(MAP_JS));
  const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

// /status loads the mcp-lock copy button script and overview.css from its own origin.
const OVERVIEW_CSP =
  "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function respond(body, { status = 200, type = "text/html; charset=utf-8", maxAge = 0, cors = false, extra = {} } = {}) {
  const headers = new Headers({ "content-type": type, ...SECURITY_HEADERS, ...extra });
  headers.set("cache-control", maxAge > 0 ? `public, max-age=${maxAge}` : "no-store");
  if (cors) {
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
  }
  return new Response(body, { status, headers });
}

const html = (body, maxAge, extra = {}) => respond(body, { maxAge, extra });
const json = (data, { status = 200, maxAge = CACHE_TTL.api } = {}) =>
  respond(JSON.stringify(data, null, 2), { status, type: "application/json; charset=utf-8", maxAge, cors: true });

function redirect(path, status = 301) {
  return new Response(null, { status, headers: { location: `${ORIGIN}${path}`, "cache-control": "public, max-age=86400" } });
}

// Loads every tracked server with display state. One D1 query plus optouts.
async function loadServers(db, nowMs, { descriptions = true } = {}) {
  const [rows, optouts] = await Promise.all([listTracked(db, { descriptions }), getOptouts(db)]);
  return groupServers(rows).map((s) => decorate(s, nowMs, optouts));
}

export function parseSummaryPage(url) {
  const pageRaw = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const sizeText = url.searchParams.get("pageSize") ?? url.searchParams.get("limit");
  let pageSize = SUMMARY_PAGE_SIZE;
  if (sizeText) {
    const n = Number(sizeText);
    if (Number.isInteger(n) && n >= 1) pageSize = Math.min(SUMMARY_MAX_PAGE_SIZE, n);
  }
  return { page, pageSize };
}

export function summaryCacheSuffix(url) {
  if (url.pathname !== "/status/api/summary.json") return "";
  const { page, pageSize } = parseSummaryPage(url);
  return `?page=${page}&pageSize=${pageSize}`;
}

function decorate(server, nowMs, optouts) {
  const all = server.remotes.map((r) => ({ ...r, effective: effectiveState(r, server.tier, nowMs) }));
  const remotes = all.filter((r) => !isOptedOut(r.host, optouts));
  const hostOptedOut = all.length > 0 && remotes.length === 0;
  const state = serverStateOf(remotes);
  const headline = headlineRemotes(remotes);
  const changes = headline.map((r) => r.last_state_change_at).filter(Boolean).sort();
  const checked = remotes.map((r) => r.last_checked_at).filter(Boolean).sort();
  return {
    ...server,
    remotes,
    opted_out: server.opted_out || hostOptedOut ? 1 : 0,
    state,
    authHint: headline.find((r) => r.effective === "up")?.last_auth_hint ?? null,
    lastChange: changes.pop() ?? null,
    lastChecked: checked.pop() ?? null,
    failureReason: headline.map((r) => failureReason(r, r.effective)).find(Boolean) ?? null,
    indexable: isIndexable(server, remotes, nowMs, { hostOptedOut }),
  };
}

// --- robots / sitemap ------------------------------------------------------------

export function robotsTxt() {
  const rules = ["Allow: /status", "Disallow: /status/api/", "Disallow: /mcp"].join("\n");
  return `# NodeWright MCP status. If Cloudflare's managed robots.txt (content signals)
# is enabled on the zone, Cloudflare adds its block to this file.
User-agent: Googlebot
${rules}

User-agent: *
Crawl-delay: 10
${rules}

Sitemap: ${ORIGIN}/sitemap.xml
`;
}

export function sitemapIndex(nowIso) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<sitemap><loc>${ORIGIN}/sitemap-status.xml</loc><lastmod>${esc(nowIso.slice(0, 10))}</lastmod></sitemap>
</sitemapindex>
`;
}

// Only indexable server pages, with lastmod = last meaningful change (a state
// change or a metadata update), never the last check.
export function sitemapStatus(servers) {
  const urls = [
    { loc: `${ORIGIN}/status`, lastmod: null },
    { loc: `${ORIGIN}/status/map`, lastmod: null },
    { loc: `${ORIGIN}/status/about`, lastmod: null },
    { loc: `${ORIGIN}/status/corrections`, lastmod: null },
    { loc: `${ORIGIN}/status/pricing`, lastmod: null },
  ];
  const vendorKeys = new Set();
  for (const s of servers.filter((x) => x.indexable && !x.opted_out)) {
    const lastmod = [s.lastChange, s.meta_updated_at, s.registry_updated_at].filter(Boolean).sort().pop() ?? null;
    urls.push({ loc: `${ORIGIN}/status/${s.slug}`, lastmod });
    for (const k of String(s.vendor_keys || "").split(",").filter(Boolean)) vendorKeys.add(k);
  }
  for (const k of [...vendorKeys].sort()) urls.push({ loc: `${ORIGIN}/status/vendor/${k}`, lastmod: null });
  const body = urls
    .map((u) => `<url><loc>${esc(u.loc)}</loc>${u.lastmod ? `<lastmod>${esc(String(u.lastmod).slice(0, 10))}</lastmod>` : ""}</url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`;
}

// --- badge -----------------------------------------------------------------------

const BADGE_COLOR = { up: "#2e9b4f", degraded: "#d9a400", down: "#c83737", unknown: "#888", blocked: "#888" };

export function badgeSvg(state) {
  const label = (STATE_LABEL[state] ?? "Unknown").toLowerCase();
  const left = "MCP status";
  const lw = 74;
  const rw = 8 + label.length * 7;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="20" role="img" aria-label="${esc(left)}: ${esc(label)}"><title>${esc(left)}: ${esc(label)}</title><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${rw}" height="20" fill="${BADGE_COLOR[state] ?? "#888"}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="6" y="14">${esc(left)}</text><text x="${lw + 4}" y="14">${esc(label)}</text></g></svg>`;
}

// --- JSON ------------------------------------------------------------------------

function publicRemote(r, stats) {
  const s = stats?.get(r.id);
  return {
    url: r.url,
    transport: r.transport,
    state: r.effective,
    authHint: r.last_auth_hint ?? null,
    httpStatus: r.last_http_status ?? null,
    latencyMs: r.last_latency_ms ?? null,
    lastCheckedAt: r.last_checked_at ?? null,
    lastStateChangeAt: r.last_state_change_at ?? null,
    failure_reason: failureReason(r, r.effective),
    latency_ms: r.last_latency_ms ?? null,
    first_checked_at: r.first_checked_at ?? null,
    ...(s
      ? {
          uptime24h: s.checks24 ? s.ok24 / s.checks24 : null,
          uptime7d: s.checks7 ? s.ok7 / s.checks7 : null,
          uptime_7d: uptimePercent(s.ok7, s.checks7),
          uptime_30d: uptimePercent(s.ok30, s.checks30),
          checks_24h: s.checks24,
          checks_7d: s.checks7,
          checks_30d: s.checks30,
          p50LatencyMs24h: s.p50,
        }
      : {}),
  };
}

// --- server page data ------------------------------------------------------------

async function loadServerPage(db, slug, nowMs) {
  const { server, redirectTo } = await getServerBySlug(db, slug);
  if (!server) return { redirectTo };
  if (server.removed_at) return { removed: true };
  const [remoteRows, optouts] = await Promise.all([getRemotes(db, server.name), getOptouts(db)]);
  const d = decorate({ ...server, remotes: remoteRows }, nowMs, optouts);
  // decorate() keeps the full remote rows (consecutive_failures etc.).
  const ids = d.remotes.map((r) => r.id);
  const [stats, daily, related, history] = await Promise.all([
    getRemoteStats(db, ids, nowMs),
    getDaily(db, mainRemotes(d.remotes).map((r) => r.id), nowMs),
    getRelated(db, server.vendor_keys, server.name),
    getToolHistory(db, server.name),
  ]);
  return { server: d, stats, daily, related, toolChanges: history.changes };
}

function floorMinuteIso(ms) {
  return new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
}

// since is a window start. Rounding it to a minute widens the window by less
// than a minute and keeps arbitrary timestamps from each becoming a cache entry.
// before is a cursor. Rounding it skips events between the minute start and
// the cursor, so the query and the cache key both keep the exact instant.
function minuteFeedInstant(text, nowMs) {
  if (!text || text.length > 40) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  return floorMinuteIso(Math.min(ms, nowMs));
}

function exactFeedInstant(text) {
  if (!text || text.length > 40) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseSince(url, fallback, nowMs) {
  const text = url.searchParams.get("since");
  const parsed = minuteFeedInstant(text, nowMs);
  if (!parsed || Date.parse(text) > nowMs) return floorMinuteIso(Date.parse(fallback));
  const oldest = floorMinuteIso(nowMs - DAILY_RETENTION_DAYS * 24 * 3600_000);
  return parsed < oldest ? oldest : parsed;
}

function parseFeedLimit(url) {
  const text = url.searchParams.get("limit");
  if (!text) return 100;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) return 100;
  return Math.min(100, n);
}

// Cache key for the paged JSON feed. Only the parsed paging fields, so an
// extra query parameter cannot create a new cache entry or change the page.
// Atom and RSS ignore the query string. since is a minute bucket. before and
// before_id stay exact, so two cursors never share a response.
export function feedCacheSuffix(url, nowMs = Date.now()) {
  if (url.pathname !== "/status/feeds/changes.json") return "";
  const params = new URLSearchParams();
  if (url.searchParams.get("since")) {
    const fallback = floorMinuteIso(nowMs - Math.min(7, DAILY_RETENTION_DAYS) * 24 * 3600_000);
    params.set("since", parseSince(url, fallback, nowMs));
  }
  const before = exactFeedInstant(url.searchParams.get("before"));
  if (before) params.set("before", before);
  const idText = url.searchParams.get("before_id");
  if (idText && /^\d+$/.test(idText)) params.set("before_id", String(Number(idText)));
  const limitText = url.searchParams.get("limit");
  if (limitText && /^\d+$/.test(limitText)) {
    const n = Math.min(100, Math.max(1, Number(limitText)));
    if (n !== 100) params.set("limit", String(n));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

function parseFeedCursor(url) {
  const before = exactFeedInstant(url.searchParams.get("before"));
  if (!before) return null;
  const idText = url.searchParams.get("before_id");
  const beforeId = idText && /^\d+$/.test(idText) ? Number(idText) : null;
  return { before, beforeId };
}

// --- router ------------------------------------------------------------------------

const SLICE_PATH = "/status/api/map/slice.json";
const PAGE_SIZE = 50;
let snapshot;
let trackedHosts;
const defaultLimiter = createRateLimiter();

// Tracked endpoint hosts and their parent domains (mcp.example.com also allows
// example.com). Kept for one page lifetime, so made-up hosts cost no query.
async function isTrackedHost(db, host, nowMs) {
  const age = nowMs - trackedHosts?.time;
  if (trackedHosts?.db !== db || !(age >= 0 && age < CACHE_TTL.page * 1000)) {
    const hosts = new Set();
    for (const tracked of await listTrackedHosts(db)) {
      const labels = tracked.split(".");
      for (let i = 0; i <= labels.length - 2; i++) hosts.add(labels.slice(i).join("."));
    }
    trackedHosts = { db, time: nowMs, hosts };
  }
  return trackedHosts.hosts.has(host);
}

// The limits one request counts against. Stripe's webhook is not limited: it is
// signature checked, and a refused event would delay a billing change.
function rateLimitBuckets(path) {
  if (path === "/status/alerts/stripe") return [];
  if (path === "/status/alerts/claim") return ["general", "claim"];
  if (path === "/status/api/provenance.json") return ["general", "provenance"];
  if (path.startsWith("/status/map/favicon/")) return ["general", "favicon"];
  return ["general"];
}

function rateLimited(request, path, limiter, nowMs) {
  const client = clientKey(request);
  let retryAfter = 0;
  for (const bucket of rateLimitBuckets(path.toLowerCase().replace(/\/+$/, ""))) {
    retryAfter = Math.max(retryAfter, limiter.hit(bucket, client, nowMs));
  }
  if (!retryAfter) return null;
  const extra = { "retry-after": String(retryAfter) };
  const body = path.startsWith("/status/api/") || path.startsWith("/status/feeds/")
    ? { text: JSON.stringify({ error: "rate_limited" }), type: "application/json; charset=utf-8", cors: true }
    : { text: "Too many requests", type: "text/plain; charset=utf-8", cors: false };
  return respond(request.method.toUpperCase() === "HEAD" ? null : body.text, { status: 429, type: body.type, cors: body.cors, extra });
}

function parseSlice(params) {
  const key = params.has("category") ? "category" : "state";
  const value = params.get(key);
  if (!(key === "category" ? MAP_CATEGORY_IDS : ["up", "degraded", "down", "unknown"]).includes(value)) return null;
  if (params.size !== (params.has("page") ? 2 : 1)) return null;
  const raw = params.get("page") ?? "1";
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) return null;
  return { key, value, page: Number(raw) };
}

async function mapSnapshot(db, nowMs, { reuse = false } = {}) {
  const lastRun = await getLastRun(db);
  const age = nowMs - snapshot?.time;
  if (reuse && snapshot?.db === db && snapshot.model.lastRunAt === (lastRun?.finished_at ?? null)
      && age >= 0 && age < CACHE_TTL.page * 1000) return snapshot.model;

  const rows = await loadServers(db, nowMs, { descriptions: true });
  const { total, counts, categories, lastRunAt, servers } = buildMapModel({ servers: rows, lastRun, nowMs });
  // Stable sort keeps official and alphabetical order within each state.
  const priority = { down: 0, degraded: 1, up: 2, unknown: 3 };
  const compact = servers.map(({ slug, name, title, state, category, official }) =>
    ({ slug, name, title, state, category, official })).sort((a, b) => priority[a.state] - priority[b.state]);
  const model = { total, counts, categories, lastRunAt, servers: compact };
  snapshot = { db, time: nowMs, model };
  return model;
}

async function mapSlice(db, nowMs, slice) {
  if (!slice) return json({ error: "bad_request" }, { status: 400, maxAge: 0 });
  const { key, value, page } = slice;
  const model = await mapSnapshot(db, nowMs, { reuse: true });
  const matches = model.servers.filter(s => s[key] === value);
  const counts = emptyCounts();
  const frequencies = new Map();
  for (const s of matches) {
    addCount(counts, s.state);
    const label = displayName(s);
    frequencies.set(label, (frequencies.get(label) ?? 0) + 1);
  }
  const pages = Math.ceil(matches.length / PAGE_SIZE);
  if (page > Math.max(1, pages)) return json({ error: "bad_request" }, { status: 400, maxAge: 0 });
  const items = matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const health = items.length ? await summaryHealth(db, items.map(s => s.name), nowMs) : new Map();
  const servers = items.map(s => {
    const metrics = health.get(s.name);
    const label = displayName(s);
    const title = frequencies.get(label) > 1 ? `${label} (${s.name})` : label;
    return { ...s, title, uptime_7d: metrics?.uptime_7d ?? null, checks_7d: metrics?.checks_7d ?? 0, latency_ms: metrics?.latency_ms ?? null, timed_out: metrics?.failure_reason === "Timeout" };
  });
  return respond(JSON.stringify({
    notice: UNTRUSTED_THIRD_PARTY_LABEL, generatedAt: new Date(nowMs).toISOString(),
    lastRunAt: model.lastRunAt, filter: { [key]: value }, page, pageSize: PAGE_SIZE,
    pages, total: matches.length, counts, servers,
  }), { type: "application/json; charset=utf-8", cors: true, maxAge: CACHE_TTL.slice });
}

// Parsed fields only, so parameter order cannot create a second entry. A slice
// that does not parse is answered with 400 and never cached.
function sliceCacheSuffix(url) {
  const slice = parseSlice(url.searchParams);
  return slice && `?${slice.key}=${slice.value}&page=${slice.page}`;
}

export async function route(request, env, { now = () => Date.now(), registryLookup } = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const isApi = path.startsWith("/status/api/");

  if (method === "OPTIONS" && isApi) return respond(null, { status: 204, cors: true, maxAge: 86400 });
  if (method !== "GET" && method !== "HEAD") {
    return respond("Method not allowed", { status: 405, type: "text/plain; charset=utf-8", extra: { allow: "GET, HEAD" } });
  }

  // Canonical form: lowercase, no trailing slash.
  let canonical = path.toLowerCase();
  if (canonical.length > 1 && canonical.endsWith("/")) canonical = canonical.replace(/\/+$/, "");
  if (canonical !== path) return redirect(canonical || "/status");

  if (path === "/robots.txt") return respond(robotsTxt(), { type: "text/plain; charset=utf-8", maxAge: CACHE_TTL.robots });
  if (path === "/status/webmcp.js") return webmcpResponse(method);
  if (path === "/status/lock.js") {
    return respond(LOCK_COPY_JS, { type: "text/javascript; charset=utf-8", maxAge: CACHE_TTL.page });
  }
  if (path === "/status/overview.css") {
    return respond(OVERVIEW_SHEET_CSS, { type: "text/css; charset=utf-8", maxAge: CACHE_TTL.page });
  }
  if (path === "/status/pricing") {
    return html(renderPricing(), CACHE_TTL.page);
  }
  if (path === "/status/about") {
    return html(renderAbout({ publicKey: publicKeyFromPem(env?.FEED_SIGNING_PRIVATE_KEY) }).html, 300);
  }
  if (path === "/status/sitemap.xml") return redirect("/sitemap-status.xml");
  if (path === "/status/feeds/public-key.txt") {
    const publicKey = publicKeyFromPem(env?.FEED_SIGNING_PRIVATE_KEY);
    const body = publicKey ? `${publicKey}\n` : "unsigned\n";
    return respond(body, { type: "text/plain; charset=utf-8", maxAge: 300, cors: true });
  }

  const db = env?.STATUS_DB;
  if (!db) return respond(renderError(), { status: 503, extra: { "retry-after": "300" } });
  const nowMs = now();

  const favicon = /^\/status\/map\/favicon\/([^/]+)$/.exec(path);
  if (favicon) {
    const host = favicon[1];
    if (!isFaviconHost(host) || !(await isTrackedHost(db, host, nowMs))) return blank(0);
    return faviconResponse(host);
  }
  if (path === "/sitemap.xml") {
    return respond(sitemapIndex(new Date(nowMs).toISOString()), { type: "application/xml; charset=utf-8", maxAge: CACHE_TTL.sitemap });
  }
  if (path === "/sitemap-status.xml") {
    const servers = await loadServers(db, nowMs);
    return respond(sitemapStatus(servers), { type: "application/xml; charset=utf-8", maxAge: CACHE_TTL.sitemap });
  }
  if (path === "/status/corrections") {
    const rows = await listCorrections(db);
    return html(renderCorrections(rows).html, CACHE_TTL.page);
  }
  if (path === "/status/feeds/changes.json" || path === "/status/feeds/changes.atom" || path === "/status/feeds/changes.rss") {
    const windowMs = Math.min(7, DAILY_RETENTION_DAYS) * 24 * 3600_000;
    const sinceDefault = floorMinuteIso(nowMs - windowMs);
    const jsonFeed = path.endsWith(".json");
    // Atom and RSS always use the default window. Honoring ?since= there
    // would cache one caller's empty feed for everyone, because that query
    // is not part of their cache key.
    const since = jsonFeed ? parseSince(url, sinceDefault, nowMs) : sinceDefault;
    const limit = jsonFeed ? parseFeedLimit(url) : 100;
    const cursor = jsonFeed ? parseFeedCursor(url) : null;
    const { rows, next } = await listToolChanges(db, { sinceIso: since, before: cursor?.before, beforeId: cursor?.beforeId, limit });
    const generatedAt = new Date(nowMs).toISOString();
    let body;
    let type;
    if (path.endsWith(".atom")) {
      body = changesAtom(rows, generatedAt);
      type = "application/atom+xml; charset=utf-8";
    } else if (path.endsWith(".rss")) {
      body = changesRss(rows, generatedAt);
      type = "application/rss+xml; charset=utf-8";
    } else {
      const nextUrl = next ? feedNextUrl({ since, before: next.before, beforeId: next.beforeId, limit }) : null;
      const keyId = keyIdFromPublicKey(publicKeyFromPem(env?.FEED_SIGNING_PRIVATE_KEY) ?? "");
      body = JSON.stringify(changesFeed(rows, generatedAt, { next: nextUrl, keyId }));
      type = "application/json; charset=utf-8";
    }
    return respond(body, {
      type,
      maxAge: 60,
      cors: true,
      extra: {
        ...signatureHeaders(env?.FEED_SIGNING_PRIVATE_KEY, body),
        "access-control-expose-headers": "X-NodeWright-Ed25519, X-NodeWright-Key-Id, X-NodeWright-Public-Key",
      },
    });
  }
  if (path === "/status") {
    const [servers, lastRun, summary] = await Promise.all([
      loadServers(db, nowMs, { descriptions: false }),
      getLastRun(db),
      summaryCounts(db, nowMs),
    ]);
    const breaking = await recentBreakingServers(db, nowMs);
    const visible = servers.filter((s) => !s.opted_out);
    const attention = visible.filter((s) => s.state === "down" || s.state === "degraded").slice(0, 25);
    const recent = visible
      .filter((s) => s.lastChange)
      .sort((a, b) => (a.lastChange < b.lastChange ? 1 : -1))
      .slice(0, 25);
    const shown = [...new Set([...attention, ...recent].map((s) => s.name))];
    const health = await summaryHealth(db, shown, nowMs);
    for (const server of servers) {
      server.breakingChange = breaking.has(server.name);
      const extra = health.get(server.name);
      server.uptime7d = extra?.uptime_7d ?? null;
      server.uptime30d = extra?.uptime_30d ?? null;
      server.checks7d = extra?.checks_7d ?? null;
      server.checks30d = extra?.checks_30d ?? null;
    }
    return html(renderOverview({ servers, nowMs, lastRun, counts: summary.overview, total: summary.total, breakingUnavailable: breaking.unavailable === true }).html.replace("</body>", '<script src="/status/webmcp.js" defer></script>\n</body>'), CACHE_TTL.page, {
      "content-security-policy": OVERVIEW_CSP,
      "origin-trial": WEBMCP_ORIGIN_TRIAL,
    });
  }
  if (path === SLICE_PATH) return mapSlice(db, nowMs, parseSlice(url.searchParams));
  if (path === "/status/map") {
    const [model, changes] = await Promise.all([
      mapSnapshot(db, nowMs),
      listToolChanges(db, { sinceIso: new Date(nowMs - 7 * 86400000).toISOString(), limit: 5 }),
    ]);
    return html(renderMap({ model, nowMs, changes: changes.rows }).html, CACHE_TTL.page, { "content-security-policy": await mapCsp() });
  }
  if (path === "/status/api/map.json") {
    const [servers, lastRun] = await Promise.all([loadServers(db, nowMs, { descriptions: true }), getLastRun(db)]);
    const visible = servers.filter((s) => !s.opted_out);
    const health = await summaryHealth(
      db,
      visible.map((s) => s.name),
      nowMs,
    );
    const model = buildMapModel({ servers, health, lastRun, nowMs });
    return json(publicMapJson(model, UNTRUSTED_THIRD_PARTY_LABEL));
  }
  if (path === "/status/api/summary.json") {
    const { page, pageSize } = parseSummaryPage(url);
    const [summary, lastRun] = await Promise.all([summaryCounts(db, nowMs), getLastRun(db)]);
    // One page past the end stays an empty list, so a client following nextPage
    // while the total shrinks does not fail. Anything further is refused.
    const lastPage = Math.max(1, Math.ceil(summary.total / pageSize));
    if (page > lastPage + 1) return json({ error: "page_out_of_range", pages: lastPage }, { status: 400, maxAge: 0 });
    const rows = await listSummaryPage(db, nowMs, { page, pageSize });
    const health = await summaryHealth(
      db,
      rows.map((s) => s.name),
      nowMs,
    );
    const nextPage = page * pageSize < summary.total ? page + 1 : null;
    return json({
      notice: UNTRUSTED_THIRD_PARTY_LABEL,
      generatedAt: new Date(nowMs).toISOString(),
      lastRunAt: lastRun?.finished_at ?? null,
      counts: summary.counts,
      total: summary.total,
      page,
      pageSize,
      nextPage,
      servers: rows.map((s) => {
        const extra = health.get(s.name) ?? {};
        return {
          slug: s.slug,
          name: s.name,
          title: s.title ?? null,
          official: !!s.official,
          state: s.state,
          lastCheckedAt: s.last_checked_at ?? null,
          lastStateChangeAt: s.last_state_change_at ?? null,
          url: `${ORIGIN}/status/${s.slug}`,
          uptime_7d: extra.uptime_7d ?? null,
          uptime_30d: extra.uptime_30d ?? null,
          checks_7d: extra.checks_7d ?? 0,
          checks_30d: extra.checks_30d ?? 0,
          first_checked_at: extra.first_checked_at ?? null,
          latency_ms: extra.latency_ms ?? null,
          failure_reason: extra.failure_reason ?? null,
          breaking_change: !!extra.breaking_change,
        };
      }),
    });
  }
  if (path === "/status/api/provenance.json") {
    const parsed = parseProvenanceQuery(url);
    if (parsed.error) {
      return json(
        { error: parsed.error, message: parsed.message, ...(parsed.max ? { max: parsed.max } : {}) },
        { status: parsed.status, maxAge: 0 },
      );
    }
    const result = await queryProvenance(db, parsed, nowMs, registryLookup ? { registryLookup } : undefined);
    return json(result.body, { status: result.status, maxAge: result.maxAge ?? CACHE_TTL.api });
  }
  let m = /^\/status\/api\/([a-z0-9-]+)\.json$/.exec(path);
  if (m) {
    if (!isValidSlug(m[1])) return json({ error: "not_found" }, { status: 404, maxAge: 60 });
    const data = await loadServerPage(db, m[1], nowMs);
    if (data.redirectTo) return redirect(`/status/api/${data.redirectTo}.json`);
    if (!data.server) return json({ error: "not_found" }, { status: 404, maxAge: 60 });
    const s = data.server;
    if (s.opted_out) return json({ name: s.name, slug: s.slug, optedOut: true, note: "The owner asked not to be monitored." });
    return json({
      notice: UNTRUSTED_THIRD_PARTY_LABEL,
      name: s.name,
      slug: s.slug,
      title: s.title ?? null,
      description: s.description ?? null,
      publisher: s.publisher ?? null,
      official: !!s.official,
      version: s.version ?? null,
      repositoryUrl: s.repository_url ?? null,
      checkInterval: checkIntervalLabel(s.remotes, s.tier),
      state: s.state,
      failure_reason: s.failureReason ?? null,
      remotes: s.remotes.map((r) => publicRemote(r, data.stats)),
      url: `${ORIGIN}/status/${s.slug}`,
    });
  }
  m = /^\/status\/feeds\/servers\/([a-z0-9-]+)\.json$/.exec(path);
  if (m) {
    if (!isValidSlug(m[1])) return json({ error: "not_found" }, { status: 404, maxAge: 60 });
    const data = await loadServerPage(db, m[1], nowMs);
    if (data.redirectTo) return redirect(`/status/feeds/servers/${data.redirectTo}.json`);
    if (!data.server) return json({ error: "not_found" }, { status: 404, maxAge: 60 });
    const s = data.server;
    if (s.opted_out) return json({ name: s.name, slug: s.slug, optedOut: true, note: "The owner asked not to be monitored." });
    const history = await getToolHistory(db, s.name);
    const keyId = keyIdFromPublicKey(publicKeyFromPem(env?.FEED_SIGNING_PRIVATE_KEY) ?? "");
    const body = JSON.stringify(
      historyFeed({
        server: s.name,
        slug: s.slug,
        generatedAt: new Date(nowMs).toISOString(),
        keyId,
        snapshots: history.snapshots,
        changes: history.changes.map((row) => ({ ...row, slug: s.slug })),
      }),
    );
    return respond(body, {
      type: "application/json; charset=utf-8",
      maxAge: 60,
      cors: true,
      extra: {
        ...signatureHeaders(env?.FEED_SIGNING_PRIVATE_KEY, body),
        "access-control-expose-headers": "X-NodeWright-Ed25519, X-NodeWright-Key-Id, X-NodeWright-Public-Key",
      },
    });
  }
  m = /^\/status\/badge\/([a-z0-9-]+)\.svg$/.exec(path);
  if (m) {
    const data = isValidSlug(m[1]) ? await loadServerPage(db, m[1], nowMs) : {};
    if (data.redirectTo) return redirect(`/status/badge/${data.redirectTo}.svg`);
    const state = data.server && !data.server.opted_out ? data.server.state : "unknown";
    return respond(badgeSvg(state), { type: "image/svg+xml; charset=utf-8", maxAge: CACHE_TTL.page, status: data.server ? 200 : 404 });
  }
  m = /^\/status\/vendor\/([a-z0-9]+)$/.exec(path);
  if (m) {
    if (!OFFICIAL_NAMESPACES.has(m[1])) return respond(renderNotFound(), { status: 404, maxAge: 60 });
    const key = m[1];
    const servers = (await loadServers(db, nowMs)).filter((s) => String(s.vendor_keys || "").includes(`,${key},`));
    return html(renderVendorPage({ key, servers, nowMs }).html, CACHE_TTL.vendor);
  }
  m = /^\/status\/([a-z0-9-]+)$/.exec(path);
  if (m && isValidSlug(m[1])) {
    const data = await loadServerPage(db, m[1], nowMs);
    if (data.redirectTo) return redirect(`/status/${data.redirectTo}`);
    if (data.removed) return respond(renderNotFound(), { status: 410, maxAge: CACHE_TTL.page });
    if (!data.server) return respond(renderNotFound(), { status: 404, maxAge: 60 });
    const s = data.server;
    const { html: page } = renderServerPage({
      server: s,
      remotes: s.remotes,
      stats: data.stats,
      daily: data.daily,
      related: data.related,
      toolChanges: data.toolChanges,
      state: s.state,
      indexable: s.indexable,
      hostOptedOut: !!s.opted_out,
      nowMs,
    });
    return html(page, CACHE_TTL.page);
  }
  return respond(renderNotFound(), { status: 404, maxAge: 60 });
}

// Wraps route() with caches.default and HEAD handling. Errors never leak.
export async function handleStatusRequest(request, env, ctx, options = {}) {
  const cache = options.cache !== undefined ? options.cache : globalThis.caches?.default;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const nowFn = options.now ?? (() => Date.now());
  const nowMs = nowFn();
  const limiter = options.rateLimiter ?? defaultLimiter;
  // Private Team Drift Alerts setup routes run before the public cache, so
  // tokens and setup pages are never cached, and they accept form POSTs.
  if (isAlertsPath(url.pathname)) {
    try {
      const limited = rateLimited(request, url.pathname, limiter, nowMs);
      if (limited) return limited;
      const response = await handleAlertsRequest(request, env, { ...options, now: () => nowMs, currentTime: nowFn });
      return method === "HEAD" ? new Response(null, response) : response;
    } catch (err) {
      options.onError?.(err);
      return respond(method === "HEAD" ? null : renderError(), { status: 500 });
    }
  }
  // Feed pages are paged by the query string. summary.json is paged by page
  // and pageSize. Other pages ignore the query so it cannot bust the cache.
  // Atom and RSS ignore the query entirely.
  let cachePath = url.pathname;
  if (url.pathname.startsWith("/status/feeds/")) cachePath = `${url.pathname}${feedCacheSuffix(url, nowMs)}`;
  else if (url.pathname === "/status/api/summary.json") cachePath = `${url.pathname}${summaryCacheSuffix(url)}`;
  else if (url.pathname === "/status/api/provenance.json") cachePath = `${url.pathname}${provenanceCacheSuffix(url)}`;
  else if (url.pathname === SLICE_PATH) {
    const suffix = sliceCacheSuffix(url);
    cachePath = suffix && `${url.pathname}${suffix}`;
  }
  const cacheKey = `${ORIGIN}${cachePath}`;
  const cacheable = cachePath && cache && (method === "GET" || method === "HEAD");
  try {
    if (cacheable) {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) return method === "HEAD" ? new Response(null, hit) : hit;
    }
    const limited = rateLimited(request, url.pathname, limiter, nowMs);
    if (limited) return limited;
    const response = await route(request, env, { ...options, now: () => nowMs });
    // 404s (for example unknown /status/<slug> pages) are cached too, for their
    // short max-age, so repeated hits on a missing slug don't each read D1.
    if (cacheable && (response.status === 200 || response.status === 404) && /public/.test(response.headers.get("cache-control") ?? "")) {
      const put = cache.put(new Request(cacheKey), response.clone());
      if (ctx?.waitUntil) ctx.waitUntil(put.catch(() => {}));
      else await put.catch(() => {});
    }
    return method === "HEAD" ? new Response(null, response) : response;
  } catch (err) {
    options.onError?.(err);
    return respond(method === "HEAD" ? null : renderError(), { status: 500 });
  }
}

export { provenanceCacheSuffix };
