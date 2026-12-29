// PR A: the status board calls the "up" state "Reachable" in user-facing copy,
// explains what it means under the overview counts, and notes why the server
// count grew. The stored and API value stays "up".
import assert from "node:assert/strict";
import test from "node:test";

import { renderAbout, renderOverview, renderServerPage, renderVendorPage } from "../status/src/pages.mjs";
import { renderMap } from "../status/src/map-page.mjs";
import { buildMapModel } from "../status/src/map-data.mjs";
import { badgeSvg, handleStatusRequest } from "../status/src/routes.mjs";
import { STATE_LABEL } from "../status/src/state.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-29T21:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

export const DEFINITION = "Answered a basic request, including sign-in responses. We don't call tools.";
export const COUNT_NOTE =
  "Since December 28, when this board listed 2,059 servers, automatic discovery has added servers from the official MCP Registry, and we added X Ads MCP separately.";

function server(extra = {}) {
  return {
    name: "com.example/mcp",
    slug: "com-example--mcp",
    title: "Example",
    description: "An example MCP server with a long enough description for indexing.",
    publisher: "example.com",
    official: 1,
    vendor_keys: ",example,",
    tier: 1,
    opted_out: 0,
    state: "up",
    authHint: "open",
    lastChecked: ago(0.1),
    lastChange: ago(5),
    indexable: true,
    remotes: [],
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
    last_auth_hint: "open",
    last_http_status: 200,
    last_checked_at: ago(0.1),
    first_checked_at: ago(48),
    consecutive_failures: 0,
    ...extra,
  };
}

const servers = [
  server(),
  server({ name: "com.example/auth", slug: "com-example--auth", title: "Auth Example", authHint: "oauth" }),
  server({ name: "com.other/mcp", slug: "com-other--mcp", title: "Other", state: "down", vendor_keys: "" }),
];

// Visible text only: drop tags, keep the words.
const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("overview counts, tables and vendor column say Reachable instead of Up", () => {
  const html = renderOverview({ servers, nowMs: NOW }).html;
  assert.match(html, /<li><span class="s s-up">Reachable<\/span> <b>1<\/b><\/li>/);
  assert.match(html, /Reachable, sign-in required/);
  assert.match(html, /<th>Vendor<\/th><th>Servers<\/th><th>Reachable<\/th>/);
  assert.doesNotMatch(text(html), /\bUp\b/);
});

test("overview shows the approved definition under the counts and the count note", () => {
  const html = renderOverview({ servers, nowMs: NOW }).html;
  const metricsEnd = html.indexOf("</ul>", html.indexOf('<ul class="metrics">'));
  const defAt = html.indexOf(DEFINITION);
  assert.ok(defAt > metricsEnd && metricsEnd > 0, "definition comes after the counts");
  assert.ok(html.includes(COUNT_NOTE), "count note is present exactly");
  const nextHeading = html.indexOf("<h2", metricsEnd);
  assert.ok(defAt < nextHeading, "definition sits with the counts, before the next section");
});

test("server, vendor and about pages say Reachable instead of Up", () => {
  const detail = renderServerPage({
    server: server(),
    remotes: [remote(), remote({ id: 2, effective: "up", last_auth_hint: "auth_required", url: "https://mcp2.example.com/mcp" })],
    stats: new Map(),
    daily: new Map(),
    nowMs: NOW,
  }).html;
  assert.match(detail, /Reachable/);
  assert.match(detail, /Reachable \(sign-in required\)/);
  assert.doesNotMatch(text(detail), /\bUp\b/);
  assert.doesNotMatch(detail, /“Up”/);

  const vendor = renderVendorPage({ key: "example", servers, nowMs: NOW }).html;
  assert.match(vendor, /Reachable/);
  assert.doesNotMatch(text(vendor), /\bUp\b/);

  const about = renderAbout({}).html;
  assert.match(about, /<b>Reachable<\/b>/);
  assert.doesNotMatch(text(about), /\bUp\b/);
});

test("map filter, hex labels and badge say Reachable", () => {
  const model = buildMapModel({
    servers: [{ ...server(), remotes: [{ host: "mcp.example.com", url: "https://mcp.example.com/mcp" }], uptime_7d: 100, latency_ms: 12 }],
    nowMs: NOW,
  });
  const html = renderMap({ model, nowMs: NOW }).html;
  assert.match(html, /data-state="up" aria-pressed="false">Reachable <span>1<\/span>/);
  assert.match(html, /· Reachable · 7-day uptime/);
  assert.doesNotMatch(text(html), /\bUp\b/);
  // The map tooltip and drawer label the state in the browser script.
  assert.match(html, /signal\.textContent = data\.state === "up" \? "Reachable"/);

  assert.equal(STATE_LABEL.up, "Reachable");
  assert.match(badgeSvg("up"), /MCP status: reachable/);
});

test("copy has no em or en dashes", () => {
  const html = renderOverview({ servers, nowMs: NOW }).html;
  for (const line of [DEFINITION, COUNT_NOTE]) assert.doesNotMatch(line, /[\u2013\u2014]/);
  assert.ok(html.includes(COUNT_NOTE));
});

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite unavailable (needs Node 22.13+)";

test("API and stored values stay \"up\"", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const at = ago(0.1);
  d.raw
    .prepare(
      `INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, repository_url, registry_updated_at, tier, opted_out, added_at, removed_at)
       VALUES ('com.example/mcp', 'com-example--mcp', 'Example', 'An example MCP server.', 'example.com', 1, ',example,', '1.0.0', 'https://github.com/x/y', ?, 1, 0, ?, NULL)`,
    )
    .run(ago(48), ago(72));
  d.raw
    .prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES ('com.example/mcp', 'https://mcp.example.com/mcp', 'streamable-http', 'mcp.example.com', ?)")
    .run(at);
  d.raw
    .prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'open', last_http_status = 200, last_checked_at = ?, first_checked_at = ?, last_ok_at = ?")
    .run(at, ago(48), at);
  const env = { STATUS_DB: d };
  const ctx = { waitUntil() {} };
  const get = async (path) => (await handleStatusRequest(new Request("https://mcp.nodewright.com" + path), env, ctx, { now: () => NOW, cache: null })).text();

  const summary = JSON.parse(await get("/status/api/summary.json"));
  assert.equal(summary.servers[0].state, "up");
  assert.equal(summary.counts.up, 1);
  assert.ok(!("reachable" in summary.counts));

  const map = JSON.parse(await get("/status/api/map.json"));
  assert.equal(map.servers[0].state, "up");
  assert.equal(map.counts.up, 1);

  assert.equal(d.raw.prepare("SELECT state FROM remotes").get().state, "up");

  // The page for the same server shows the new label.
  const page = await get("/status");
  assert.match(page, /Reachable/);
});
