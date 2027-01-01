// Guards the /status size saving (issue #195): a page shaped like the live one
// stays under the live budget with room to spare, and the styles that moved to
// /status/overview.css are served, allowed by the CSP, and not inlined again.

import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_LIVE_BUDGET_BYTES } from "../scripts/check-live-status-size.mjs";
import { ORIGIN } from "../status/src/config.mjs";
import { OVERVIEW_SHEET_CSS, renderAbout, renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const LINK = '<link rel="stylesheet" href="/status/overview.css">';
const get = (path, env = {}) => handleStatusRequest(new Request(ORIGIN + path), env, null, { now: () => NOW, cache: null });

// Same row counts as the live page on 2027-01-01: 100 structured data entries,
// 25 rows in each server table and 45 vendors, with names and slugs as
// long as the live averages (20 and 26 characters).
function liveShapedServers() {
  const vendors = Array.from({ length: 45 }, (_, i) => `vendor${i}`);
  return Array.from({ length: 1000 }, (_, i) => {
    const id = String(i).padStart(4, "0");
    return {
      name: `com.fern-${id}/lantern-mcp`,
      slug: `com-fern-${id}--lantern-mcp`,
      title: `Lantern Servers ${id}`,
      vendor_keys: i < 45 ? `,${vendors[i]},` : "",
      state: i % 3 ? "up" : i % 2 ? "down" : "degraded",
      authHint: i % 2 ? "oauth" : null,
      failureReason: i % 3 ? null : "Timeout",
      uptime7d: 99.3, checks7d: 136, uptime30d: 99.3, checks30d: 136,
      lastChange: new Date(NOW - i * 3600_000).toISOString(),
      lastChecked: new Date(NOW).toISOString(),
      breakingChange: i >= 100 && i < 125,
      indexable: true,
      remotes: [],
    };
  });
}

test("a live-shaped overview stays at least 1,000 bytes under the live budget", (t) => {
  const { html } = renderOverview({ servers: liveShapedServers(), nowMs: NOW, lastRun: { finished_at: new Date(NOW).toISOString() } });
  assert.equal(html.split('"@type":"ListItem"').length - 1, 100);
  // Cloudflare adds about 470 bytes of agent meta tags to the live page.
  const bytes = Buffer.byteLength(html) + 470;
  t.diagnostic(`live-shaped overview ${bytes} bytes`);
  assert.ok(bytes <= DEFAULT_LIVE_BUDGET_BYTES - 1_000, `live-shaped overview ${bytes} bytes`);
});

test("moved overview styles are linked before the inline rules and not repeated inline", () => {
  const { html } = renderOverview({ servers: [], nowMs: NOW });
  assert.equal(html.split(LINK).length - 1, 1);
  assert.ok(html.indexOf(LINK) < html.indexOf("body.overview"), "inline rules must win ties");
  const moved = OVERVIEW_SHEET_CSS.split("\n").filter((line) => line.endsWith("}") && line.length > 1);
  assert.ok(moved.length > 40);
  for (const rule of moved) assert.ok(!html.includes(rule), `repeated inline: ${rule}`);
  assert.ok(!renderAbout().html.includes(LINK), "only the overview loads this stylesheet");
});

test("the overview stylesheet is served as CSS without a database", async () => {
  const res = await get("/status/overview.css");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.equal(await res.text(), OVERVIEW_SHEET_CSS);
});

test("the moved mcp-lock and drift styles keep square corners and wrapping counters", () => {
  assert.doesNotMatch(OVERVIEW_SHEET_CSS, /\.lock[^{}]*\{[^}]*border-radius:(?!0[;}])/);
  assert.doesNotMatch(OVERVIEW_SHEET_CSS, /\.drift[^{}]*\{[^}]*border-radius:(?!(?:0|4px)[;}])/);
  assert.doesNotMatch(OVERVIEW_SHEET_CSS, /\.drift[^{}]*\{[^}]*(?:white-space|overflow-wrap|word-wrap|text-wrap)/);
});

const sqlite = await loadSqlite();
test("only the /status CSP allows a same-origin stylesheet", { skip: sqlite ? false : "node:sqlite unavailable" }, async () => {
  const env = { STATUS_DB: createFakeD1(sqlite) };
  const styles = async (path) => {
    const res = await get(path, env);
    assert.equal(res.status, 200);
    return res.headers.get("content-security-policy").split("; ").find((item) => item.startsWith("style-src "));
  };
  assert.equal(await styles("/status"), "style-src 'self' 'unsafe-inline'");
  assert.equal(await styles("/status/about"), "style-src 'unsafe-inline'");
  assert.equal(await styles("/status/map"), "style-src 'unsafe-inline'");
});
