// SEO and organic-click regressions: titles, descriptions, Open Graph /
// Twitter cards, the landing canonical, the /status/sitemap.xml redirect,
// and the public freeze on shadow security signals.

import assert from "node:assert/strict";
import test from "node:test";

import { landingHtml } from "../remote/landing.mjs";
import { OG_IMAGE, ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { layout } from "../status/src/html.mjs";
import {
  overviewSeoDescription,
  overviewSeoTitle,
  renderAbout,
  renderOverview,
  renderServerPage,
  renderVendorPage,
  serverSeoDescription,
  serverSeoTitle,
} from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";

function titleOf(html) {
  const m = html.match(/<title>([^<]*)<\/title>/);
  assert.ok(m, "page has a <title>");
  return m[1];
}

function descriptionOf(html) {
  const m = html.match(/<meta name="description" content="([^"]*)">/);
  assert.ok(m, "page has a meta description");
  return m[1];
}

function assertSocialTags(html) {
  assert.match(html, /<meta property="og:site_name" content="NodeWright">/);
  assert.match(html, new RegExp(`<meta property="og:image" content="${OG_IMAGE}">`));
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, /<meta name="twitter:title" content="/);
  assert.match(html, /<meta name="twitter:description" content="/);
  assert.match(html, new RegExp(`<meta name="twitter:image" content="${OG_IMAGE}">`));
}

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

function detailHtml(serverExtra = {}, remoteExtra = {}, extra = {}) {
  const s = server(serverExtra);
  const remotes = [remote(remoteExtra)];
  return renderServerPage({
    server: s,
    remotes,
    stats: new Map([[1, { checks24: 48, ok24: 47, checks7: 336, ok7: 330, p50: 120 }]]),
    daily: [],
    related: [],
    state: extra.state ?? remotes[0].effective,
    indexable: true,
    nowMs: NOW,
    ...extra,
  }).html;
}

test("detail page title is a clean non-live-state pattern within the length bound", () => {
  const html = detailHtml({ title: "Stripe" });
  const title = titleOf(html);
  assert.equal(title, "Stripe MCP Server Status: Is It Down? | NodeWright");
  assert.ok(title.length <= 65, title);
  assert.doesNotMatch(title, /: (up|down|degraded|unknown|not reachable)/i);
  assert.doesNotMatch(title, /sign-in required/i);
  assert.equal(serverSeoTitle("Stripe"), title);

  const medium = serverSeoTitle("Northwind Payments API");
  assert.equal(medium, "Northwind Payments API MCP Status: Is It Down? | NodeWright");
  assert.ok(medium.length <= 65, medium);

  const longer = serverSeoTitle("A Very Long Made Up Server Name");
  assert.equal(longer, "A Very Long Made Up Server Name MCP Status | NodeWright");
  assert.ok(longer.length <= 65, longer);

  const clipped = serverSeoTitle("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJ");
  assert.ok(clipped.length <= 65, clipped);
  assert.match(clipped, / MCP Status \| NodeWright$/);
  assert.doesNotMatch(clipped, /Is It Down/);
});

test("detail page meta description leads with live status and freshness", () => {
  const html = detailHtml({ title: "Stripe" });
  const description = descriptionOf(html);
  assert.match(description, /^Stripe MCP server is reachable \(sign-in required\), checked 6 min ago\./);
  assert.match(description, /Live uptime, latency, and one-click install for Cursor, VS Code, and Claude\./);
  assert.ok(description.length <= 160, `${description.length}: ${description}`);
  assert.doesNotMatch(description, /\u2013|\u2014|AI-powered/i);
  assert.equal(
    serverSeoDescription("Stripe", "reachable (sign-in required)", "6 min ago"),
    description,
  );

  const down = descriptionOf(detailHtml({}, { effective: "down", last_auth_hint: "timeout" }, { state: "down" }));
  assert.match(down, /^Example MCP server is not reachable, checked 6 min ago\./);
});

test("overview /status title stays within the length bound and the description is factual", () => {
  const html = renderOverview({ servers: [], nowMs: NOW, total: 4 }).html;
  const title = titleOf(html);
  assert.equal(title, "MCP Server Status: 4 Tracked, 0 Checked in 24 Hours | NodeWright");
  assert.ok(title.length <= 65, title);
  assert.equal(overviewSeoTitle(4, 0), title);
  assert.equal(overviewSeoTitle(9060, 7071), "MCP Server Status: 9060 Tracked, 7071 Checked in 24 Hours");
  assert.ok(overviewSeoTitle(40000, 39999).length <= 65);

  const description = descriptionOf(html);
  assert.equal(description, overviewSeoDescription(4, 0));
  assert.ok(overviewSeoDescription(40000, 39999).length <= 160);
  assert.match(description, /4 remote MCP servers tracked, 0 checked in the last 24 hours\./);
  assert.match(description, /Live uptime, latency, and tool-change tracking/);
  assert.match(description, /Cursor, VS Code, and Claude/);
  assert.ok(description.length >= 140 && description.length <= 155, `${description.length}: ${description}`);
  assert.doesNotMatch(html, /\u2013|\u2014/);
});

test("og:site_name, og:image, twitter:card and twitter:image are on status, detail, vendor and about pages", () => {
  const overview = renderOverview({ servers: [], nowMs: NOW }).html;
  const detail = detailHtml({ title: "Stripe", vendor_keys: ",stripe," });
  const vendor = renderVendorPage({
    key: "stripe",
    servers: [{ ...server({ title: "Stripe", vendor_keys: ",stripe," }), state: "up", authHint: "oauth", lastChecked: ago(0.1), indexable: true }],
    nowMs: NOW,
  }).html;
  const about = renderAbout().html;
  for (const html of [overview, detail, vendor, about, layout({ title: "t", description: "d", canonical: "/status", indexable: true }, "")]) {
    assertSocialTags(html);
  }
});

test("GET /status/sitemap.xml 301s to the canonical status sitemap", async () => {
  const res = await handleStatusRequest(new Request(`${ORIGIN}/status/sitemap.xml`), {}, null, { cache: null });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), `${ORIGIN}/sitemap-status.xml`);
  const head = await handleStatusRequest(new Request(`${ORIGIN}/status/sitemap.xml`, { method: "HEAD" }), {}, null, { cache: null });
  assert.equal(head.status, 301);
  assert.equal(head.headers.get("location"), `${ORIGIN}/sitemap-status.xml`);
});

test("landing HTML has the production canonical and a live status CTA", () => {
  const html = landingHtml({ endpoint: `${ORIGIN}/mcp`, version: "0.0.0" });
  assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/"/);
  assert.match(html, /<meta name="description" content="/);
  assert.match(html, /href="https:\/\/mcp\.nodewright\.com\/status">Live MCP server status<\/a>/);
  assertSocialTags(html);
  assert.doesNotMatch(html.slice(0, html.indexOf('aria-label="Install NodeWright"')), /\u2013|\u2014/);
});

test("SECURITY_SIGNALS_PUBLIC stays false and public status output has no security fields", { skip }, async () => {
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
  const d = createFakeD1(sqlite);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at, removed_at)
       VALUES ('com.example/mcp', 'com-example--mcp', 'Example', 'An example MCP server with a long enough description for indexing.', 'example.com', 0, '', '1.0.0', 'https://github.com/example/mcp', ?, 1, 0, ?, NULL)`,
    )
    .run(ago(48), ago(48));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('com.example/mcp', 'https://mcp.example.com/mcp', 'streamable-http', 'mcp.example.com', ?)")
    .run(ago(1));
  d.raw
    .prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'oauth', last_http_status = 401, last_checked_at = ?, first_checked_at = ?")
    .run(ago(0.1), ago(48));

  const overview = await handleStatusRequest(new Request(`${ORIGIN}/status`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  const summary = await handleStatusRequest(new Request(`${ORIGIN}/status/api/summary.json`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  assert.equal(overview.status, 200);
  assert.equal(summary.status, 200);
  const html = await overview.text();
  const data = JSON.parse(await summary.text());
  assert.doesNotMatch(html, /security_flags|security_events|cors_wildcard|transport_hsts|SECURITY_SIGNALS/);
  assert.equal("security_flags_json" in data, false);
  assert.equal("security" in data, false);
  for (const row of data.servers) {
    assert.equal("security" in row, false);
    assert.equal("security_flags" in row, false);
    assert.equal("security_flags_json" in row, false);
    assert.equal("securityFlags" in row, false);
  }
});
