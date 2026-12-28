OpenAI Codex v0.179.0
--------
workdir: /workspace/mcp-pricing-pr
model: gpt-6.3-astra
provider: openai
approval: on-request
sandbox: read-only
reasoning effort: none
reasoning summaries: none
session id: 01a2bd9d-9cac-71e1-90d8-fc5f2fc7f439
--------
user
changes against 'origin/main'
exec
/bin/bash -lc 'git diff 969d14767317f9988befb3ad85235c3d91887bd5 --stat | tail -40; ls .claude/rules; find . -name AGENTS*.md' in /workspace/mcp-pricing-pr
 succeeded in 0ms:
 CHANGELOG.md                         |  1 +
 status/src/html.mjs                  |  2 +-
 status/src/pages.mjs                 | 73 ++++++++++++++++++++++++++++++-
 status/src/routes.mjs                |  5 ++-
 test/status-planned-pricing.test.mjs | 83 ++++++++++++++++++++++++++++++++++++
 5 files changed, 161 insertions(+), 3 deletions(-)
health.md
hosted-worker.md
status.md
tests.md
./AGENTS.md

exec
/bin/bash -lc 'cat .claude/rules/{status,tests}.md; git diff 969d14767317f9988befb3ad85235c3d91887bd5 | cut -c1-350' in /workspace/mcp-pricing-pr
 succeeded in 0ms:
---
paths:
  - "status/**"
  - "scripts/seed-tracked.mjs"
---

# Status Worker

- The checker may call `tools/list`. It never calls `tools/call`.
- Status D1 tests need Node 22.13+ (`node:sqlite`). On older Node they skip and the rest of `npm test` still runs.
- Do not run live D1 commands. Commands marked "Ryan-only, changes the live database" are never run by agents.
- Keep `invocation_logs = false` in `status/wrangler.toml`.
- Do not put `FEED_SIGNING_PRIVATE_KEY` or any other secret in the repo, in logs, or in a PR.
---
paths:
  - "test/**"
---

# Tests

- Use made-up example words in tests and fixtures.
- Never put real search query text, user agents, or IPs in tests, fixtures, commits, or logs.
diff --git a/CHANGELOG.md b/CHANGELOG.md
index 0dd2f22..63a2f96 100644
--- a/CHANGELOG.md
+++ b/CHANGELOG.md
@@ -1,6 +1,7 @@
 # Changelog
 
 ## Unreleased
+- Planned mcp-lock pricing page at `/status/pricing`: Free $0, Team $49/mo and Vendor / API $399/mo, with an upfront note that the paid tiers are planned and billing is not live yet. Linked from the `/status` mcp-lock strip and the footer. No billing, checkout or D1 change. `SECURITY_SIGNALS_PUBLIC` stays false.
 - Live MCP Ecosystem Map at `/status/map`, with a compact `/status/api/map.json` of every monitored server, category honeycomb clusters, and a Status Table / Ecosystem Map switch on `/status`. Categories are classified from registry name, title and description. No D1 migration. Public map output stays free of security-signal fields while `SECURITY
 - Status D1 migration `0004_trust_signals.sql` adds shadow-mode trust-signal storage (`security_events`, `remotes.security_flags_json`, `remotes.security_checked_at`). Checks stay passive and reuse existing probe, OAuth, and `tools/list` responses. Public `/status` pages, JSON, feeds, badges, and `/mcp` tools are unchanged while `SECURITY_SIGNALS_
 - Status D1 migration `0003_permanent_telemetry.sql` adds daily failure counters and p95 latency, plus permanent `state_transitions`. Hot raw `checks` stay 30 days; completed UTC days archive to R2 `mcp-status-archive` as gzipped NDJSON. `daily`, `tool_changes`, and `state_transitions` stay permanent. Apply with `npx wrangler d1 migrations apply n
diff --git a/status/src/html.mjs b/status/src/html.mjs
index f1a5c74..426a525 100644
--- a/status/src/html.mjs
+++ b/status/src/html.mjs
@@ -125,7 +125,7 @@ ${head.inlineInstall ? "" : communityInstallStrip()}
 ${body}
 <footer>
 <p>${DISCLAIMER.map(esc).join(" ")}</p>
-<p>Run by NodeWright LLC. No paid placement or paid ranking, ever. Registry text is publisher-supplied and shown as-is (escaped). <a href="${attr(ABOUT_URL)}">Methodology and opt-out</a> · <a href="/status/corrections">Correction log</a> · <a href="/status/feeds/changes.json">Tool-change JSON</a> · <a href="/status/feeds/changes.atom">Atom</a> 
+<p>Run by NodeWright LLC. No paid placement or paid ranking, ever. Registry text is publisher-supplied and shown as-is (escaped). <a href="${attr(ABOUT_URL)}">Methodology and opt-out</a> · <a href="/status/corrections">Correction log</a> · <a href="/status/pricing">Planned pricing</a> · <a href="/status/feeds/changes.json">Tool-change JSON</a> 
 </footer>
 </body>
 </html>`;
diff --git a/status/src/pages.mjs b/status/src/pages.mjs
index afd13b8..bde2218 100644
--- a/status/src/pages.mjs
+++ b/status/src/pages.mjs
@@ -389,7 +389,7 @@ function mcpLockFunnel() {
 <div><h2 id="mcp-lock-title">Pin your remote MCP servers in CI</h2>
 <p>mcp-lock writes <code>mcp-lock.json</code> from your MCP config. <code>mcp-lock check</code> fails CI when a remote server quietly changes its tools, auth, or owner. It covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes.</p></div>
 <div class="lock-run"><div class="lock-cmd"><code>${esc(MCP_LOCK_COMMAND)}</code><button type="button" data-copy-lock="${attr(MCP_LOCK_COMMAND)}">Copy</button></div>
-<p class="lock-links"><a href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">npm package</a><a href="https://github.com/nodewright-llc/mcp-registry/tree/main/mcp-lock" rel="noopener">GitHub Action</a></p></div>
+<p class="lock-links"><a href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">npm package</a><a href="https://github.com/nodewright-llc/mcp-registry/tree/main/mcp-lock" rel="noopener">GitHub Action</a><a href="/status/pricing">Planned pricing</a></p></div>
 <p class="lock-meta">MIT · Zero runtime deps · SLSA v1 provenance</p>
 </section>
 <script src="/status/lock.js"></script>`;
@@ -486,6 +486,77 @@ ${breakingSection(visible)}
   return { html, indexable: true, counts };
 }
 
+
+// --- Planned pricing ----------------------------------------------------------
+
+// Planned mcp-lock pricing at /status/pricing. Static page, no database read.
+// Paid tiers are planned only: no billing, checkout or Stripe is wired.
+const PRICING_CSS = `${DETAIL_CSS}
+.tiers{display:grid;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));gap:14px;margin:18px 0}
+.tier{border:1px solid var(--line);border-radius:6px;background:#121a26;padding:16px 18px}
+.tier h2{font-size:17px;margin:0 0 4px}
+.tier .price{font-size:26px;font-weight:650;margin:6px 0}
+.tier .planned{display:inline-block;border:1px solid var(--line);padding:2px 8px;font-size:12px;color:var(--soft)}
+.tier ul{padding-left:18px;margin:10px 0}
+.tier .tier-limit{color:var(--soft);border-left:2px solid var(--line);padding-left:10px}
+`;
+
+export function renderPricing() {
+  const body = `<main>
+<nav class="crumbs"><a href="/status">Status</a> › Planned pricing</nav>
+<h1>Planned mcp-lock pricing</h1>
+<p>These are the planned prices for mcp-lock and the provenance feed. The paid tiers are planned, and billing is not live yet. There is no checkout and no payment on this site. Prices could change before billing opens.</p>
+<div class="tiers">
+<article class="tier" id="tier-free">
+<h2>Free</h2>
+<p class="price">$0</p>
+<ul>
+<li>The open-source <code>@nodewright/mcp-lock</code> CLI, which writes <code>mcp-lock.json</code> and fails CI when a pinned remote server changes.</li>
+<li>The public <a href="/status">/status</a> board of remote MCP server checks.</li>
+</ul>
+<p class="tier-limit">Limit: mcp-lock covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes. You run it yourself in your own CI.</p>
+<p><a class="btn" href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">Use the free CLI</a></p>
+<p class="muted"><code>${esc(MCP_LOCK_COMMAND)}</code></p>
+</article>
+<article class="tier" id="tier-team">
+<h2>Team</h2>
+<p class="price">$49/mo</p>
+<p class="planned">Planned, billing not live yet</p>
+<ul>
+<li>Scheduled drift alerts for your team's lockfiles.</li>
+<li>Private or custom server checks.</li>
+</ul>
+<p class="tier-limit">Limit: not available yet, so you cannot sign up or pay today. It would not replace running the free CLI in CI, and a drift alert is not a security audit.</p>
+<p><a href="mailto:support@nodewright.com?subject=mcp-lock%20Team%20interest">Email us if you want Team when it opens</a></p>
+</article>
+<article class="tier" id="tier-vendor">
+<h2>Vendor / API</h2>
+<p class="price">$399/mo</p>
+<p class="planned">Planned, billing not live yet</p>
+<ul>
+<li>A high-volume provenance feed.</li>
+<li>Webhook and API access for security and gateway vendors.</li>
+</ul>
+<p class="tier-limit">Limit: not available yet, so there is no API key or webhook to set up today. Provenance data shows objective facts. It is not a safety verdict, a security audit, or a malware scan.</p>
+<p><a href="mailto:support@nodewright.com?subject=mcp-lock%20Vendor%20API%20interest">Email us if you want Vendor / API when it opens</a></p>
+</article>
+</div>
+<p class="muted">Questions about the planned tiers: <a href="mailto:support@nodewright.com">support@nodewright.com</a>. Nothing here charges you, and the free CLI and status board stay free.</p>
+</main>`;
+  return layout(
+    {
+      bodyClass: "detail",
+      inlineInstall: true,
+      extraCss: PRICING_CSS,
+      title: "Planned mcp-lock pricing | NodeWright",
+      description: "Planned prices for mcp-lock: Free $0, Team $49/mo and Vendor / API $399/mo. Paid tiers are planned and billing is not live yet.",
+      canonical: "/status/pricing",
+      indexable: true,
+    },
+    `${statusTop(null)}\n${body}`,
+  );
+}
+
 // --- Vendor page --------------------------------------------------------------
 
 export function renderVendorPage({ key, servers, nowMs }) {
diff --git a/status/src/routes.mjs b/status/src/routes.mjs
index 48dbe9b..145552b 100644
--- a/status/src/routes.mjs
+++ b/status/src/routes.mjs
@@ -32,7 +32,7 @@ import { esc } from "./html.mjs";
 import { buildMapModel, publicMapJson } from "./map-data.mjs";
 import { faviconResponse } from "./map-favicon.mjs";
 import { MAP_JS, renderMap } from "./map-page.mjs";
-import { LOCK_COPY_JS, displayName, renderAbout, renderCorrections, renderError, renderNotFound, renderOverview, renderServerPage, renderVendorPage } from "./pages.mjs";
+import { LOCK_COPY_JS, displayName, renderAbout, renderCorrections, renderError, renderNotFound, renderOverview, renderPricing, renderServerPage, renderVendorPage } from "./pages.mjs";
 import { parseProvenanceQuery, provenanceCacheSuffix, queryProvenance } from "./provenance.mjs";
 import { isOptedOut } from "./scheduler.mjs";
 import { STATE_LABEL, effectiveState, serverState } from "./state.mjs";
@@ -320,6 +320,9 @@ export async function route(request, env, { now = () => Date.now(), registryLook
   if (path === "/status/lock.js") {
     return respond(LOCK_COPY_JS, { type: "text/javascript; charset=utf-8", maxAge: CACHE_TTL.page });
   }
+  if (path === "/status/pricing") {
+    return html(renderPricing(), CACHE_TTL.page);
+  }
   if (path === "/status/about") {
     return html(renderAbout({ publicKey: publicKeyFromPem(env?.FEED_SIGNING_PRIVATE_KEY) }).html, 300);
   }
diff --git a/test/status-planned-pricing.test.mjs b/test/status-planned-pricing.test.mjs
new file mode 100644
index 0000000..94f02a5
--- /dev/null
+++ b/test/status-planned-pricing.test.mjs
@@ -0,0 +1,83 @@
+// Planned mcp-lock pricing page at /status/pricing: three tiers with prices,
+// an upfront "planned, billing is not live yet" disclosure, a limit or downside
+// right after each benefit, low-risk CTAs, no em/en dashes, and a link from the
+// /status mcp-lock funnel and the site footer. SECURITY_SIGNALS_PUBLIC stays false.
+
+import assert from "node:assert/strict";
+import test from "node:test";
+
+import { ORIGIN, SECURITY_SIGNALS_PUBLIC } from "../status/src/config.mjs";
+import { renderOverview } from "../status/src/pages.mjs";
+import { handleStatusRequest } from "../status/src/routes.mjs";
+import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";
+
+const NOW = Date.parse("2026-12-28T12:00:00Z");
+const sqlite = await loadSqlite();
+const skip = sqlite ? false : "node:sqlite unavailable";
+
+async function getPricing() {
+  const d = createFakeD1(sqlite);
+  const res = await handleStatusRequest(new Request(`${ORIGIN}/status/pricing`), { STATUS_DB: d }, null, { now: () => NOW, cache: null });
+  return { res, html: await res.text() };
+}
+
+function tier(html, id) {
+  const start = html.indexOf(`id="${id}"`);
+  assert.ok(start > 0, `tier ${id} present`);
+  const end = html.indexOf("</article>", start);
+  return html.slice(start, end);
+}
+
+test("/status/pricing renders the three planned tiers with prices", { skip }, async () => {
+  const { res, html } = await getPricing();
+  assert.equal(res.status, 200);
+  assert.match(res.headers.get("content-type"), /text\/html/);
+  assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/status\/pricing">/);
+  assert.match(html, /<body class="detail">/);
+  const free = tier(html, "tier-free");
+  assert.match(free, /\$0/);
+  assert.match(free, /@nodewright\/mcp-lock/);
+  assert.match(free, /\/status/);
+  const team = tier(html, "tier-team");
+  assert.match(team, /\$49\/mo/);
+  assert.match(team, /drift alerts/i);
+  assert.match(team, /private or custom server checks/i);
+  const vendor = tier(html, "tier-vendor");
+  assert.match(vendor, /\$399\/mo/);
+  assert.match(vendor, /provenance feed/i);
+  assert.match(vendor, /webhook/i);
+});
+
+test("planned pricing says upfront that paid tiers are planned and billing is not live", { skip }, async () => {
+  const { html } = await getPricing();
+  const h1 = html.indexOf("<h1");
+  const firstTier = html.indexOf('id="tier-free"');
+  const intro = html.slice(h1, firstTier);
+  assert.match(intro, /planned/i);
+  assert.match(intro, /billing is not live yet/i);
+  assert.match(tier(html, "tier-team"), /Planned, billing not live yet/);
+  assert.match(tier(html, "tier-vendor"), /Planned, billing not live yet/);
+  assert.doesNotMatch(html, /stripe|<form|href="[^"]*(checkout|buy|subscribe)/i);
+});
+
+test("each tier names a limit or downside, and copy avoids hype, urgency and dashes", { skip }, async () => {
+  const { html } = await getPricing();
+  for (const id of ["tier-free", "tier-team", "tier-vendor"]) {
+    assert.match(tier(html, id), /class="tier-limit">Limit:/, `${id} names a limit`);
+  }
+  const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
+  assert.doesNotMatch(main, /\u2013|\u2014|&ndash;|&mdash;/);
+  assert.doesNotMatch(main, /AI-powered|limited time|hurry|act now|% off|discount/i);
+  assert.match(main, /href="mailto:support@nodewright\.com/);
+  assert.match(main, /npx @nodewright\/mcp-lock init/);
+});
+
+test("/status links to planned pricing from the mcp-lock funnel and the footer", () => {
+  const html = renderOverview({ servers: [], nowMs: NOW }).html;
+  const start = html.indexOf('<section class="lock"');
+  const section = html.slice(start, html.indexOf("</section>", start));
+  assert.match(section, /<a href="\/status\/pricing">Planned pricing<\/a>/);
+  const footer = html.slice(html.indexOf("<footer>"));
+  assert.match(footer, /<a href="\/status\/pricing">Planned pricing<\/a>/);
+  assert.equal(SECURITY_SIGNALS_PUBLIC, false);
+});

exec
/bin/bash -lc "node -v; node --test test/status-planned-pricing.test.mjs | head -35; grep -nE \"DETAIL_CSS|statusTop|lock-links\" status/src/pages.mjs | cut -c1-200; grep -nE \"pricing|status/\\*|status/about\" status/wrangler.toml" in /workspace/mcp-pricing-pr
 exited 1 in 73ms:
v24.24.0
✔ test/status-planned-pricing.test.mjs (133.370411ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 142.062632
275:function statusTop(active) {
304:const DETAIL_CSS = `${STATUS_CSS}
329:    { ...head, bodyClass: "detail", inlineInstall: true, extraCss: DETAIL_CSS },
330:    `${statusTop(null)}
368:.lock-links{font-size:13px;white-space:nowrap}
369:.lock-links a+a{margin-left:12px}
392:<p class="lock-links"><a href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">npm package</a><a href="https://github.com/nodewright-llc/mcp-registry/tree/main/mcp-lock" rel="no
439:  const body = `${statusTop("table")}
494:const PRICING_CSS = `${DETAIL_CSS}
556:    `${statusTop(null)}\n${body}`,

exec
/bin/bash -lc 'sed -n "355,382p" status/src/pages.mjs; grep -nE "padding|overflow" status/src/html.mjs | cut -c1-160; head -20 status/wrangler.toml' in /workspace/mcp-pricing-pr
 succeeded in 0ms:
.overview tbody tr:hover{background:#121a26}
.overview td a{color:#eef3fa;font-weight:500;text-decoration:none}
.overview td a:hover{color:var(--mint);text-decoration:underline}
.overview .policy{margin-top:24px;max-width:85ch}
.overview .policy summary{color:var(--soft)}
.lock{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 28px;align-items:center;margin:18px 0 0;padding:12px 16px;border:1px solid var(--line);border-left:2px solid var(--mint);background:#0d131d}
.lock h2{font-size:15px;margin:0 0 2px}
.lock p{margin:0;color:var(--soft)}
.lock-run{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px 14px}
.lock-cmd{display:flex;border:1px solid var(--line);background:#090d14}
.lock-cmd code{border-radius:0;background:none;padding:7px 12px;white-space:nowrap}
.lock-cmd button{border:0;border-left:1px solid var(--line);border-radius:0;background:#121a26;color:#eef3fa;font:600 13px system-ui;padding:7px 14px;min-width:4.6rem}
.lock-cmd button:hover{color:var(--mint)}
.lock-links{font-size:13px;white-space:nowrap}
.lock-links a+a{margin-left:12px}
.lock-meta{grid-column:1/-1;margin:0;font-size:12px;color:var(--soft)}
@media(max-width:760px){
  .lock{grid-template-columns:minmax(0,1fr)}
  .lock-run{justify-content:flex-start}
  .lock-cmd{width:100%}
  .lock-cmd code{flex:1;white-space:nowrap;word-break:normal;overflow-x:auto}
  .lock-cmd button{min-height:44px}
  .overview .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr))}
  .overview .metrics li{padding:0;border:0;justify-content:space-between}
}`;

// mcp-lock funnel on /status, a compact strip between the metrics row and the
// "Needs attention" table. LOCK_COPY_JS serves the Copy button from /status/lock.js,
59:const CSS = `body{font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:60rem;margin:0 auto;padding:1rem;color:#1a1a1a;background:#fff}
61:table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #e3e3e3;vertical-align:top}
62:code{font:.85rem ui-monospace,Menlo,Consolas,monospace;background:#f4f4f4;padding:.1rem .3rem;border-radius:3px;word-break:break-all}
63:pre{background:#f4f4f4;padding:.6rem;overflow-x:auto;font-size:.8rem}
64:footer{margin-top:3rem;border-top:1px solid #ddd;padding-top:1rem;font-size:.8rem;color:#555}
66:.view-tabs a{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--soft);padding:6px 0 8px;margin-bottom:-1px;font-size:13
# Cloudflare Workers config for the Live MCP Server Status & Directory
# (status/README.md). A separate Worker from the /mcp endpoint, whose
# wrangler.toml at the repo root stays unchanged. The account is on Workers
# Paid, which raises the subrequest cap so more servers can be checked.
# Bindings: D1, R2 archive bucket, three cron triggers, optional Analytics
# Engine. No KV or Durable Objects. The Ed25519 feed key is a Worker secret named
# FEED_SIGNING_PRIVATE_KEY (PKCS#8 PEM). It is not in this file. Set it
# through the Cloudflare API. Without it, feeds are served with the signature
# header "unsigned". Run commands from this status/ folder.
# Production deploys run from GitHub Actions on main; see DEPLOY.md.
name = "nodewright-mcp-status"
main = "worker.mjs"
compatibility_date = "2025-12-01"
# lib/core.mjs imports Buffer from node:buffer.
compatibility_flags = ["nodejs_compat"]
# Serve only on the custom-domain routes below, not on workers.dev.
workers_dev = false

# Next to the MCP Worker on the same hostname. Only these paths go to this
# Worker; /mcp and everything else keep going to nodewright-mcp-registry.

exec
/bin/bash -lc "grep -n \"body\\.\" status/src/pages.mjs | head | cut -c1-300" in /workspace/mcp-pricing-pr
 succeeded in 0ms:
285:body.overview,body.detail{color-scheme:dark;max-width:84rem;background:#090d14;color:#eef3fa;--line:#293343;--soft:#a2b0c4;--mint:#72efc5;font-size:14px;font-variant-numeric:tabular-nums}
668:<p>Feed bodies are signed with Ed25519. The private key stays in the Worker secret <code>FEED_SIGNING_PRIVATE_KEY</code> and is not in the source repository. Pin the public key printed below, or the fingerprint in the repository README, before you trust a signature. Do not trust the <code>X-Node

codex
The pricing page and its focused tests pass, but the additional navigation link introduces a narrow-screen layout regression on the existing status page.

Review comment:

- [P3] Allow the pricing link row to wrap on narrow screens — /workspace/mcp-pricing-pr/status/src/pages.mjs:392-392
  Adding a third link makes the row wider than the available space on a 320px-wide mobile screen. The existing `.lock-links` rule sets `white-space:nowrap`, and the mobile styles only allow wrapping between flex items, not between these links. This causes horizontal overflow on `/status`. Allow the links to wrap at the mobile breakpoint.
The pricing page and its focused tests pass, but the additional navigation link introduces a narrow-screen layout regression on the existing status page.

Review comment:

- [P3] Allow the pricing link row to wrap on narrow screens — /workspace/mcp-pricing-pr/status/src/pages.mjs:392-392
  Adding a third link makes the row wider than the available space on a 320px-wide mobile screen. The existing `.lock-links` rule sets `white-space:nowrap`, and the mobile styles only allow wrapping between flex items, not between these links. This causes horizontal overflow on `/status`. Allow the links to wrap at the mobile breakpoint.
codex exit 0
