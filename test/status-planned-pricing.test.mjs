// Planned mcp-lock pricing page at /status/pricing: three tiers with prices,
// an upfront "planned, billing is not live yet" disclosure, a limit or downside
// right after each benefit, low-risk CTAs, no em/en dashes, and a link from the
// /status mcp-lock funnel and the site footer. SECURITY_SIGNALS_PUBLIC stays false.

import assert from "node:assert/strict";
import test from "node:test";

import { ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite unavailable";

async function getPricing() {
  const d = createFakeD1(sqlite);
  const res = await handleStatusRequest(new Request(`${ORIGIN}/status/pricing`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  return { res, html: await res.text() };
}

function tier(html, id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start > 0, `tier ${id} present`);
  const end = html.indexOf("</article>", start);
  return html.slice(start, end);
}

test("/status/pricing renders the three planned tiers with prices", { skip }, async () => {
  const { res, html } = await getPricing();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/status\/pricing">/);
  assert.match(html, /<body class="detail">/);
  const free = tier(html, "tier-free");
  assert.match(free, /\$0/);
  assert.match(free, /@nodewright\/mcp-lock/);
  assert.match(free, /\/status/);
  const team = tier(html, "tier-team");
  assert.match(team, /\$49\/mo/);
  assert.match(team, /drift alerts/i);
  assert.match(team, /private or custom server checks/i);
  const vendor = tier(html, "tier-vendor");
  assert.match(vendor, /\$399\/mo/);
  assert.match(vendor, /provenance feed/i);
  assert.match(vendor, /webhook/i);
});

test("planned pricing says upfront that paid tiers are planned and billing is not live", { skip }, async () => {
  const { html } = await getPricing();
  const h1 = html.indexOf("<h1");
  const firstTier = html.indexOf('id="tier-free"');
  const intro = html.slice(h1, firstTier);
  assert.match(intro, /planned/i);
  assert.match(intro, /billing is not live yet/i);
  assert.match(tier(html, "tier-team"), /Planned, billing not live yet/);
  assert.match(tier(html, "tier-vendor"), /Planned, billing not live yet/);
  assert.doesNotMatch(html, /stripe|<form|href="[^"]*(checkout|buy|subscribe)/i);
});

test("each tier names a limit or downside, and copy avoids hype, urgency and dashes", { skip }, async () => {
  const { html } = await getPricing();
  for (const id of ["tier-free", "tier-team", "tier-vendor"]) {
    assert.match(tier(html, id), /class="tier-limit">Limit:/, `${id} names a limit`);
  }
  const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
  assert.doesNotMatch(main, /\u2013|\u2014|&ndash;|&mdash;/);
  assert.doesNotMatch(main, /AI-powered|limited time|hurry|act now|% off|discount/i);
  assert.match(main, /href="mailto:support@nodewright\.com/);
  assert.match(main, /npx @nodewright\/mcp-lock init/);
});

test("/status links to planned pricing from the mcp-lock funnel and the footer", () => {
  const html = renderOverview({ servers: [], nowMs: NOW }).html;
  const start = html.indexOf('<section class="lock"');
  const section = html.slice(start, html.indexOf("</section>", start));
  assert.match(section, /<a href="\/status\/pricing">Planned pricing<\/a>/);
  const footer = html.slice(html.indexOf("<footer>"));
  assert.match(footer, /<a href="\/status\/pricing">Planned pricing<\/a>/);
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
});

test("mcp-lock link row can wrap on narrow screens now that it has three links", () => {
  const html = renderOverview({ servers: [], nowMs: NOW }).html;
  const at = html.indexOf("@media(max-width:760px){.lock{");
  assert.ok(at > 0, "mobile lock styles present");
  const block = html.slice(at, html.indexOf("}}", at) + 2);
  assert.match(block, /\.lock-links\{white-space:normal\}/, "mobile styles let the link row wrap");
});
