// Live MCP Ecosystem Map: category classifier, /status/map HTML, compact
// map.json, sitemap, escaping, and the public freeze on security signals.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inflateSync } from "node:zlib";

import { OG_IMAGE, ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { classifyServer, isMapCategory, MAP_CATEGORY_IDS } from "../status/src/map-categories.mjs";
import { buildMapModel, publicMapJson } from "../status/src/map-data.mjs";
import { faviconResponse, isFaviconHost, TRANSPARENT_PNG } from "../status/src/map-favicon.mjs";
import { MAP_JS, mapSeoTitle, renderMap } from "../status/src/map-page.mjs";
import { renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest, sitemapStatus } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const XSS = `<script>alert(1)</script>`;
const GOOD = "A made-up example MCP server with a long enough description for indexing.";

function addServer(d, { name, slug, title = null, description = GOOD, official = 0, vendorKeys = "", optedOut = 0, remotes = [] }) {
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '1.0.0', 'https://github.com/example/mcp', ?, 1, ?, ?, NULL)`,
    )
    .run(name, slug, title, description, name.split("/")[0], official, vendorKeys, ago(48), optedOut, ago(72));
  for (const url of remotes) {
    d.raw
      .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)")
      .run(name, url, new URL(url).hostname, ago(1));
  }
}

function mapDb() {
  const d = createFakeD1(sqlite);
  addServer(d, {
    name: "com.figma.mcp/mcp",
    slug: "com-figma-mcp--mcp",
    title: "Figma",
    description: "Design files and comments.",
    official: 1,
    vendorKeys: ",figma,",
    remotes: ["https://mcp.figma.com/mcp"],
  });
  addServer(d, {
    name: "com.stripe/mcp",
    slug: "com-stripe--mcp",
    title: "Stripe",
    official: 1,
    vendorKeys: ",stripe,",
    remotes: ["https://mcp.stripe.com"],
  });
  addServer(d, {
    name: "io.github.x/evil",
    slug: "io-github-x--evil",
    title: XSS,
    description: `${XSS} ${GOOD}`,
    remotes: ["https://evil.example.com/mcp"],
  });
  addServer(d, { name: "io.github.x/oo", slug: "io-github-x--oo", title: "Opted", optedOut: 1, remotes: ["https://oo.example.com/mcp"] });
  d.raw
    .prepare(
      "UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_http_status = 401, last_checked_at = ?, first_checked_at = ?, last_latency_ms = 150, last_state_change_at = ?",
    )
    .run(ago(0.1), ago(48), ago(48));
  d.raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) SELECT id, ?, 'oauth', 401, 150, 1 FROM remotes").run(ago(0.1));
  d.raw.prepare("INSERT INTO runs (started_at, finished_at, selected, probed, ok, failed, rate_limited) VALUES (?, ?, 4, 4, 4, 0, 0)").run(ago(0.1), ago(0.1));
  return d;
}

async function get(d, path) {
  const res = await handleStatusRequest(new Request(`${ORIGIN}${path}`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  return { res, status: res.status, body: await res.text(), type: res.headers.get("content-type") ?? "" };
}

test("every tracked server maps to a valid category, and known vendors land in sensible buckets", () => {
  const tracked = JSON.parse(readFileSync(new URL("../status/tracked.json", import.meta.url), "utf8"));
  for (const server of tracked.servers) {
    const id = classifyServer(server);
    assert.equal(isMapCategory(id), true, `${server.name} -> ${id}`);
    assert.ok(MAP_CATEGORY_IDS.includes(id));
  }
  assert.equal(classifyServer({ name: "com.figma.mcp/mcp", title: "Figma", description: "Design files" }), "design");
  assert.equal(classifyServer({ name: "com.stripe/mcp", title: "Stripe", description: "Payments" }), "finance");
  assert.equal(classifyServer({ name: "io.github.PostHog/mcp", title: "PostHog", description: "Product analytics" }), "analytics");
  assert.equal(classifyServer({ name: "io.github.github/github-mcp-server", title: "GitHub", description: "Repos and issues" }), "developer");
  assert.equal(classifyServer({ name: "com.supabase/mcp", title: "Supabase", description: "Postgres database" }), "databases");
  assert.equal(classifyServer({ name: "com.cloudflare.mcp/mcp", title: "Cloudflare", description: "Workers and DNS" }), "cloud");
  assert.equal(classifyServer({ name: "com.googleapis.design/mcp", title: null, description: "Provides UX capabilities to enhance the design output and understanding of AI systems." }), "design");
  assert.equal(classifyServer({ name: "io.github.x/thin", title: "Thin", description: "short" }), "other");
});

test("map hints and phrases respect token boundaries in registry names and prose", () => {
  const cases = [
    ["io.github.Zoominfo/zoominfo-mcp", "ZoomInfo", "analytics"],
    ["ai.centralcity/central-city", "Central City", "other"],
    ["io.github.zoom/zoom-canvas", "Zoom Canvas MCP Server", "communication"],
    ["ai.saifs/indian-railways-irctc", "Indian Railways IRCTC", "other"],
    ["ai.example/hexagram", "Hexagrams", "other"],
    ["academy.apexai/apex-ai-academy", "Apex AI Academy", "other"],
    ["com.googleapis.bigtableadmin/mcp", null, "databases"],
    ["io.github.PostHog/mcp", null, "analytics"],
    ["io.github.demo/tool_exa", null, "ai"],
    ["io.github.demo/pull-request", null, "developer"],
    ["io.github.demo/tool", "Source controllers", "other"],
  ];
  for (const [name, title, expected] of cases) {
    assert.equal(classifyServer({ name, title }), expected, name);
  }
  assert.equal(classifyServer({ title: "Central City", description: "Agents meet and work together." }), "communication");
  assert.equal(classifyServer({ title: "Indian Railways IRCTC", description: "Track trains and schedules." }), "design");
});

test("categorization substantially reduces Other on a representative live sample", () => {
  const sample = JSON.parse(readFileSync(new URL("./fixtures/map-category-sample.json", import.meta.url), "utf8"));
  assert.ok(sample.length >= 100, "sample should be representative");
  const other = sample.filter((row) => classifyServer(row) === "other").length;
  // Live map on Dec 27 put about 57% of servers in Other. This every-8th-server
  // sample had 78 of 133 in Other before the fix.
  assert.ok(other / sample.length < 0.25, `Other share ${other}/${sample.length} should be under 25%`);
  assert.ok(other < 78 / 2, `Other ${other} should be less than half of the previous 78`);
  const counts = new Map();
  for (const row of sample) {
    const id = classifyServer(row);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const largest = Math.max(...[...counts.entries()].filter(([id]) => id !== "other").map(([, n]) => n));
  assert.ok(largest / sample.length < 0.35, `largest category ${largest}/${sample.length} should stay balanced`);
});

test("map recovers nine distinct categories from live titles previously in Other", () => {
  const sample = [
    ["Mathematical Code Execution", "developer"],
    ["Atlaso Memory", "databases"],
    ["Quiet Robot Sandboxes", "cloud"],
    ["Fodda Deep Research", "ai"],
    ["Media Generator — Images, Videos & Audios", "design"],
    ["RiskState — Crypto Risk Engine", "finance"],
    ["Live Sports Scores & Betting Odds MCP Server", "analytics"],
    ["Heyly (Business Phone MCP)", "communication"],
    ["AgentAvow Trust", "security"],
  ];
  for (const [title, expected] of sample) {
    assert.equal(classifyServer({ title }), expected, title);
  }
});

test("map model classifies, sorts active official servers first, and omits opted-out rows", () => {
  const model = buildMapModel({
    nowMs: NOW,
    lastRun: { finished_at: ago(0.1) },
    servers: [
      { name: "com.example/unknown", slug: "u", title: "Unknown Co", state: "unknown", official: 0, opted_out: 0 },
      { name: "com.stripe/mcp", slug: "s", title: "Stripe", description: "Payments", state: "up", official: 1, opted_out: 0 },
      { name: "com.example/down", slug: "d", title: "Down Co", state: "down", official: 0, opted_out: 0 },
      { name: "com.example/skip", slug: "skip", title: "Skip", state: "up", official: 0, opted_out: 1 },
    ],
    health: new Map([["com.stripe/mcp", { uptime_7d: 99.5, latency_ms: 120 }]]),
  });
  assert.equal(model.total, 3);
  assert.equal(model.counts.up, 1);
  assert.equal(model.counts.down, 1);
  assert.equal(model.counts.unknown, 1);
  assert.equal(model.servers[0].slug, "s");
  assert.equal(model.servers[0].uptime_7d, 99.5);
  const json = publicMapJson(model, "UNTRUSTED");
  assert.equal(json.servers.length, 3);
  assert.equal("security" in json.servers[0], false);
  assert.equal("description" in json.servers[0], false);
});

test("map HTML escapes hostile titles, and keeps social tags", () => {
  const model = buildMapModel({
    nowMs: NOW,
    servers: [{ name: "com.evil/mcp", slug: "com-evil--mcp", title: XSS, description: XSS, state: "up", official: 0, opted_out: 0, uptime_7d: 100, latency_ms: 12 }],
  });
  const html = renderMap({ model, nowMs: NOW, changes: [{ server_name: "com.evil/mcp", slug: "com-evil--mcp", change_type: "removed", tool_name: XSS }] }).html;
  assert.match(html, /<title>Live MCP Ecosystem Map: 1 Monitored MCP Servers \| NodeWright<\/title>/);
  assert.equal(mapSeoTitle(1), "Live MCP Ecosystem Map: 1 Monitored MCP Servers | NodeWright");
  assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/status\/map">/);
  assert.match(html, /<meta property="og:site_name" content="NodeWright">/);
  assert.match(html, new RegExp(`<meta property="og:image" content="${OG_IMAGE}">`));
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, new RegExp(`<meta name="twitter:image" content="${OG_IMAGE}">`));
  assert.doesNotMatch(html, /Find an MCP server|Add a server|<dialog|ItemList/);
  assert.match(html, /<strong>breaking/);
  assert.match(html, /href="\/status\/com-evil--mcp"/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /innerHTML/);
  const overview = renderOverview({ servers: [], nowMs: NOW, total: 0 }).html;
  assert.match(overview, /href="\/status\/map"/);
  assert.match(overview, /Ecosystem Map/);
});

function mapLinks(html) {
  const anchors = /<a(?=\s|>)((?:[^>"']|"[^"]*"|'[^']*')*)>(.*?)<\/a\s*>/gis;
  const attributes = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g;
  const links = [];
  for (const [, attrs, content] of html.matchAll(anchors)) {
    const label = content.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, "").replace(/\s+/g, " ").trim();
    for (const [, name, double, single, bare] of attrs.matchAll(attributes)) {
      if (name.toLowerCase() === "href") links.push([label, double ?? single ?? bare ?? ""]);
    }
  }
  return links;
}

function checkMapLink(label, href) {
  assert.notEqual(label, "All tool changes");
  const path = new URL(href, ORIGIN).pathname;
  const feed = path.match(/\.(json|atom|rss)\/?$/i);
  if (feed) {
    const labels = { json: "Tool-change JSON", atom: "Atom", rss: "RSS" };
    assert.equal(label, labels[feed[1].toLowerCase()], href);
  }
}

test("map navigation opens readable pages except for labeled footer feeds", () => {
  const model = buildMapModel({ servers: [], nowMs: NOW });
  const changes = ["fern", "moss"].map(slug => ({
    slug, server_name: slug, change_type: "added", tool_name: "sprout", seen_at: NOW,
  }));
  const { html } = renderMap({ model, nowMs: NOW, changes });
  assert.ok(html.includes('<h2>Recent changes</h2>'));
  for (const [label, href] of mapLinks(html)) checkMapLink(label, href);
  for (const { slug } of changes) {
    assert.ok(html.includes(`<div class="change"><a href="/status/${slug}">${slug}</a>`));
  }
  assert.match(html, /<a href="\/status"[^>]*>Status Table<\/a>/);
  assert.match(html, /<a href="\/status\/map"[^>]*>Ecosystem Map<\/a>/);
  assert.ok(html.includes('<a href="/status">View all server statuses</a>'));

  const footer = html.match(/<footer>(.*?)<\/footer>/s)[1];
  assert.deepEqual(mapLinks(footer), [
    ["Methodology and opt-out", `${ORIGIN}/status/about`],
    ["Correction log", "/status/corrections"],
    ["Pricing", "/status/pricing"],
    ["Tool-change JSON", "/status/feeds/changes.json"],
    ["Atom", "/status/feeds/changes.atom"],
    ["RSS", "/status/feeds/changes.rss"],
    ["Privacy", "/privacy"],
    ["Terms", "/terms"],
    ["Support", "/support"],
    ["All status", "/status"],
    ["Source", "https://github.com/nodewright-llc/mcp-registry"],
    ["Glama", "https://glama.ai/mcp/connectors/io.github.nodewright-llc/mcp-registry"],
  ]);
});

test("sitemap-status.xml lists /status/map", () => {
  const xml = sitemapStatus([]);
  assert.match(xml, /<loc>https:\/\/mcp\.nodewright\.com\/status\/map<\/loc>/);
});

test("status and map CSP allow Cloudflare analytics without wildcards or unsafe inline scripts", { skip }, async () => {
  const d = mapDb();
  for (const path of ["/status", "/status/map"]) {
    const { res } = await get(d, path);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy");
    assert.ok(!csp.includes("*"));
    const directives = csp.split("; ");
    const script = directives.find((item) => item.startsWith("script-src "));
    assert.ok(script.split(" ").includes("https://static.cloudflareinsights.com"));
    assert.ok(!script.includes("'unsafe-inline'"));
    // /status also allows its own /status/lock.js (mcp-lock Copy button), nothing else.
    if (path === "/status") assert.equal(script, "script-src 'self' https://static.cloudflareinsights.com");
    assert.equal(directives.find((item) => item.startsWith("connect-src ")), "connect-src 'self' https://cloudflareinsights.com");
  }
});

test("GET /status/map and /status/api/map.json return every visible server without security fields", { skip }, async () => {
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
  const d = mapDb();
  const page = await get(d, "/status/map");
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.equal(page.res.headers.get("cache-control"), "public, max-age=300");
  const script = page.body.match(/<script>([\s\S]*?)<\/script>/)[1];
  const hash = createHash("sha256").update(script).digest("base64");
  const directives = page.res.headers.get("content-security-policy").split("; ");
  assert.equal(directives.find((item) => item.startsWith("script-src ")), `script-src 'sha256-${hash}' https://static.cloudflareinsights.com`);
  assert.ok(directives.includes("img-src 'self' data:"));
  assert.equal(page.body.match(/<script>/g).length, 1);
  assert.equal(page.body.match(/href="#category=/g).length, 10);
  assert.match(page.body, /Category Health Map/);
  assert.doesNotMatch(page.body, /com-figma-mcp--mcp|com-stripe--mcp|io-github-x--evil|io-github-x--oo|innerHTML/);
  assert.doesNotMatch(page.body, /security_flags|security_events|cors_wildcard|SECURITY_SIGNALS/);
  assert.match(page.body, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/status\/map">/);

  const api = await get(d, "/status/api/map.json");
  assert.equal(api.status, 200);
  assert.match(api.type, /application\/json/);
  assert.equal(api.res.headers.get("access-control-allow-origin"), "*");
  assert.equal(api.res.headers.get("cache-control"), "public, max-age=300");
  const data = JSON.parse(api.body);
  assert.equal(data.total, 3);
  assert.equal(data.servers.length, 3);
  assert.ok(data.generatedAt);
  assert.ok(data.categories.length >= 8);
  assert.equal("security" in data, false);
  for (const row of data.servers) {
    assert.deepEqual(Object.keys(row).sort(), ["category", "latency_ms", "name", "official", "slug", "state", "title", "uptime_7d"]);
    assert.equal(isMapCategory(row.category), true);
    assert.equal("security" in row, false);
    assert.equal("security_flags_json" in row, false);
  }
  const figma = data.servers.find((s) => s.slug === "com-figma-mcp--mcp");
  assert.equal(figma.category, "design");
  assert.equal(figma.latency_ms, 150);

  const overview = await get(d, "/status");
  assert.match(overview.body, /href="\/status\/map"/);
  const sm = await get(d, "/sitemap-status.xml");
  assert.match(sm.body, /https:\/\/mcp\.nodewright\.com\/status\/map/);
});

test("map.json is not capped at 500 servers", { skip }, async () => {
  const d = createFakeD1(sqlite);
  for (let i = 0; i < 501; i++) {
    const n = String(i).padStart(3, "0");
    addServer(d, { name: `com.example/s${n}`, slug: `com-example--s${n}`, title: `Example ${n}`, remotes: [`https://s${n}.example.com/mcp`] });
  }
  d.raw.prepare("UPDATE remotes SET state = 'up', last_checked_at = ?, first_checked_at = ?, last_latency_ms = 20").run(ago(0.1), ago(48));
  const summary = JSON.parse((await get(d, "/status/api/summary.json")).body);
  const map = JSON.parse((await get(d, "/status/api/map.json")).body);
  assert.equal(summary.servers.length, 500);
  assert.equal(summary.total, 501);
  assert.equal(map.total, 501);
  assert.equal(map.servers.length, 501);
  const html = (await get(d, "/status/map")).body;
  assert.match(html, /Live MCP Ecosystem Map: 501 Monitored MCP Servers/);
  assert.doesNotMatch(html, /href="\/status\/com-example--s500"/);
});

test("map favicon proxy always answers 200 with an image and never fetches a caller URL", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("icons.duckduckgo.com/ip3/figma.com.ico")) {
        return new Response(new Uint8Array([0, 0, 1, 0, 1, 0]), { status: 200, headers: { "content-type": "image/x-icon" } });
      }
      if (String(url).includes("icons.duckduckgo.com")) return new Response("missing", { status: 404 });
      if (String(url).includes("google.com/s2/favicons?domain=askgina.ai")) {
        return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]), { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("missing", { status: 404, headers: { "content-type": "text/html" } });
    };
    const { res: hit } = await get(mapDb(), "/status/map/favicon/figma.com");
    assert.equal(hit.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get("content-type"), "image/x-icon");
    const fallbackIcon = await faviconResponse("askgina.ai");
    assert.equal(fallbackIcon.status, 200);
    assert.equal(fallbackIcon.headers.get("content-type"), "image/png");
    const missing = await faviconResponse("no-icon.example");
    assert.equal(missing.status, 200);
    assert.equal(missing.headers.get("content-type"), "image/png");
    assert.equal((await missing.arrayBuffer()).byteLength, 68);
    const before = calls.length;
    const bad = await faviconResponse("127.0.0.1");
    assert.equal(bad.status, 200);
    const bad2 = await faviconResponse("evil.example/../../x");
    assert.equal(bad2.status, 200);
    assert.equal(calls.length, before, "invalid hosts must not trigger a fetch");
    assert.ok(calls.every((u) => u.startsWith("https://icons.duckduckgo.com/ip3/") || u.startsWith("https://www.google.com/s2/favicons?domain=")));
    assert.equal(isFaviconHost("linear.app"), true);
    assert.equal(isFaviconHost("localhost"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("transparent favicon is a complete 1x1 RGBA PNG with valid chunk checksums", () => {
  const png = Buffer.from(TRANSPARENT_PNG);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const types = [];
  const data = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    types.push(type);
    const end = offset + 8 + length;
    const payload = png.subarray(offset + 8, end);
    // Node 18 lacks zlib.crc32. PNG checksums cover the type and payload.
    let crc = 0xffffffff;
    for (const byte of png.subarray(offset + 4, end)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    assert.equal(~crc >>> 0, png.readUInt32BE(end), type);
    offset = end + 4;
    if (type === "IHDR") {
      assert.equal(payload.readUInt32BE(0), 1);
      assert.equal(payload.readUInt32BE(4), 1);
      assert.deepEqual([...payload.subarray(8)], [8, 6, 0, 0, 0]);
    }
    if (type === "IDAT") data.push(payload);
    if (type === "IEND") {
      assert.equal(length, 0);
      assert.equal(offset, png.length);
    }
  }
  assert.equal(types[0], "IHDR");
  assert.equal(types.at(-1), "IEND");
  assert.ok(data.length);
  const row = inflateSync(Buffer.concat(data));
  assert.equal(row.length, 5);
  assert.equal(row[4], 0);
});

function iconReply(body, type = "image/png", status = 200) {
  return new Response(body, { status, headers: { "content-type": type } });
}

async function checkFavicon(replies, hit = false) {
  const original = globalThis.fetch;
  const hosts = [];
  try {
    globalThis.fetch = async (url) => {
      hosts.push(new URL(url).hostname);
      return replies[hosts.length - 1];
    };
    const response = await faviconResponse("sprout.example");
    assert.deepEqual(hosts, ["icons.duckduckgo.com", "www.google.com"].slice(0, replies.length));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.match(response.headers.get("cache-control"), hit ? /max-age=604800\b/ : /max-age=86400\b/);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), TRANSPARENT_PNG);
  } finally {
    globalThis.fetch = original;
  }
}

test("favicon falls back after DuckDuckGo 429 and Google 502", async () => {
  await checkFavicon([iconReply("busy", "text/plain", 429), iconReply("error", "text/plain", 502)]);
});

test("favicon rejects HTML and empty images", async () => {
  await checkFavicon([iconReply("<html/>", "text/html"), iconReply(new Uint8Array())]);
});

test("favicon rejects SVG from both providers", async () => {
  await checkFavicon([iconReply("<svg/>", "image/svg+xml"), iconReply("<svg/>", "image/svg+xml")]);
});

test("favicon caches Google PNG for a week after DuckDuckGo 429", async () => {
  await checkFavicon([iconReply("busy", "text/plain", 429), iconReply(TRANSPARENT_PNG)], true);
});

test("favicon caches DuckDuckGo PNG for a week without calling Google", async () => {
  await checkFavicon([iconReply(TRANSPARENT_PNG)], true);
});

test("favicon cancels oversized stream before reading the rest", async () => {
  let cancelled = false;
  let chunks = 0;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(100_000));
      if (++chunks === 6) controller.close();
    },
    cancel() { cancelled = true; },
  });
  await checkFavicon([iconReply(stream), iconReply("missing", "text/plain", 404)]);
  assert.ok(cancelled);
  assert.ok(chunks < 6);
});

test("map and status tabs inherit the same body padding even on mobile", () => {
  const model = buildMapModel({ servers: [], nowMs: NOW });
  for (const { html } of [renderMap({ model, nowMs: NOW }), renderOverview({ servers: [], nowMs: NOW })]) {
    assert.match(html, /body\{[^}]*padding:1rem;/);
    assert.doesNotMatch(html, /body\.(map|overview|detail)[^{]*\{[^}]*padding:/);
  }
});

test("6000 servers render a compact summary without health queries and share classification with slices", { skip }, async () => {
  const d = createFakeD1(sqlite);
  for (let i = 0; i < 6000; i++) {
    const n = String(i).padStart(4, "0");
    addServer(d, { name: "com.example/" + n, slug: "example-" + n, title: "Stripe " + n,
      official: Number(i === 5), remotes: ["https://example.com/" + n] });
  }
  d.raw.prepare("UPDATE remotes SET state = CASE id WHEN 3 THEN 'down' WHEN 4 THEN 'degraded' ELSE 'up' END, last_checked_at = ?").run(ago(0.1));
  const queries = [];
  const prepare = d.prepare.bind(d);
  d.prepare = sql => {
    queries.push(sql);
    return prepare(sql);
  };
  const page = await get(d, "/status/map");
  assert.equal(page.status, 200);
  assert.ok(Buffer.byteLength(page.body) < 35000);
  assert.doesNotMatch(page.body, /example-\d|ItemList|class="hb |data-slug/);
  assert.equal(queries.some(sql => sql.includes("checks7")), false);
  queries.length = 0;
  const slice = JSON.parse((await get(d, "/status/api/map/slice.json?category=finance")).body);
  assert.equal(slice.total, 6000);
  assert.equal(slice.pages, 120);
  assert.equal(slice.servers.length, 50);
  assert.deepEqual(slice.servers.slice(0, 4).map(s => s.slug), ["example-0002", "example-0003", "example-0005", "example-0000"]);
  assert.ok(queries.some(sql => sql.includes("checks7")));
  assert.ok(!queries.some(sql => sql.includes("description")));
  const second = JSON.parse((await get(d, "/status/api/map/slice.json?state=up&page=2")).body);
  assert.equal(second.total, 5998);
  assert.equal(second.servers[0].slug, "example-0052");
  assert.ok(second.servers.every(s => s.state === "up"));
});

test("slices are cached briefly per parsed filter and page, isolate filters and pages, and drop opt-outs after snapshot expiry", { skip }, async () => {
  const db = mapDb();
  let now = NOW;
  const puts = [];
  const cache = { match: async () => {}, put: async (req) => { puts.push(new URL(req.url).search); } };
  const request = query => handleStatusRequest(new Request(ORIGIN + "/status/api/map/slice.json?" + query),
    { STATUS_DB: db }, null, { now: () => now, cache });
  const first = await request("state=up");
  assert.equal(first.headers.get("access-control-allow-origin"), "*");
  assert.equal(first.headers.get("cache-control"), "public, max-age=60");
  const data = await first.json();
  assert.equal(data.servers.length, 3);
  assert.deepEqual(Object.keys(data.servers[0]), ["slug","name","title","state","category","official","uptime_7d","checks_7d","latency_ms","timed_out"]);
  assert.deepEqual(await (await request("page=1&state=up")).json(), data);
  assert.deepEqual(puts, ["?state=up&page=1", "?state=up&page=1"], "one entry whatever the parameter order");
  const empty = await (await request("state=down")).json();
  assert.deepEqual([empty.total, empty.servers], [0, []], "page 1 of an empty filter is valid");
  assert.equal((await (await request("category=finance")).json()).servers[0].title, "Stripe");
  puts.length = 0;
  for (const q of ["", "state=up&page=2", "state=blocked", "category=bad", "state=up&state=up", "state=up&category=finance",
    "state=up&q=example", "state=up&pageSize=2", ...["0","-1","1.5","1e2","9007199254740992","","1&page=2"].map(p => "state=up&page=" + p)]) {
    const res = await request(q);
    assert.equal(res.status, 400, q);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { error: "bad_request" });
  }
  assert.deepEqual(puts, [], "refused slices are never stored");
  db.raw.prepare("UPDATE servers SET opted_out = 1 WHERE slug = ?").run(data.servers[0].slug);
  now += 299_000;
  assert.equal((await (await request("state=up")).json()).total, 3);
  now += 2_000;
  const fresh = await (await request("state=up")).json();
  assert.equal(fresh.total, 2);
  assert.ok(fresh.servers.every(s => s.slug !== data.servers[0].slug));
});

test("uncached map HTML refreshes the slice snapshot before expiry", { skip }, async () => {
  const db = mapDb();
  let now = NOW;
  const request = path => handleStatusRequest(new Request(ORIGIN + path),
    { STATUS_DB: db }, null, { now: () => now, cache: null });
  assert.match(await (await request("/status/map")).text(), /Tracked<b>3</);
  db.raw.prepare("UPDATE servers SET opted_out = 1 WHERE slug = ?").run("com-stripe--mcp");
  now += 60_000;
  assert.match(await (await request("/status/map")).text(), /Tracked<b>2</);
  assert.equal((await (await request("/status/api/map/slice.json?state=up")).json()).total, 2);
});

test("map rejects unsafe pages locally and offers no retry for a slice 400", async () => {
  const link = { hash: "#state=down", dataset: { name: "Down" } };
  const nodes = { summary: { querySelectorAll: () => [link] }, list: {}, back: {},
    heading: { focus() {} }, message: {}, results: {} };
  const document = { getElementById: id => nodes[id], querySelectorAll: () => [] };
  const location = { hash: link.hash + "&page=9007199254740992" };
  let show, calls = 0;
  const fetch = async () => { calls++; return { status: 400, ok: false }; };
  new Function("document", "location", "fetch", "addEventListener", MAP_JS)(
    document, location, fetch, (_, handler) => { show = handler; });
  assert.equal(calls, 0);
  assert.equal(nodes.summary.hidden, false);
  location.hash = link.hash;
  await show();
  assert.equal(calls, 1);
  assert.equal(nodes.message.textContent, "That page does not exist.");
});

test("map returns to summary when pagination lands back on the original deep link", async () => {
  const link = { hash: "#category=finance", dataset: { name: "Finance" }, focus() {} };
  const location = { hash: link.hash };
  const events = {};
  const nodes = { summary: { querySelectorAll: () => [link] }, list: {}, back: {},
    heading: { focus() {} }, message: {}, results: {} };
  const document = { getElementById: id => nodes[id], querySelectorAll: () => [] };
  const history = {
    state: { mapDepth: 2 },
    go(delta) {
      assert.equal(delta, -2);
      this.state = null;
      events.popstate();
    },
    replaceState(state, _, hash) { location.hash = hash; this.state = state; },
  };
  let calls = 0;
  const fetch = async () => { calls++; return { status: 400 }; };
  new Function("document", "location", "history", "fetch", "addEventListener", MAP_JS)(
    document, location, history, fetch, (name, handler) => { events[name] = handler; });
  assert.equal(nodes.summary.hidden, true);
  nodes.back.onclick({ preventDefault() {} });
  assert.equal(location.hash, "#summary");
  assert.equal(nodes.summary.hidden, false);

  location.hash = link.hash + "&page=2";
  history.state = { mapDepth: 1 };
  await events.popstate();
  await events.hashchange();
  assert.equal(nodes.summary.hidden, true);
  assert.equal(calls, 2);
});

test("map distinguishes trimmed titles across pages and shows the slice range", { skip }, async () => {
  const d = createFakeD1(sqlite);
  for (let i = 0; i <= 50; i++) {
    const n = String(i).padStart(2, "0");
    addServer(d, { name: "com.example/" + n, slug: "example-" + n,
      title: i === 0 ? " Stripe " : i === 50 ? "Stripe" : " Stripe " + n + " ",
      remotes: ["https://example.com/" + n] });
  }
  const render = drillIn(async path => JSON.parse((await get(d, path)).body));
  const first = await render(1);
  assert.equal(render.message.textContent, "Showing 1 to 50 of 51");
  assert.equal(first[1][0], "Stripe (com.example/00)");
  assert.equal(first[2][0], "Stripe 01");
  const second = await render(2);
  assert.equal(render.message.textContent, "Showing 51 of 51");
  assert.equal(second[1][0], "Stripe (com.example/50)");
});

function drillIn(json) {
  const link = { hash: "#category=finance", dataset: { name: "Finance" } };
  const location = { hash: "" }, events = {};
  const rows = [];
  const nodes = { summary: { querySelectorAll: () => [link] }, list: {}, back: {},
    heading: { focus() {} }, message: {}, results: { append(row) {
      if (row.className.startsWith("server")) rows.push(row.children.map(cell => cell.textContent));
    } } };
  const anchors = [];
  const document = { getElementById: id => nodes[id], querySelectorAll: () => [],
    createElement(tag) {
      const node = { dataset: {}, children: [], prepend() {}, append(...items) { this.children.push(...items); } };
      if (tag === "a") anchors.push(node);
      return node;
    } };
  new Function("document", "location", "fetch", "addEventListener", MAP_JS)(
    document, location, path => ({ ok: true, json: () => json(path) }), (name, fn) => { events[name] = fn; });
  const render = async page => {
    anchors.length = 0;
    rows.length = 0;
    location.hash = link.hash + "&page=" + page;
    await events.hashchange();
    for (const anchor of anchors) checkMapLink(anchor.textContent, anchor.href);
    return rows.slice();
  };
  render.message = nodes.message;
  return render;
}

test("drill-in recalculates uptime visibility per page and preserves zero", async () => {
  const servers = [null, 0, 99.5].map(uptime_7d => ({ name: "Example", state: "up", uptime_7d, latency_ms: 21 }));
  const render = drillIn(path => ({ servers, page: Number(new URL(path, ORIGIN).searchParams.get("page")), pages: 3, pageSize: 3, total: 9 }));
  const mixed = await render(1);
  assert.deepEqual(mixed.map(row => row[2]), ["7-day uptime", "N/A", "0%", "99.5%"]);
  servers[2].uptime_7d = null;
  const zeroOnly = await render(2);
  assert.deepEqual(zeroOnly.map(row => row[2]), ["7-day uptime", "N/A", "0%", "N/A"]);
  for (const server of servers) server.uptime_7d = null;
  const empty = await render(3);
  assert.deepEqual(empty[0], ["Server", "State", "Latency"]);
  assert.deepEqual(empty.slice(1).map(row => row.slice(2)), [["21 ms"], ["21 ms"], ["21 ms"]]);
});

test("stored timeout hint distinguishes equal latencies in the drill-in", { skip }, async () => {
  const d = createFakeD1(sqlite);
  for (const slug of ["slow", "timeout"]) {
    addServer(d, { name: "com.example/" + slug, slug, title: "Stripe " + slug, remotes: ["https://example.com/" + slug] });
  }
  d.raw.prepare("UPDATE remotes SET state = 'up', last_checked_at = ?, last_latency_ms = 4001").run(ago(0.1));
  d.raw.prepare("UPDATE remotes SET state = 'down', last_auth_hint = 'timeout' WHERE server_name = 'com.example/timeout'").run();
  const render = drillIn(async path => JSON.parse((await get(d, path)).body));
  const rows = await render(1);
  assert.deepEqual(Object.fromEntries(rows.slice(1).map(row => [row[0], row.at(-1)])),
    { "Stripe slow": "4001 ms", "Stripe timeout": "Timed out" });
});

test("drill-in heading has a complete panel with space above and below", () => {
  const { html } = renderMap({ model: buildMapModel({ servers: [], nowMs: NOW }), nowMs: NOW });
  const panel = html.match(/#heading\{([^}]+)\}/)?.[1] ?? "";
  for (const rule of ["width:100%", "box-sizing:border-box", "border:1px solid #8391a6", "border-radius:0", "background:#0e1520", "outline:none"]) {
    assert.ok(panel.includes(rule), rule);
  }
  assert.match(panel, /margin:[1-9]\d*px 0[;} ]?/);
  assert.match(panel, /padding:[1-9]\d*px/);
});
