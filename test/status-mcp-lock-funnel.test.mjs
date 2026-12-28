// /status mcp-lock funnel: the strip renders with the copy command, npm and
// GitHub Action links, plain metadata, no pill shapes, and the /status CSP
// allows the same-origin copy script without 'unsafe-inline'.

import assert from "node:assert/strict";
import test from "node:test";

import { ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { LOCK_COPY_JS, MCP_LOCK_COMMAND, renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const overview = () => renderOverview({ servers: [], nowMs: NOW }).html;

test("overview shows the mcp-lock funnel between the metrics and Needs attention", () => {
  const html = overview();
  const metrics = html.indexOf('<ul class="metrics">');
  const lock = html.indexOf('<section class="lock" id="mcp-lock" aria-labelledby="mcp-lock-title">');
  const attention = html.indexOf("<h2>Needs attention</h2>");
  assert.ok(metrics > 0 && lock > metrics && attention > lock, "funnel sits after metrics and before Needs attention");
  assert.equal(html.split('id="mcp-lock"').length - 1, 1, "one funnel");
  assert.match(html, /<h2 id="mcp-lock-title">Pin your remote MCP servers in CI<\/h2>/);
  assert.equal(MCP_LOCK_COMMAND, "npx @nodewright/mcp-lock init");
  assert.ok(html.includes(`<code>${MCP_LOCK_COMMAND}</code><button type="button" data-copy-lock="${MCP_LOCK_COMMAND}">Copy</button>`), "copy command and button");
  assert.ok(html.includes('<a href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">npm package</a>'));
  assert.ok(html.includes('<a href="https://github.com/nodewright-llc/mcp-registry/tree/main/mcp-lock" rel="noopener">GitHub Action</a>'));
  assert.ok(html.includes('<p class="lock-meta">MIT · Zero runtime deps · SLSA v1 provenance</p>'));
  assert.ok(html.includes('<script src="/status/lock.js"></script>'), "copy script loaded from same origin");
  assert.ok(!/<script>[^<]/.test(html.replace(/<script type="application\/ld\+json">/g, "")), "no inline script on overview");
});

test("mcp-lock funnel uses sharp corners, no pills, and no dashes", () => {
  const html = overview();
  const lockCss = [...html.matchAll(/\.lock[^{]*\{([^}]*)\}/g)].map((m) => m[1]).join("\n");
  assert.ok(lockCss.length > 0);
  assert.doesNotMatch(lockCss, /border-radius:(?!0[;}])/);
  const start = html.indexOf('<section class="lock"');
  const section = html.slice(start, html.indexOf("</section>", start));
  assert.doesNotMatch(section, /\u2013|\u2014/);
  assert.doesNotMatch(section, /class="[^"]*(pill|badge)/);
});

test("security signals stay private", () => {
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
});

const sqlite = await loadSqlite();
test("/status CSP allows the same-origin copy script, which copies the command", { skip: sqlite ? false : "node:sqlite unavailable" }, async () => {
  const d = createFakeD1(sqlite);
  const get = (path) => handleStatusRequest(new Request(`${ORIGIN}${path}`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  const res = await get("/status");
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('id="mcp-lock"'));
  const csp = res.headers.get("content-security-policy");
  const script = csp.split("; ").find((x) => x.startsWith("script-src "));
  assert.equal(script, "script-src 'self' https://static.cloudflareinsights.com");
  assert.ok(!csp.includes("*"));
  const js = await get("/status/lock.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  const body = await js.text();
  assert.equal(body, LOCK_COPY_JS);
  assert.match(body, /navigator\.clipboard\.writeText/);
  assert.match(body, /"Copied"/);
  const about = await get("/status/about");
  assert.ok(!(await about.text()).includes('id="mcp-lock"'), "about page has no funnel");
  assert.doesNotMatch(about.headers.get("content-security-policy"), /script-src 'self'/);
});
