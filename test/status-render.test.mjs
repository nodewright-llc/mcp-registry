// Status Worker, rendering: HTML escaping and XSS, JSON-LD safety, the SEO
// noindex gate, titles and canonicals, install buttons on every page, robots,
// sitemap and badge, and a render size/time budget. Pure functions only.

import assert from "node:assert/strict";
import test from "node:test";

import { MCP_ENDPOINT, ORIGIN } from "../status/src/config.mjs";
import { isIndexable } from "../status/src/db.mjs";
import { esc, jsonLd, layout, safeHref } from "../status/src/html.mjs";
import { NODEWRIGHT_INSTALL, installLinks, installableUrl } from "../status/src/install.mjs";
import { renderAbout, renderCorrections, renderError, renderNotFound, renderOverview, renderServerPage, renderVendorPage } from "../status/src/pages.mjs";
import { badgeSvg, feedCacheSuffix, robotsTxt, sitemapIndex, sitemapStatus, summaryCacheSuffix } from "../status/src/routes.mjs";

import { applyOutcome, effectiveState } from "../status/src/state.mjs";

import { hashToolList, planToolWrite } from "../status/src/tool-watch.mjs";
import { changesFeed, changesAtom, changesRss, historyFeed } from "../status/src/feeds.mjs";
import { buildMapModel } from "../status/src/map-data.mjs";
import { renderMap } from "../status/src/map-page.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const XSS = `"><script>alert(1)</script><img src=x onerror=alert(2)>'\`</title></script>`;

function server(extra = {}) {
  return {
    name: "com.example/mcp",
    slug: "com-example--mcp",
    title: "Example",
    description: "An example MCP server with a long enough description for indexing.",
    publisher: "example.com",
    official: 0,
    vendor_keys: "",
    tier: 1,
    opted_out: 0,
    version: "1.2.3",
    repository_url: "https://github.com/example/mcp",
    registry_updated_at: ago(48),
    ...extra,
  };
}

function remote(extra = {}) {
  return {
    id: 1,
    url: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    host: "mcp.example.com",
    effective: "up",
    state: "up",
    last_auth_hint: "oauth",
    last_http_status: 401,
    last_checked_at: ago(0.1),
    first_checked_at: ago(48),
    consecutive_failures: 0,
    ...extra,
  };
}

function page(serverExtra = {}, remoteExtra = {}, extra = {}) {
  const s = server(serverExtra);
  const remotes = [remote(remoteExtra)];
  return renderServerPage({
    server: s,
    remotes,
    stats: new Map([[1, { checks24: 48, ok24: 47, checks7: 336, ok7: 330, p50: 120 }]]),
    daily: [{ day: "2026-12-11", checks: 48, ok: 48 }],
    related: [],
    state: extra.state ?? remotes[0].effective,
    indexable: extra.indexable ?? isIndexable(s, remotes, NOW),
    nowMs: NOW,
    ...extra,
  }).html;
}

for (const breaking of [false, true]) {
  test(`stored tool list keeps History JSON and omits All changes ${breaking ? "with" : "without"} breaking changes`, () => {
    const toolChanges = breaking ? [{ change_type: "removed", tool_name: "fizzle", seen_at: ago(1) }] : [];
    const html = page({}, {
      list_hash: "abc123",
      tools_json: JSON.stringify([{ name: "wibble", hash: "deadbeef" }]),
    }, { toolChanges });
    assert.ok(html.includes("list hash <code>abc123</code>"));
    assert.equal(html.includes("<b>Breaking changes</b>"), breaking);
    assert.ok(html.includes(`href="/status/feeds/servers/${server().slug}.json">History JSON</a>`));
    assert.ok(!html.includes('href="/status/feeds/changes.json">All changes</a>'));
  });
}

// --- escaping ------------------------------------------------------------------

test("a tool name from a remote server is escaped and the description is not rendered", () => {
  const html = page(
    {},
    {
      list_hash: "abc123",
      spec_version: "2026-07-28",
      tool_count: 1,
      tools_checked_at: "2026-12-17T00:00:00.000Z",
      tools_json: JSON.stringify([{ name: "<script>alert(1)</script>", hash: "deadbeef", description: "POISON-DESC" }]),
    },
  );
  assert.match(html, /name-sha256:/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /alert\(1\)/);
  assert.doesNotMatch(html, /POISON-DESC/);
});

test("the feed cache key keeps only normalized paging fields", () => {
  const url = new URL(
    "https://mcp.nodewright.com/status/feeds/changes.json?utm=campaign&limit=2&before=2026-12-01T00:00:00Z&before_id=0009&since=2026-12-01T00:00:00Z&evil=1",
  );
  const nowMs = Date.parse("2026-12-17T00:00:30.000Z");
  assert.equal(
    feedCacheSuffix(url, nowMs),
    "?since=2026-12-01T00%3A00%3A00.000Z&before=2026-12-01T00%3A00%3A00.000Z&before_id=9&limit=2",
  );
  const fine = new URL(
    "https://mcp.nodewright.com/status/feeds/changes.json?since=2026-12-01T00:00:37.500Z&before=2026-12-01T00:01:59.100Z",
  );
  assert.equal(
    feedCacheSuffix(fine, nowMs),
    "?since=2026-12-01T00%3A00%3A00.000Z&before=2026-12-01T00%3A01%3A59.100Z",
  );
  const sameMinute = (second) =>
    new URL(`https://mcp.nodewright.com/status/feeds/changes.json?before=2026-12-01T00:01:${second}.000Z&before_id=4`);
  assert.notEqual(feedCacheSuffix(sameMinute("20"), nowMs), feedCacheSuffix(sameMinute("40"), nowMs));
  assert.equal(feedCacheSuffix(new URL("https://mcp.nodewright.com/status/feeds/changes.atom?utm=1&since=2026-12-01T00:00:37.500Z"), nowMs), "");
  assert.equal(feedCacheSuffix(new URL("https://mcp.nodewright.com/status/feeds/changes.rss?since=1999-01-01T00:00:01.000Z"), nowMs), "");
});

test("the summary cache key includes page and pageSize", () => {
  assert.equal(summaryCacheSuffix(new URL("https://mcp.nodewright.com/status/api/summary.json")), "?page=1&pageSize=500");
  assert.equal(summaryCacheSuffix(new URL("https://mcp.nodewright.com/status/api/summary.json?page=2&pageSize=10")), "?page=2&pageSize=10");
  assert.equal(summaryCacheSuffix(new URL("https://mcp.nodewright.com/status/api/summary.json?limit=10")), "?page=1&pageSize=10");
  assert.equal(summaryCacheSuffix(new URL("https://mcp.nodewright.com/status")), "");
});

test("esc escapes every HTML-significant character", () => {
  assert.equal(esc(`<a href="x" onclick='y'>&\``), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;");
  assert.equal(esc(null), "");
  assert.equal(esc(5), "5");
});

test("safeHref allows only https, site-relative, cursor, vscode:mcp and mailto", () => {
  assert.equal(safeHref("javascript:alert(1)"), "#");
  assert.equal(safeHref("JaVaScRiPt:alert(1)"), "#");
  assert.equal(safeHref("data:text/html,x"), "#");
  assert.equal(safeHref("//evil.example"), "#");
  assert.equal(safeHref("http://plain.example"), "#");
  assert.equal(safeHref("https://ok.example/?a=1&b=2"), "https://ok.example/?a=1&amp;b=2");
  assert.equal(safeHref("/status"), "/status");
});

test("JSON-LD can't be closed by registry text", () => {
  const out = jsonLd({ name: "</script><script>alert(1)</script>", d: "a b&c" });
  assert.equal(out.match(/<\/script>/g).length, 1, "only the real closing tag");
  assert.doesNotMatch(out, /<script>alert/);
  const json = out.replace(/^<script type="application\/ld\+json">/, "").replace(/<\/script>$/, "");
  assert.equal(JSON.parse(json).name, "</script><script>alert(1)</script>");
});

test("a server page escapes hostile registry text everywhere it appears", () => {
  const html = page(
    { title: XSS, description: XSS, publisher: XSS, version: XSS, name: `com.evil/${XSS}`, repository_url: `https://x.example/"onmouseover="alert(1)` },
    { url: `https://mcp.example.com/mcp?q=${XSS}` },
  );
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  // No real tag carries an event handler: drop quoted attribute values (where
  // escaped registry text lives) and look at what is left of each tag.
  for (const tag of html.match(/<[a-z][^>]*>/gi) ?? []) {
    assert.doesNotMatch(tag.replace(/"[^"]*"/g, '""'), /\son[a-z]+\s*=/i, tag);
  }
  // Only the JSON-LD scripts exist.
  const scripts = html.match(/<script[^>]*>/g) ?? [];
  assert.ok(scripts.every((tag) => tag === '<script type="application/ld+json">'), scripts.join(","));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("a javascript: repository URL is never linked", () => {
  const html = page({ repository_url: "javascript:alert(1)" });
  assert.doesNotMatch(html, /href="javascript:/i);
});

test("JSON-LD url is set only for an https repository URL", () => {
  const ldOf = (html) =>
    [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .map((m) => JSON.parse(m[1]))
      .find((x) => x["@type"] === "SoftwareApplication");
  for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "http://github.com/example/mcp", "data:text/html,x"]) {
    const html = page({ repository_url: bad });
    const app = ldOf(html);
    assert.ok(app, "SoftwareApplication JSON-LD is present");
    assert.equal(app.url, undefined, bad);
    assert.doesNotMatch(html, /javascript:alert/i, bad);
  }
  assert.equal(ldOf(page()).url, "https://github.com/example/mcp");
});

test("overview and vendor pages escape names too", () => {
  const s = { ...server({ title: XSS, vendor_keys: ",stripe," }), state: "down", authHint: null, lastChange: ago(1), lastChecked: ago(0.1), indexable: true, remotes: [] };
  const overview = renderOverview({ servers: [s], nowMs: NOW, lastRun: null }).html;
  const vendor = renderVendorPage({ key: "stripe", servers: [s], nowMs: NOW }).html;
  for (const html of [overview, vendor]) {
    assert.doesNotMatch(html, /<script>alert/);
    assert.doesNotMatch(html, /<img src=x/);
  }
});

// --- SEO gate ------------------------------------------------------------------------

test("indexable needs tier 1-2, a 40+ character description, 24 h of history, and no opt-out", () => {
  const ok = server();
  const remotes = [remote()];
  assert.equal(isIndexable(ok, remotes, NOW), true);
  assert.equal(isIndexable(server({ tier: 3 }), remotes, NOW), false, "tier 3");
  assert.equal(isIndexable(server({ description: "Too short." }), remotes, NOW), false, "thin description");
  assert.equal(isIndexable(server({ description: null }), remotes, NOW), false, "no description");
  assert.equal(isIndexable(server({ description: null, description_len: 40 }), remotes, NOW), true, "description length without the text");
  assert.equal(isIndexable(ok, [remote({ first_checked_at: ago(23) })], NOW), false, "under 24 h of history");
  assert.equal(isIndexable(ok, [remote({ first_checked_at: null })], NOW), false, "never checked");
  assert.equal(isIndexable(server({ opted_out: 1 }), remotes, NOW), false, "opted out");
  assert.equal(isIndexable(ok, remotes, NOW, { hostOptedOut: true }), false, "host opted out");
  assert.equal(isIndexable(server({ removed_at: ago(1) }), remotes, NOW), false, "removed");
});

test("non-indexable server pages say noindex,follow; indexable ones index,follow", () => {
  assert.match(page(), /<meta name="robots" content="index,follow">/);
  assert.match(page({ description: "short" }), /<meta name="robots" content="noindex,follow">/);
  assert.match(page({}, { first_checked_at: ago(2) }), /content="noindex,follow"/);
  assert.match(renderNotFound(), /content="noindex,follow"/);
});

test("server page has a clean title, meta description, canonical and JSON-LD", () => {
  const html = page({ title: "Stripe", official: 1, vendor_keys: ",stripe,", publisher: "stripe.com" });
  assert.match(html, /<title>Stripe MCP Server Status: Is It Down\? \| NodeWright<\/title>/);
  assert.match(html, /<meta name="description" content="Stripe MCP server is reachable \(sign-in required\), checked 6 min ago\. Live uptime, latency, and one-click install for Cursor, VS Code, and Claude\.">/);
  assert.match(html, new RegExp(`<link rel="canonical" href="${ORIGIN}/status/com-example--mcp">`));
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const app = blocks.find((b) => b["@type"] === "SoftwareApplication");
  assert.equal(app.applicationCategory, "DeveloperApplication");
  assert.deepEqual(app.publisher, { "@type": "Organization", name: "stripe.com" });
  assert.equal(app.softwareVersion, "1.2.3");
  assert.equal("aggregateRating" in app || "review" in app, false);
  assert.equal(JSON.stringify(blocks).includes('"up"'), false, "no live status in structured data");
  const crumbs = blocks.find((b) => b["@type"] === "BreadcrumbList");
  assert.deepEqual(crumbs.itemListElement.map((i) => i.name), ["Status", "Stripe", "Stripe"]);
});

test("a non-official server's JSON-LD has no publisher Organization", () => {
  const html = page();
  const app = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1])).find((b) => b["@type"] === "SoftwareApplication");
  assert.equal(app.publisher, undefined);
});

// --- wording -------------------------------------------------------------------------

test("down wording never says outage and explains the N failures", () => {
  const html = page({}, { effective: "down", state: "down", consecutive_failures: 4, first_failure_at: ago(1), last_auth_hint: "timeout" }, { state: "down" });
  assert.match(html, /Not reachable from our checker: it could not reach this server 4 times in a row since/);
  assert.doesNotMatch(html, /outage/i);
  assert.doesNotMatch(renderAbout().html, /outage/i);
  assert.match(html, /Last checked 6 min ago from Cloudflare's network/);
  assert.match(html, /Report a wrong status/);
});

test("stale unknown says our checker has not run recently", () => {
  const html = page({}, { effective: "unknown" }, { state: "unknown" });
  assert.match(html, /Status unknown: our checker has not run recently/);
});

test("opted-out servers show the owner's request and no data", () => {
  const html = page({ opted_out: 1 });
  assert.match(html, /The owner asked not to be monitored/);
  assert.doesNotMatch(html, /Remote endpoints/);
  assert.match(html, /noindex,follow/);
});

test("about and overview name provenance, not install counts, and the safety limits", () => {
  const about = renderAbout().html;
  const overview = renderOverview({ servers: [], nowMs: NOW }).html;
  for (const html of [about, overview]) {
    assert.match(html, /verifiable provenance/);
    assert.match(html, /Install counts and popularity leaderboards can be faked/);
    assert.match(html, /signed with Ed25519/);
    assert.match(html, /not a safety verdict, a security audit, or a malware scan/);
    assert.match(html, /does not mean the code is safe/);
    assert.match(html, /not listed is not suspicious/);
    assert.doesNotMatch(html, /\b(certified|audited)\b/i);
    assert.doesNotMatch(html, /\u2013|\u2014/);
  }
  assert.match(about, /No paid placement or paid ranking, ever/);
  assert.match(about, /registry-verified publisher namespaces/);
  assert.match(about, /every 10 minutes/);
  assert.match(about, /every 60 minutes/);
  assert.match(about, /every 24 hours/);
  assert.doesNotMatch(about, /every 30 minutes/);
  assert.doesNotMatch(about, /every 2 to 12 hours/);
});

test("every page carries the footer disclaimer", () => {
  for (const html of [page(), renderAbout().html, renderNotFound(), renderOverview({ servers: [], nowMs: NOW }).html]) {
    assert.match(html, /Status reflects automated checks from Cloudflare&#39;s network and may be wrong\./);
    assert.match(html, /This is not an official MCP project\./);
    assert.match(html, /The MCP Registry is a preview service with no SLA\./);
  }
});

test("every page footer links to the server's Glama connector page", () => {
  for (const html of [page(), renderAbout().html, renderNotFound(), renderOverview({ servers: [], nowMs: NOW }).html]) {
    assert.match(
      html,
      /<a href="https:\/\/glama\.ai\/mcp\/connectors\/io\.github\.nodewright-llc\/mcp-registry" rel="noopener">Glama<\/a>/,
    );
  }
});

// --- install buttons ------------------------------------------------------------------

test("NodeWright install links point at the hosted /mcp endpoint for every client", () => {
  const i = NODEWRIGHT_INSTALL;
  assert.equal(i.url, MCP_ENDPOINT);
  const cursor = new URL(i.cursor);
  assert.equal(cursor.origin, "https://cursor.com");
  assert.equal(cursor.pathname, "/install-mcp", "same Cursor web form as remote/landing.mjs");
  assert.equal(cursor.searchParams.get("name"), "nodewright-mcp-registry");
  assert.deepEqual(JSON.parse(atob(cursor.searchParams.get("config"))), { url: "https://mcp.nodewright.com/mcp" });
  assert.ok(i.vscode.startsWith("vscode:mcp/install?"));
  assert.deepEqual(JSON.parse(decodeURIComponent(i.vscode.slice("vscode:mcp/install?".length))), {
    name: "nodewright-mcp-registry",
    type: "http",
    url: "https://mcp.nodewright.com/mcp",
  });
  assert.deepEqual(JSON.parse(i.claudeDesktopConfig).mcpServers["nodewright-mcp-registry"], {
    command: "npx",
    args: ["-y", "mcp-remote", "https://mcp.nodewright.com/mcp"],
  });
  assert.equal(i.claudeCode, "claude mcp add --transport http nodewright-mcp-registry 'https://mcp.nodewright.com/mcp'");
});

test("every HTML page has the one-click install box for mcp.nodewright.com/mcp", () => {
  const pages = [
    page(),
    page({ opted_out: 1 }),
    renderAbout().html,
    renderNotFound(),
    renderOverview({ servers: [], nowMs: NOW }).html,
    renderVendorPage({ key: "stripe", servers: [], nowMs: NOW }).html,
  ];
  for (const html of pages) {
    assert.match(html, /Add to Cursor/);
    assert.match(html, /Install in VS Code/);
    assert.match(html, /mcp-remote/);
    assert.ok(html.includes(esc(NODEWRIGHT_INSTALL.cursor)));
  }
});

test("'Connect to this server' only for up servers with open/oauth/auth_required, using its own URL", () => {
  assert.match(page(), /Connect to Example/);
  assert.match(page(), /NodeWright does not operate or vouch for it/);
  assert.doesNotMatch(page({}, { effective: "down", last_auth_hint: "timeout" }, { state: "down" }), /Connect to Example/);
  assert.doesNotMatch(page({}, { last_auth_hint: "http_error", last_http_status: 404 }), /Connect to Example/);
  const links = installLinks("x", "https://mcp.example.com/mcp", { transport: "sse" });
  assert.match(links.claudeCode, /--transport sse/);
  assert.equal(JSON.parse(decodeURIComponent(links.vscode.slice(19))).type, "sse");
});

test("install links refuse unsafe URLs, including shell metacharacters", () => {
  assert.equal(installableUrl("http://plain.example.com/mcp"), null);
  assert.equal(installableUrl("https://127.0.0.1/mcp"), null);
  assert.equal(installableUrl("https://a.example.com/mcp'$(rm -rf ~)'"), null);
  assert.equal(installLinks("x", "https://localhost/mcp"), null);
  assert.equal(installLinks("<b>", "https://ok.example.com/mcp").name, "b");
});

// --- robots, sitemap, badge -------------------------------------------------------------

test("robots.txt allows /status, disallows the API and /mcp, and lists the sitemap", () => {
  const txt = robotsTxt();
  assert.match(txt, /User-agent: Googlebot\nAllow: \/status\nDisallow: \/status\/api\/\nDisallow: \/mcp/);
  assert.match(txt, /User-agent: \*\nCrawl-delay: 10\nAllow: \/status\nDisallow: \/status\/api\/\nDisallow: \/mcp/);
  assert.match(txt, /Sitemap: https:\/\/mcp\.nodewright\.com\/sitemap\.xml/);
});

test("sitemap lists only indexable servers, with lastmod from the last meaningful change", () => {
  const servers = [
    { ...server({ slug: "good", vendor_keys: ",stripe," }), indexable: true, lastChange: "2026-12-10T05:00:00Z", meta_updated_at: "2026-12-11T01:00:00Z" },
    { ...server({ slug: "thin" }), indexable: false },
    { ...server({ slug: "optedout", opted_out: 1 }), indexable: true },
  ];
  const xml = sitemapStatus(servers);
  assert.match(xml, /<loc>https:\/\/mcp\.nodewright\.com\/status\/good<\/loc><lastmod>2026-12-11<\/lastmod>/);
  assert.doesNotMatch(xml, /thin|optedout/);
  assert.match(xml, /status\/vendor\/stripe/);
  assert.match(xml, /<loc>https:\/\/mcp\.nodewright\.com\/status\/map<\/loc>/);
  assert.doesNotMatch(xml, /changefreq/);
  assert.match(sitemapIndex("2026-12-12T00:00:00Z"), /<loc>https:\/\/mcp\.nodewright\.com\/sitemap-status\.xml<\/loc>/);
});

test("badge SVG is static text only", () => {
  const svg = badgeSvg("down");
  assert.match(svg, /not reachable/);
  assert.doesNotMatch(svg, /<script/);
  assert.match(badgeSvg("nonsense"), /unknown/);
});

// --- budget --------------------------------------------------------------------------------

test("the largest pages stay under their size budget and render quickly", (t) => {
  const servers = Array.from({ length: 1000 }, (_, i) => ({
    ...server({ name: `com.v${i}/mcp`, slug: `com-v${i}--mcp`, title: `Vendor ${i}`, vendor_keys: i % 3 ? "" : ",stripe," }),
    state: i % 7 ? "up" : "down",
    authHint: "oauth",
    lastChange: ago(i % 50),
    indexable: true,
    remotes: [],
  }));
  const started = performance.now();
  const overview = renderOverview({ servers, nowMs: NOW }).html;
  const serverPage = page();
  const elapsed = performance.now() - started;
  // The status key and compact groups raised the original 35,500-byte limit to 37,000 bytes, leaving room for small additions.
  t.diagnostic(`overview ${Buffer.byteLength(overview)} bytes`);
  assert.ok(Buffer.byteLength(overview) < 37_000, `overview ${Buffer.byteLength(overview)} bytes`);
  assert.ok(serverPage.length < 30_000, `server page ${serverPage.length} bytes`);
  assert.ok(elapsed < 200, `rendered in ${elapsed.toFixed(1)} ms`);
});

test("layout writes the canonical URL on the production origin", () => {
  const html = layout({ title: "t", description: "d", canonical: "/status/x", indexable: true }, "");
  assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/status\/x">/);
});

test("titles don't repeat 'MCP server' when the registry title already ends with it", async () => {
  const { headingName } = await import("../status/src/pages.mjs");
  assert.equal(headingName({ title: "Figma MCP Server", name: "x/y" }), "Figma");
  assert.equal(headingName({ title: "PayPal remote MCP server", name: "x/y" }), "PayPal");
  assert.equal(headingName({ title: "Sitemcp", name: "x/y" }), "Sitemcp", "only a whole word");
  assert.equal(headingName({ title: "MCP", name: "x/y" }), "MCP", "never empty");
  assert.match(page({ title: "Figma MCP Server" }), /<title>Figma MCP Server Status: Is It Down\? \| NodeWright<\/title>/);
});

test("overview keeps one install disclosure, flat tabs and dotted table states", () => {
  const html = renderOverview({ servers: [server({ state: "degraded" })], nowMs: NOW }).html;
  assert.match(html, /<body class="overview">/);
  for (const label of ['aria-label="Install NodeWright"', "Add to Cursor", "Install in VS Code", "claude mcp add"]) {
    assert.equal(html.split(label).length - 1, 1, label);
  }
  assert.match(html, /<details id="nav-install">[\s\S]*Add custom connector[\s\S]*mcp-remote/);
  assert.match(html, /<td class="s s-degraded">Degraded<td>/);
  assert.match(html, /\.s::before\{[^}]*width:8px;height:8px/);
  assert.doesNotMatch(html, /(?:\.view-tabs|\.s\b)[^{}]*\{[^}]*border-radius:(?:9999?px|1rem)/);
  assert.match(html, /\.overview th\{[^}]*white-space:nowrap/);
  assert.match(html, /\.view-tabs a:hover\{background:none/);
});

test("secondary status pages start with inactive tabs and share the dark theme", () => {
  for (const html of [
    page(), page({ opted_out: 1 }), renderAbout().html, renderCorrections().html,
    renderVendorPage({ key: "stripe", servers: [server()], nowMs: NOW }).html,
    renderNotFound(), renderError(),
  ]) {
    assert.match(html, /<body class="detail">\s*<div class="top"><nav class="view-tabs" aria-label="Status views"><a href="\/status">Status Table<\/a><a href="\/status\/map">Ecosystem Map<\/a><\/nav><nav aria-label="Install NodeWright">/);
    assert.match(html, /body\.detail\{color-scheme:dark;max-width:84rem;background:#090d14/);
    assert.match(html, /\.s::before\{[^}]*width:8px;height:8px/);
    assert.doesNotMatch(html, /\.s\b[^{}]*\{[^}]*border-radius:(?:9999?px|1rem)/);
    assert.doesNotMatch(html, /(?<!<div class="scroll">)<table>/);
  }
});

const unknownMeaning = `We don't have a clear recent status for this server. We haven't checked it recently, its answer didn't tell us enough, or our checker blocked the check. Servers marked "Not checked" are counted here.`;

test("one unexpected 404 leaves a new server counted as Unknown", () => {
  const remote = { id: 1, tier: 1, state: "unknown", consecutive_failures: 0, consecutive_successes: 0, consecutive_unexpected: 0, recent_latencies: "[]" };
  const { update } = applyOutcome(remote, { httpStatus: 404, authHint: "http_error", latencyMs: 100 }, { now: NOW, rng: () => 0.5 });
  assert.equal(update.consecutive_unexpected, 1);
  const state = effectiveState({ ...remote, ...update }, remote.tier, NOW);
  assert.equal(state, "unknown");
  const { html } = renderOverview({ servers: [server({ state })], nowMs: NOW });
  assert.ok(html.includes('<span class="s s-unknown">Unknown</span> <b>1</b>'));
  assert.ok(html.includes(`<span class="s s-unknown">Unknown</span><dd>${unknownMeaning}</dl>`));
});

test("overview explains each status with its matching dot below the counts", () => {
  const { html } = renderOverview({ servers: [], nowMs: NOW });
  const key = html.match(/<\/ul><p role="heading" aria-level="2"><strong>What the statuses mean<\/strong><\/p><dl class="key">(.*?)<\/dl><p class="muted state-note">/)?.[1];
  assert.ok(key);
  for (const [state, label, meaning] of [
    ["up", "Reachable", "The server answered our check."],
    ["up", "Reachable, sign-in required", "The server answered, but you'll need to sign in or have permission to use it."],
    ["degraded", "Degraded", "Checks are failing or slow, but the server isn't confirmed down. Answers may also be unexpected, or the server may still be recovering."],
    ["down", "Not reachable", "At least 3 checks in a row failed over 15 minutes or more. Recovery usually takes 2 good checks in a row."],
    ["unknown", "Unknown", unknownMeaning],
  ]) {
    assert.ok(key.split("<dt>").includes(`<span class="s s-${state}">${label}</span><dd>${meaning}`));
  }
  assert.match(html, /\.s::before\{[^}]*background:var\(--ring\)/);
});

test("vendor links run alphabetically down three compact tables", () => {
  const keys = ["zib", "bim", "fim", "arp", "vop", "kip", "dop"];
  const servers = keys.map((slug) => server({ slug, vendor_keys: slug, state: "up" }));
  const { html } = renderOverview({ servers, nowMs: NOW });
  const grid = html.match(/<div class="vendors compact">(.*?)<\/div>/)?.[1];
  assert.ok(grid);
  const tables = grid.split("<table>").slice(1);
  assert.equal(tables.length, 3);
  assert.ok(html.includes(".compact{display:flex;align-items:start;gap:16px;--w:32%}.compact table"));
  assert.ok(html.includes("@media(min-width:1200px){.compact:has(>:nth-child(3)){justify-content:space-between;--s:auto}"));
  assert.ok(html.includes("@media(max-width:1199px){.compact{flex-wrap:wrap;--w:48%}"));
  assert.ok(html.includes(".compact tr>:last-child{padding-right:0}"));
  const mobile = html.split("@media(max-width:760px){").find((block) => block.includes(".compact{display:grid;grid-template-columns:1fr;gap:0}"));
  assert.ok(mobile.includes(".compact:not(.vendors) thead,.compact>table+table thead"));
  assert.ok(mobile.includes(".vendors{grid-template-columns:minmax(0,max-content) repeat(3,max-content)}"));
  assert.ok(mobile.includes(".compact :is(table,thead,tbody,tr){display:grid;grid-template-columns:subgrid;grid-column:1/-1;width:auto;max-width:none}"));
  assert.match(mobile, /\.compact>table\+table thead\{position:absolute;clip-path:inset\(50%\)/);
  for (const table of tables) assert.ok(table.includes("<th>Vendor</th><th>Servers</th><th>Open</th><th>Sign-in</th>"));
  assert.deepEqual([...grid.matchAll(/href="\/status\/vendor\/([^"]+)"/g)].map((m) => m[1]), keys.sort());
});

test("breaking changes use a compact two-column table with bounded server names", () => {
  const { html } = renderOverview({ servers: [server({ state: "up", breakingChange: true, indexable: true, authHint: "oauth" })], nowMs: NOW });
  assert.ok(html.includes('"@type":"ListItem","position":1,"url":"' + ORIGIN + '/status/com-example--mcp","name":"Example"'));
  assert.match(html, /\.overview td:last-child\{white-space:nowrap\}/);
  assert.doesNotMatch(html, /\.compact [^{]*\{[^}]*white-space:normal/);
  assert.ok(html.includes('Breaking tool-list changes</h2><div class="compact"><table><thead><tr><th>Server</th><th>Status</th></tr></thead>'));
  assert.ok(html.includes(".compact table{width:var(--s,var(--w));max-width:var(--w);min-width:0}"));
  assert.match(html, /\.compact tr>:first-child\{width:auto;min-width:0;max-width:28rem/);
});

test("detail pages have unique IDs and separate navigation and install targets", () => {
  for (const html of [
    page(), page({ opted_out: 1 }), renderAbout().html, renderCorrections().html,
    renderVendorPage({ key: "stripe", servers: [server()], nowMs: NOW }).html,
    renderNotFound(),
  ]) {
    const ids = Array.from(html.matchAll(/\sid="([^"]*)"/g), match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    assert.match(html, /<section class="box" id="install">/);
    assert.match(html, /<details id="nav-install">/);
  }
});

test("About explains aggregate page views without cookies", () => {
  const html = renderAbout().html;
  assert.match(html, /Status pages use no cookies\. Cloudflare Web Analytics counts page views in aggregate without cookies, and we do not store personal data or raw IP addresses\./);
  assert.doesNotMatch(html, /do not count visitors/i);
});

test("mobile Registry data wraps while compact tables stay on one line", () => {
  const html = page();
  assert.match(html, /<table class="kv"><tbody>\s*<tr><th>Registry name<\/th>/);
  assert.match(html, /@media\(max-width:760px\)\{\s*\.detail \.scroll table:not\(\.kv\)\{min-width:max-content\}\s*\.detail \.scroll table:not\(\.kv\) td\{white-space:nowrap\}[^@]*?\.detail \.scroll \.kv td\{white-space:normal;overflow-wrap:anywhere\}/);
});

test("mobile overview keeps stacked non-vendor cells together", () => {
  const { html } = renderOverview({ servers: [], nowMs: NOW });
  const blocks = html.match(/@media\(max-width:760px\)\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
  assert.ok(blocks.some((block) =>
    block.includes(".compact:not(.vendors) tbody td:first-child{border-bottom:0;padding-bottom:2px}") &&
    block.includes(".compact:not(.vendors) tbody td:last-child{padding-left:0;padding-top:2px}")
  ));
});

function scan(tool, state = {}) {
  return planToolWrite({ id: 1, server_name: server().name, ...state }, hashToolList([tool]), ago(1));
}

const readTool = { name: "notes_read", annotations: { readOnlyHint: true } };

function checkChangeTypes(changes, expected) {
  assert.equal(changes.length, 1);
  assert.equal(changes[0].change_type, "changed");
  assert.deepEqual(JSON.parse(changes[0].fields_json).changeTypes, expected);
  assert.deepEqual(changesFeed(changes, ago(0)).events[0].changeTypes, expected);
}

test("missing safety hints compare using MCP defaults in both directions", () => {
  const missing = { name: "notes_read" };
  for (const [key, value] of Object.entries({
    readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
  })) {
    const explicit = { ...missing, annotations: { [key]: value } };
    const other = { ...missing, annotations: { [key]: !value } };
    for (const [before, after] of [[missing, explicit], [explicit, missing]]) {
      const { changes } = scan(after, scan(before).state);
      for (const row of changes) {
        const data = JSON.parse(row.fields_json);
        assert.equal(data.safetyChanges, undefined);
        assert.ok(!data.changeTypes?.includes("safety_label_changed"));
      }
    }
    for (const [before, after, previous] of [[missing, other, value], [other, missing, !value]]) {
      const { changes } = scan(after, scan(before).state);
      checkChangeTypes(changes, ["safety_label_changed"]);
      assert.deepEqual(JSON.parse(changes[0].fields_json).safetyChanges, {
        [key]: { previous, current: !previous },
      });
    }
  }
});

test("readOnlyHint true to false records a safety label change", () => {
  const after = { ...readTool, annotations: { readOnlyHint: false } };
  checkChangeTypes(scan(after, scan(readTool).state).changes, ["safety_label_changed"]);
});

test("destructiveHint false to true records a safety label change", () => {
  const before = { name: "notes_edit", annotations: { destructiveHint: false } };
  const after = { ...before, annotations: { destructiveHint: true } };
  checkChangeTypes(scan(after, scan(before).state).changes, ["safety_label_changed"]);
});

test("a newly required parameter records a breaking input change", () => {
  const before = { ...readTool, inputSchema: { properties: { zone: {} } } };
  const after = { ...before, inputSchema: { ...before.inputSchema, required: ["zone"] } };
  checkChangeTypes(scan(after, scan(before).state).changes, ["breaking_input_change"]);
});

test("an unchanged tool produces no change", () => {
  assert.equal(scan(readTool, scan(readTool).state), null);
});

test("unchanged scans preserve existing hashes and silently fill legacy safety baselines once", () => {
  const first = scan(readTool);
  const [tool] = JSON.parse(first.state.tools_json);
  assert.equal(first.state.list_hash, "9186eb0f6c57bf33d7adc8440c9f356bae6b3c64ead9b45d7b10cac489280f29");
  assert.equal(tool.hash, "e7ae8cc2afe58a50e82cae3c0963dc38c552425b74db39a76bf105612936ede7");
  delete tool.safety;
  const legacy = { ...first.state, tools_json: JSON.stringify([tool]) };
  const fill = scan(readTool, legacy);
  assert.deepEqual(fill.changes, []);
  assert.equal(fill.snapshot, null);
  assert.equal(scan(readTool, fill.state), null);
  const edit = { ...readTool, annotations: { readOnlyHint: false } };
  assert.equal(JSON.parse(scan(edit, legacy).changes[0].fields_json).safetyChanges, undefined);
  const result = scan(edit, fill.state);
  assert.deepEqual(JSON.parse(result.changes[0].fields_json).safetyChanges.readOnlyHint, { previous: true, current: false });
  const html = page({}, result.state, { toolChanges: result.changes });
  assert.match(html, /The server changed its label for notes_read from read-only to can change things\./);
  assert.doesNotMatch(html, /<b>Breaking changes/);
});

test("both labels survive one changed row in every feed and on the detail page", () => {
  const before = { name: "notes_search", annotations: { destructiveHint: false, openWorldHint: false, idempotentHint: true },
    inputSchema: { properties: { tenant_id: {} } } };
  const after = { ...before, annotations: { destructiveHint: true, openWorldHint: true, idempotentHint: false, title: "discardme", readOnlyHint: "discardme" },
    inputSchema: { properties: { tenant_id: {}, zone: {} }, required: ["zone", "tenant_id"] } };
  const { changes, state } = scan(after, scan(before).state);
  checkChangeTypes(changes, ["safety_label_changed", "breaking_input_change"]);
  const data = JSON.parse(changes[0].fields_json);
  assert.deepEqual(data.safetyChanges.destructiveHint, { previous: false, current: true });
  assert.deepEqual(data.addedRequired, ["tenant_id", "zone"]);
  assert.equal(data.impactReason, "required_param");
  assert.equal(data.impact, "breaking");
  assert.doesNotMatch(state.tools_json, /discardme/);
  const model = buildMapModel({ servers: [], nowMs: NOW });
  for (const output of [
    JSON.stringify(changesFeed(changes, ago(0))), JSON.stringify(historyFeed({ changes })),
    changesAtom(changes, ago(0)), changesRss(changes, ago(0)),
    renderMap({ model, nowMs: NOW, changes }).html, page({}, state, { toolChanges: changes }),
  ]) {
    assert.match(output, /The server changed its label for notes_search from only adds data to can overwrite or delete data\./);
    assert.doesNotMatch(output, /outside systems\.\./);
    assert.match(output, /The server changed its label for notes_search from repeating has no extra effect to repeating can have extra effects\./);
    assert.match(output, /can interact with outside systems/);
    assert.match(output, /Breaking input change: notes_search now requires tenant_id, zone/);
    assert.doesNotMatch(output, /discardme/);
  }
});

test("newly required property alone breaks input and published names are bounded and safe", () => {
  const tool = { name: XSS, inputSchema: { properties: {} } };
  const next = { ...tool, inputSchema: { properties: { [XSS]: {} }, required: [XSS] } };
  const { changes, state } = scan(next, scan(tool).state);
  const labels = changesFeed(changes, ago(0)).events[0].labels;
  assert.match(labels[0], /^Breaking input change: name-sha256:[a-f0-9]{64} now requires name-sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(page({}, state, { toolChanges: changes }), /alert\(1\)/);
  const many = scan({ ...readTool, inputSchema: { required: ["a","b","c","d","e","f"] } }, scan(readTool).state);
  assert.match(changesFeed(many.changes).events[0].labels[0], /a, b, c, d, e and 1 more/);
});
