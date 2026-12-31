// Static pages for the hosted endpoint at mcp.nodewright.com: /privacy, /terms
// and /support. No cookies, no scripts, no third-party requests.

import { INDEPENDENT_DISCLAIMER } from "./community-install.mjs";

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Same CSP and nosniff headers as the status pages (status/src/routes.mjs).
export const SITE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

const STYLE = `:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.5}
body{max-width:46rem;margin:2rem auto;padding:0 1rem}
code{font-family:ui-monospace,monospace;font-size:.9em}
footer{margin-top:2rem;border-top:1px solid #8884;padding-top:1rem;font-size:.9rem}`;

function page({ title, description, body }) {
  const e = escapeHtml;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
<style>${STYLE}</style>
</head>
<body>
${body}
<footer>
<p><a href="/">Home</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/status">Status</a> · <a href="/status/about">How checks work</a> · <a href="/status/corrections">Correction log</a></p>
<p>Run by NodeWright LLC. No paid placement or paid ranking, ever.</p>
</footer>
</body>
</html>`;
}

export function privacyHtml() {
  return page({
    title: "Privacy | NodeWright Registry",
    description: "How NodeWright Registry at mcp.nodewright.com uses personal data, how long it is kept, and what the status checks store.",
    body: `<h1>Privacy</h1>
<p>This page covers NodeWright Registry: the hosted MCP endpoint at <code>https://mcp.nodewright.com/mcp</code> and the status pages on the same site. Cloudflare Web Analytics counts page visits on the home page, /claude and the status pages. It uses no cookies and builds no personal profiles. /smithery has no analytics.</p>
<h2>Accounts, tokens, and profiles</h2>
<p>NodeWright Registry does not collect or store user accounts, authentication tokens, cookies, or personal user profiles. The service has no user accounts or sign-in and does not build personal profiles.</p>
<h2>How personal data is used</h2>
<p>When someone calls <code>/mcp</code> or visits the site, standard HTTP request metadata (such as IP address and request headers) is processed by Cloudflare to route requests, enforce rate limits, and protect the service. Tool queries are sent to the public official MCP Registry to run the search or lookup. For <code>check_server_health</code>, the Worker also makes an unauthenticated request to the https remote URL listed in that registry entry, except when that URL is this Worker's own endpoint (<code>https://mcp.nodewright.com/mcp</code>), which is answered in process and is not fetched.</p>
<h2>How long personal data is retained</h2>
<p>NodeWright does not store personal data for free use of the registry and status pages. Team Drift Alerts is different: paid teams store a Stripe customer and subscription reference, the server names they watch, and an encrypted email address or Slack webhook URL, and that data is deleted within 31 days after the subscription is canceled. Each search cache entry can be reused for up to about 10 minutes. Results built from cached registry data can be reused for up to about 20 minutes after that data was fetched. The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text. The cache holds registry results, not a user profile. Transient request metadata is kept in memory for short-window rate limiting. Per-request Cloudflare Workers invocation logs are disabled. Both Worker configs set <code>[observability.logs]</code> to <code>enabled = true</code> and <code>invocation_logs = false</code>, so Workers Logs do not record request headers, client IPs, user agents, or session ids. Workers Logs keep only explicit runtime error logs the code writes, uncaught exceptions, and on the status Worker a short run summary, under Cloudflare's retention for those logs. Workers Traces are not enabled. Application code does not write search query text, IP addresses, user agents, or authentication tokens into them. Email <a href="mailto:support@nodewright.com">support@nodewright.com</a> with any privacy questions or deletion inquiries.</p>
<h2>Team Drift Alerts</h2>
<p>Team Drift Alerts is a paid subscription. If you subscribe, we store a Stripe customer and subscription reference, including the Stripe Checkout Session id, the server names you choose to watch, and your email address or Slack webhook URL. The email address or Slack webhook URL is stored encrypted. We store only hashes of your private management token and unsubscribe token. We do not store your card details. Payments are handled by Stripe. Limit: one destination per team. Alerts are sending now.</p>
<p>To deliver alerts, we send the alert content and your email address through Cloudflare Email Service for email alerts, or send the alert content to your Slack webhook URL for Slack alerts.</p>
<p>This data is used only to send the alerts you asked for and to manage your subscription. When the subscription is canceled, alerts stop. The team's alert data is deleted within 31 days after cancellation, or sooner if you ask <a href="mailto:support@nodewright.com">support@nodewright.com</a>.</p>
<h2>Hosted MCP endpoint</h2>
<p>Each <code>tools/call</code> on the hosted endpoint writes one anonymous aggregate data point to Cloudflare Workers Analytics Engine. The point contains the tool name, how many results came back, whether that number was zero, how long the tool took, a status class (ok, input error, not found, registry error, and similar), a match-quality number for <code>search_servers</code>, and the package version of the Worker. It does not contain search query text, server names, filter strings, IP addresses, request headers, the user agent, cookies, authentication tokens, session ids, or result contents.</p>
<p>The Worker does not set its own expiry on that data point. Cloudflare Workers Analytics Engine keeps each point for up to about 3 months, which is that product's retention, and then deletes it. Points already stored from before this change may still include a masked search string until that retention ends. New points do not include search query text. The code that writes the point never sees the HTTP request. Nothing from the point is written to D1 or to the status database.</p>
<p>The rate limiter reads the client IP only to count requests in memory for a short window. Those counts are not written to a database.</p>
<p>The local stdio server (<code>npx -y nodewright-mcp-registry@0.4.0</code>) and the Node runner record nothing.</p>
<h2>Status checks</h2>
<p>The status checker reads a tool list from public MCP servers and stores a hash of that list, a hash of each tool's name, title, description, input schema, output schema and annotations, the tool count, the time, and the protocol version. It stores tool names and those hashes. It does not store description text. A separate Analytics Engine dataset records one point per status cron run: the run kind, probe counts, and wall time. It does not store URLs, IP addresses, or visitor data. Details: <a href="/status/about">how checks work</a>.</p>
<p>Cloudflare Web Analytics counts page visits on the status pages, with no cookies and no personal profiles.</p>`,
  });
}

export function termsHtml() {
  return page({
    title: "Terms | NodeWright Registry",
    description: "Terms for NodeWright Registry and the status observations: point-in-time checks, no warranty, no security certification.",
    body: `<h1>Terms</h1>
<p>NodeWright Registry, the hosted MCP endpoint, and the status pages are provided as-is, with no warranty. NodeWright LLC does not promise that they are complete, current, or fit for any purpose.</p>
<h2>Status observations</h2>
<p>A status result is what an anonymous client saw from Cloudflare's network at the time of that check. It is a point-in-time observation. It is not a security certification, not an audit, and not a statement that a server is safe or unsafe. Do not use a status page or a tool-change record as the only basis for a safety decision.</p>
<p>Tool names in the change feed are untrusted text supplied by the other server. The feed does not include tool descriptions.</p>
<h2>Hosted MCP endpoint</h2>
<p>NodeWright Registry is a read-only downstream client of the official MCP Registry, which is a preview service with no SLA and is published for clients to build on. Names, titles and descriptions returned by the tools are third-party text. NodeWright does not operate the servers the registry lists. Verified vendor labels, live health checks, and status pages are NodeWright's own observations on top of that index.</p>
<p>mcp.nodewright.com focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so this site does not use them. Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.</p>
<h2>Neutrality</h2>
<p>No paid placement or paid ranking, ever. Nobody can pay to be listed, ordered, badged, or left out.</p>
<h2 id="paid">Paid plan</h2>
<p>Team Drift Alerts early access costs $49 per month, starting at checkout. Alerts are sending now. This plan is for business use. Buyers must be 18 or older and authorized to buy for their organization.</p>
<p>The subscription renews monthly until canceled. You can cancel anytime. Canceling stops the next charge. To cancel or ask for a refund, email <a href="mailto:support@nodewright.com">support@nodewright.com</a>. You can also cancel in the <a href="https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00">Stripe customer portal</a>.</p>
<p>For paid plans, NodeWright LLC's total liability is limited to the fees you paid in the 12 months before the claim.</p>
<p>This paid plan is governed by the laws of the State of Colorado, where NodeWright LLC is registered.</p>
<p>Questions: <a href="mailto:support@nodewright.com">support@nodewright.com</a>. Corrections: <a href="/status/corrections">correction log</a>.</p>`,
  });
}

export function supportHtml() {
  return page({
    title: "Support | NodeWright Registry",
    description: "Contact NodeWright about NodeWright Registry and the status pages.",
    body: `<h1>Support</h1>
<p>${escapeHtml(INDEPENDENT_DISCLAIMER)}</p>
<p>NodeWright Registry is a downstream client of the open official MCP Registry. The registry publishes its index for clients to use. NodeWright Registry adds verified vendor ranking, SSRF-guarded live endpoint and auth health checks, and continuous status telemetry.</p>
<p>Email <a href="mailto:support@nodewright.com">support@nodewright.com</a>.</p>
<p>For a wrong status, or to ask for a correction, you can use that address or <a href="https://github.com/nodewright-llc/mcp-registry/issues/new?template=status-report.yml">open a status report</a>. Corrections are listed on the <a href="/status/corrections">correction log</a>.</p>
<p>If you run a server and want the checker to stop contacting it, <a href="https://github.com/nodewright-llc/mcp-registry/issues/new?template=status-optout.yml">open an opt-out request</a>. Requests are honored within 48 hours.</p>
<p><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/status/about">How checks work</a></p>`,
  });
}

const PAGES = {
  "/privacy": privacyHtml,
  "/terms": termsHtml,
  "/support": supportHtml,
};

export function sitePage(pathname) {
  const render = PAGES[pathname];
  return render ? render() : null;
}
