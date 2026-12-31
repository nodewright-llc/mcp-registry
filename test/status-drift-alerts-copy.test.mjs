import test from "node:test";
import assert from "node:assert/strict";
import { renderOverview, renderPricing } from "../status/src/pages.mjs";
import { handleAlertsRequest } from "../status/src/alerts-setup.mjs";
import { privacyHtml } from "../remote/site-pages.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

test("pricing lists every Drift Alerts trigger and describes usual alert timing", () => {
  const html = renderPricing();
  assert.ok(html.includes("Alerts are on for added, removed and changed tools, plus server down and back up."));
  assert.ok(html.includes("After we spot a change, we send the alert with the next batch, usually about every 15 minutes."));
  assert.doesNotMatch(html, /Alerts are already on/);
});

test("alerts setup page describes usual alert timing", async () => {
  const env = { STATUS_DB: createFakeD1(await loadSqlite()), ALERTS_SECRET_KEY: "test-only-destination-key-not-real" };
  const response = await handleAlertsRequest(new Request("https://mcp.nodewright.com/status/alerts"), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("After we spot a change, your alert goes out in the next batch, usually about every 15 minutes."));
});

test("privacy names the services that receive alert content and destinations", () => {
  const html = privacyHtml();
  assert.ok(html.includes("<p>To deliver alerts, we send the alert content and your email address through Cloudflare Email Service for email alerts, or send the alert content to your Slack webhook URL for Slack alerts.</p>"));
});

test("status buy block lists Drift Alerts limits before the checkout button", () => {
  const { html } = renderOverview({ servers: [], nowMs: Date.parse("2026-12-30T12:00:00Z") });
  const start = html.indexOf('id="drift-alerts"');
  assert.ok(start >= 0);
  const section = html.slice(start, html.indexOf("</section>", start));
  const cta = section.slice(section.indexOf('class="drift-cta"'));
  const limits = "Limits: up to 10 servers, one email or Slack destination, and at most 20 alerts a day.";
  assert.ok(cta.includes(limits));
  assert.ok(cta.indexOf(limits) < cta.indexOf("drift-buy"));
});
