// Team Drift Alerts Phase 0 section on /status: the live $49/month Stripe
// payment link, early-access and cancel-anytime copy, an email option, three
// counters from data the overview already loads, no pill shapes, no security
// fields, and the compact mobile strip rules.

import assert from "node:assert/strict";
import test from "node:test";

import { ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
import { renderOverview } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const STRIPE = "https://buy.stripe.com/3cIfZgby55HU1qz90df7i02";
const MAILTO = "mailto:support@nodewright.com?subject=Team%20Drift%20Alerts%20early%20access";
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

function srv(i, extra = {}) {
  return {
    name: `com.v${i}/mcp`,
    slug: `com-v${i}--mcp`,
    title: `Vendor ${i}`,
    state: "up",
    authHint: null,
    indexable: true,
    remotes: [],
    lastChecked: ago(1),
    ...extra,
  };
}

function section(html) {
  const start = html.indexOf('<section class="drift" id="drift-alerts"');
  assert.ok(start > 0, "drift alerts section present");
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
}

function counters(sec) {
  const out = {};
  for (const m of sec.matchAll(/<b data-count="([a-z0-9-]+)">([^<]*)<\/b>/g)) out[m[1]] = m[2];
  return out;
}

test("drift alerts section sits after the mcp-lock funnel and before Needs attention", () => {
  const html = renderOverview({ servers: [srv(1)], nowMs: NOW }).html;
  const lock = html.indexOf('id="mcp-lock"');
  const drift = html.indexOf('id="drift-alerts"');
  const attention = html.indexOf("<h2>Needs attention</h2>");
  assert.ok(lock > 0 && drift > lock && attention > drift, "order: funnel, drift alerts, Needs attention");
  assert.equal(html.split('id="drift-alerts"').length - 1, 1, "one section");
});

test("primary CTA is the exact live Stripe payment link with $49/month", () => {
  const sec = section(renderOverview({ servers: [srv(1)], nowMs: NOW }).html);
  assert.ok(sec.includes(`<a class="drift-buy" href="${STRIPE}">`), "exact Stripe URL on the primary button");
  assert.match(sec, /\$49/);
  assert.match(sec, /month/);
});

test("copy near the button says early access, alerts are sending, cancel anytime, and the limits", () => {
  const sec = section(renderOverview({ servers: [srv(1)], nowMs: NOW }).html);
  const cta = sec.slice(sec.indexOf('class="drift-cta"'));
  assert.match(cta, /early-access subscription/i);
  assert.match(cta, /alerts are sending now/i);
  assert.match(cta, /cancel anytime/i);
  assert.match(cta, /billing starts today at \$49 a month/i);
  assert.doesNotMatch(cta, /not sending yet/i);
  assert.match(cta, /we only read tools that need no sign-in/i);
  assert.ok(cta.indexOf("Billing starts today") < cta.indexOf("drift-buy"), "billing disclosure comes before the checkout button");
  assert.match(sec, /Limit:/);
  assert.doesNotMatch(sec, /billing starts when alerts launch|founding|refundable/i, "no stale mockup billing promise");
  assert.doesNotMatch(sec, /\u2013|\u2014|&ndash;|&mdash;/);
  assert.doesNotMatch(sec, /AI-powered|limited time|hurry|act now|% off|discount|customers|trusted by/i);
});

test("secondary CTA is a mailto to support with the early access subject, and there is no form", () => {
  const sec = section(renderOverview({ servers: [srv(1)], nowMs: NOW }).html);
  assert.ok(sec.includes(`href="${MAILTO}"`), "mailto with prefilled subject");
  assert.doesNotMatch(sec, /<form|<input|<textarea/i);
});

test("no pill boxes or pill badges in the section or its CSS", () => {
  const html = renderOverview({ servers: [srv(1)], nowMs: NOW }).html;
  const sec = section(html);
  assert.doesNotMatch(sec, /class="[^"]*(pill|badge|chip)/);
  const css = [...html.matchAll(/\.drift[^{]*\{([^}]*)\}/g)].map((m) => m[1]).join("\n");
  assert.ok(css.length > 0, "drift CSS present");
  for (const m of css.matchAll(/border-radius:\s*([^;}]+)/g)) {
    assert.ok(["0", "4px"].includes(m[1].trim()), `radius ${m[1]} is square or 4px`);
  }
  assert.match(html, /\.drift\{[^}]*border-left:2px solid var\(--mint\)/, "2px mint left accent");
});

test("drift counter text keeps wrapping and no other CSS rule turns it off", () => {
  const html = renderOverview({ servers: [srv(1)], nowMs: NOW, breakingUnavailable: true }).html;
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  let wraps = false;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1].split(/,(?![^()]*\))/).map((s) => s.trim());
    for (const declaration of rule[2].split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration.slice(colon + 1).replace(/!\s*important/i, "").trim().toLowerCase();
      const disablesWrapping =
        ((property === "overflow-wrap" || property === "word-wrap") && !["anywhere", "break-word"].includes(value)) ||
        (property === "white-space" && ["nowrap", "pre"].includes(value)) ||
        ((property === "text-wrap" || property === "text-wrap-mode") && value === "nowrap") ||
        property === "all";
      for (const selector of selectors) {
        if (selector === ".drift-counts b" && property === "overflow-wrap" && value === "anywhere") wraps = true;
        if (!disablesWrapping) continue;
        const parts = selector.split(/\s*[>+~]\s*|\s+/);
        const last = parts.filter(Boolean).pop() || "";
        const element = last.match(/^[a-z][a-z0-9]*/i);
        // Only the counter itself or an ancestor can inherit or set its wrapping.
        const relevantElements = ["html", "body", "main", "section", "div", "b", "strong"];
        if (element && !relevantElements.includes(element[0].toLowerCase())) continue;
        const classes = [...last.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
        const ids = [...last.matchAll(/#([\w-]+)/g)].map((m) => m[1]);
        const counterContext = ["overview", "drift", "drift-main", "drift-counts"];
        if (classes.some((c) => !counterContext.includes(c))) continue;
        if (ids.some((id) => id !== "drift-alerts")) continue;
        if (last.includes("::") || /:(before|after|hover|focus)/.test(last)) continue;
        if (parts.some((part) => /^(td|th|tr|table|tbody|thead)$|^\.detail$/.test(part))) continue;
        assert.fail("CSS turns off Drift counter wrapping: " + selector + " { " + property + ": " + value + " }");
      }
    }
  }
  assert.ok(wraps, "unavailable counter wraps inside its column");
  for (const tag of section(html).matchAll(/<(?:div|section|b|p)\b[^>]*\bstyle\s*=\s*"[^"]*"[^>]*>/gi)) {
    assert.doesNotMatch(tag[0], /overflow-wrap|word-wrap|white-space|text-wrap|all\s*:/i);
  }
});

test("no security-signal fields or audit-preview counts appear in the section", () => {
  const servers = [srv(1, { security_flags_json: '["x"]', securityFlags: ["x"], ownerMismatch: true })];
  const sec = section(renderOverview({ servers, nowMs: NOW }).html);
  assert.doesNotMatch(sec, /security|audit|mismatch|flags/i);
  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
});

test("the three counters come from data the overview already has", () => {
  const servers = [
    srv(1, { lastChecked: ago(2) }),
    srv(2, { lastChecked: ago(23) }),
    srv(3, { lastChecked: ago(30) }),
    srv(4, { lastChecked: null }),
    srv(5, { lastChecked: ago(1), opted_out: 1 }),
    srv(6, { lastChecked: ago(3), breakingChange: true }),
    srv(7, { lastChecked: ago(3), breakingChange: true, opted_out: 1 }),
  ];
  const c = counters(section(renderOverview({ servers, nowMs: NOW }).html));
  assert.equal(c["checked-24h"], "3", "checked in last 24h: 1, 2 and 6; opted-out 5 excluded, 3 stale, 4 never");
  assert.equal(c.tracked, "5", "tracked visible servers");
  assert.equal(c["breaking-7d"], "1", "visible servers with a breaking tool change in 7 days");

  const other = [srv(1), srv(2, { breakingChange: true }), srv(3, { breakingChange: true })];
  const c2 = counters(section(renderOverview({ servers: other, nowMs: NOW }).html));
  assert.deepEqual(c2, { "checked-24h": "3", tracked: "3", "breaking-7d": "2" }, "numbers change with the data");
});

test("desktop split layout and mobile compact strip rules exist", () => {
  const html = renderOverview({ servers: [srv(1)], nowMs: NOW }).html;
  const sec = section(html);
  assert.match(sec, /class="drift-main"/);
  assert.match(sec, /class="drift-cta"/);
  assert.match(sec, /class="drift-counts"/);
  assert.match(sec, /class="drift-triggers"/);
  assert.match(html, /\.drift\{[^}]*grid-template-columns:minmax\(0,1\.35fr\) minmax\(0,1fr\)/, "two columns on desktop");
  const mobile = html.match(/@media\(max-width:720px\)\{(.*?)\}\}/);
  assert.ok(mobile, "mobile breakpoint at 720px");
  assert.match(mobile[1], /\.drift\{[^}]*grid-template-columns:minmax\(0,1fr\)/, "collapses to one column");
  assert.match(mobile[1], /[.{,]drift-triggers[^{]*\{display:none\}/, "trigger list hidden in the compact strip");
});

const sqlite = await loadSqlite();
test("live /status route renders the drift alerts section with real counters", { skip: sqlite ? false : "node:sqlite unavailable" }, async () => {
  const d = createFakeD1(sqlite);
  const res = await handleStatusRequest(new Request(`${ORIGIN}/status`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
  assert.equal(res.status, 200);
  const sec = section(await res.text());
  assert.ok(sec.includes(STRIPE));
  const c = counters(sec);
  assert.deepEqual(Object.keys(c).sort(), ["breaking-7d", "checked-24h", "tracked"]);
  for (const v of Object.values(c)) assert.match(v, /^[0-9,]+$/);
});

test("a failed breaking-change query shows unavailable, never 0, in the new counter", { skip: sqlite ? false : "node:sqlite unavailable" }, async (t) => {
  t.mock.method(console, "error", () => {});
  const get = async (d) => {
    const res = await handleStatusRequest(new Request(ORIGIN + "/status"), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
    assert.equal(res.status, 200);
    return section(await res.text());
  };
  const ok = counters(await get(createFakeD1(sqlite)));
  assert.equal(ok["breaking-7d"], "0", "a successful query with no changes is a real 0");

  const d = createFakeD1(sqlite);
  const prepare = d.prepare.bind(d);
  let failures = 0;
  d.prepare = (sql) => {
    if (sql.includes("SELECT c.server_name, c.change_type, c.fields_json")) {
      failures++;
      throw new Error("simulated D1 failure");
    }
    return prepare(sql);
  };
  const sec = await get(d);
  assert.equal(failures, 1);
  const c = counters(sec);
  assert.equal(c["breaking-7d"], "unavailable");
  assert.equal(c["checked-24h"], ok["checked-24h"]);
  assert.equal(c.tracked, ok.tracked);
});

test("terms page describes the paid plan, and both checkout buttons link to that section", async () => {
  const { termsHtml } = await import("../remote/site-pages.mjs");
  const { renderPricing } = await import("../status/src/pages.mjs");
  const terms = termsHtml();
  const start = terms.indexOf('<h2 id="paid">');
  assert.ok(start > 0, "paid plan section exists on /terms");
  const next = terms.indexOf("<h2", start + 1);
  const paid = terms.slice(start, next < 0 ? terms.indexOf("<footer", start) : next);
  assert.match(paid, /\$49 per month/);
  assert.match(paid, /starting at checkout/i);
  assert.match(paid, /alerts are sending now/i);
  assert.match(paid, /cancel anytime/i);
  assert.match(paid, /To cancel or ask for a refund, email <a href="mailto:support@nodewright.com">support@nodewright.com<\/a>/);
  assert.doesNotMatch(paid, /\u2013|\u2014|&ndash;|&mdash;|full refund|guarantee/i);

  const pricing = renderPricing();
  const teamStart = pricing.indexOf('id="tier-team"');
  const regions = {
    "/status": section(renderOverview({ servers: [srv(1)], nowMs: NOW }).html).split('class="drift-cta"')[1],
    "/status/pricing": pricing.slice(teamStart, pricing.indexOf("</article>", teamStart)),
  };
  for (const [path, region] of Object.entries(regions)) {
    const button = region.indexOf('<a class="drift-buy" href="' + STRIPE + '">');
    const link = region.indexOf('<a href="/terms#paid">Terms</a>');
    assert.ok(button > 0, path + " has the checkout button");
    assert.ok(link > 0 && link < button, path + " links to the paid plan terms above the checkout button");
    assert.ok(region.slice(link, button).length < 60, path + " terms link is near the checkout button");
  }
});
