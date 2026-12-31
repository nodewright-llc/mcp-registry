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

test("/status/pricing renders the three tiers with prices", { skip }, async () => {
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
  assert.match(team, /which tool changed and which fields changed/i);
  assert.match(team, /Email or Slack alerts/);
  assert.match(team, /alerts are sending now/i);
  assert.ok(team.indexOf("Billing starts today") < team.indexOf("drift-buy"), "billing disclosure comes before the checkout button");
  const vendor = tier(html, "tier-vendor");
  assert.match(vendor, /\$399\/mo/);
  assert.match(vendor, /provenance feed/i);
  assert.match(vendor, /webhook/i);
});

test("pricing says upfront that Team early access is open and Vendor / API is still planned", { skip }, async () => {
  const { html } = await getPricing();
  const h1 = html.indexOf("<h1");
  const firstTier = html.indexOf('id="tier-free"');
  const intro = html.slice(h1, firstTier);
  assert.match(intro, /early access/i);
  assert.match(intro, /Vendor \/ API is still planned/i);
  assert.doesNotMatch(html, /billing is not live yet\. There is no checkout|no checkout and no payment on this site/i);
  const team = tier(html, "tier-team");
  assert.match(team, /Early access/);
  assert.doesNotMatch(team, /Planned, billing not live yet/);
  assert.match(tier(html, "tier-vendor"), /Planned, billing not live yet/);
});

test("Team tier sells early access through the exact live Stripe link, with the email option and no form", { skip }, async () => {
  const { html } = await getPricing();
  const team = tier(html, "tier-team");
  assert.ok(team.includes('<a class="drift-buy" href="https://buy.stripe.com/3cIfZgby55HU1qz90df7i02">'), "exact Stripe URL");
  assert.ok(team.includes('href="mailto:support@nodewright.com?subject=Team%20Drift%20Alerts%20early%20access"'), "mailto option");
  assert.match(team, /early-access subscription/i);
  assert.match(team, /alerts are sending now/i);
  assert.match(team, /cancel anytime/i);
  assert.match(team, /billing starts today at \$49 a month/i);
  assert.doesNotMatch(html, /<form|<input/i);
  // Only the Team tier links to checkout. Free and Vendor / API have no payment link.
  assert.equal(html.split("buy.stripe.com").length - 1, 1, "one Stripe link on the page");
  for (const id of ["tier-free", "tier-vendor"]) assert.doesNotMatch(tier(html, id), /stripe|checkout|buy\./i, id + " has no checkout");
  const css = [...html.matchAll(/\.tier \.(?:drift-buy|drift-mail|early)[^{]*\{([^}]*)\}/g)].map((m) => m[1]).join("\n");
  assert.ok(css.length > 0);
  for (const m of css.matchAll(/border-radius:\s*([^;}]+)/g)) assert.equal(m[1].trim(), "4px");
  assert.doesNotMatch(team, /class="[^"]*(pill|badge|chip)/);
});

test("each tier names a limit or downside, and copy avoids hype, urgency and dashes", { skip }, async () => {
  const { html } = await getPricing();
  for (const id of ["tier-free", "tier-team", "tier-vendor"]) {
    assert.match(tier(html, id), id === "tier-team" ? /class="tier-limit">[^<]*Limits: this is an early-access plan for up to 10 servers/ : /class="tier-limit">Limit:/, `${id} names a limit`);
  }
  const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
  assert.doesNotMatch(main, /\u2013|\u2014|&ndash;|&mdash;/);
  assert.doesNotMatch(main, /AI-powered|limited time|hurry|act now|% off|discount/i);
  assert.match(main, /href="mailto:support@nodewright\.com/);
  assert.match(main, /npx @nodewright\/mcp-lock init/);
});

test("/status links to pricing from the mcp-lock funnel and the footer", () => {
  const html = renderOverview({ servers: [], nowMs: NOW }).html;
  const start = html.indexOf('<section class="lock"');
  const section = html.slice(start, html.indexOf("</section>", start));
  assert.match(section, /<a href="\/status\/pricing">Pricing<\/a>/);
  const footer = html.slice(html.indexOf("<footer>"));
  assert.match(footer, /<a href="\/status\/pricing">Pricing<\/a>/);
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
});

test("mcp-lock link row can wrap on narrow screens now that it has three links", () => {
  const html = renderOverview({ servers: [], nowMs: NOW }).html;
  const at = html.indexOf("@media(max-width:760px){.lock{");
  assert.ok(at > 0, "mobile lock styles present");
  const block = html.slice(at, html.indexOf("}}", at) + 2);
  assert.match(block, /\.lock-links\{white-space:normal\}/, "mobile styles let the link row wrap");
});
