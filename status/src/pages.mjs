// Page renderers: pure functions from loaded data to { html, indexable }.
// No D1 access here, so escaping, SEO and wording rules are unit-tested.

import { ABOUT_URL, COVERAGE_WINDOW_HOURS, MCP_ENDPOINT, ORIGIN, REPO_URL, STATUS_USER_AGENT } from "./config.mjs";
import { failureReason, uptimePercent } from "./failure.mjs";
import { changeLabels, parseStoredTools } from "./feeds.mjs";
import { attr, communityInstallStrip, esc, layout, pct, relativeTime, safeHref, sparkline, stateBadge } from "./html.mjs";
import { NODEWRIGHT_INSTALL, installLinks } from "./install.mjs";
import { ADD_SERVER_URL, statusViewTabs } from "./map-page.mjs";
import { STATE_LABEL, checkIntervalLabel, headlineRemotes, mainRemotes } from "./state.mjs";
import { changeImpact } from "./tool-watch.mjs";
import { isPinnedXAds, PINNED_X_ADS } from "./pinned.mjs";

export function displayName(server) {
  return server.title && String(server.title).trim() ? String(server.title).trim() : server.name;
}

// The name used before "MCP server status": "Figma MCP Server" -> "Figma",
// so titles don't read "Figma MCP Server MCP server status".
export function headingName(server) {
  const name = displayName(server);
  const short = name.replace(/[\s:-]*\b(remote\s+)?mcp(\s+server)?\s*$/i, "").trim();
  return short || name;
}

const SEO_TITLE_MAX = 65;
const SEO_DESCRIPTION_MAX = 160;

function fitTitle(name, suffixes) {
  for (const suffix of suffixes) {
    const title = `${name}${suffix}`;
    if (title.length <= SEO_TITLE_MAX) return title;
  }
  const suffix = suffixes[suffixes.length - 1];
  const budget = Math.max(1, SEO_TITLE_MAX - suffix.length);
  return `${String(name).slice(0, budget).trimEnd()}${suffix}`;
}

// Click-worthy detail titles for "<name> status" queries. Live state stays in
// the meta description so the title does not change on every check.
export function serverSeoTitle(name) {
  return fitTitle(name, [
    " MCP Server Status: Is It Down? | NodeWright",
    " MCP Status: Is It Down? | NodeWright",
    " MCP Status | NodeWright",
  ]);
}

// "Tracked" is every listed server. The checked count is separate, because new
// servers wait in a queue before their first check.
export function overviewSeoTitle(count, checked) {
  const base = `MCP Server Status: ${count} Tracked, ${checked} Checked in ${COVERAGE_WINDOW_HOURS} Hours`;
  const branded = `${base} | NodeWright`;
  return branded.length <= SEO_TITLE_MAX ? branded : base;
}

export function serverSeoDescription(name, statusSummary, freshness) {
  const build = (label) =>
    `${label} MCP server is ${statusSummary}, checked ${freshness}. Live uptime, latency, and one-click install for Cursor, VS Code, and Claude.`;
  const full = build(name);
  if (full.length <= SEO_DESCRIPTION_MAX) return full;
  const clipped = String(name).slice(0, Math.max(1, name.length - (full.length - SEO_DESCRIPTION_MAX))).trimEnd();
  const shortened = build(clipped);
  return shortened.length <= SEO_DESCRIPTION_MAX ? shortened : shortened.slice(0, SEO_DESCRIPTION_MAX);
}

export function overviewSeoDescription(count, checked) {
  return `Live uptime, latency, and tool-change tracking. ${count} remote MCP servers tracked, ${checked} checked in the last ${COVERAGE_WINDOW_HOURS} hours. Install for Cursor, VS Code, and Claude.`;
}

export function vendorLabel(key) {
  return String(key).charAt(0).toUpperCase() + String(key).slice(1);
}

export function vendorKeysOf(server) {
  return String(server.vendor_keys || "").split(",").filter(Boolean);
}

const isSignIn = (authHint) => authHint === "oauth" || authHint === "auth_required";

function upLabel(state, authHint) {
  if (state === "up" && isSignIn(authHint)) return "Reachable (sign-in required)";
  return STATE_LABEL[state] ?? "Unknown";
}

// Free tool-list flag, from data the checker already stores. tools_checked_at
// moves forward only when a check reads a complete tool list, so it equals
// last_checked_at when the latest check read one. Never means a tool was run.
export function toolListFlag(server) {
  const remotes = server?.remotes ?? [];
  const checked = remotes.filter((r) => r.last_checked_at);
  if (checked.length === 0) return null;
  const readOnLastCheck = checked.some((r) => r.tools_checked_at && r.tools_checked_at >= r.last_checked_at);
  if (readOnLastCheck) return "Tool list read";
  if (remotes.some((r) => r.tools_checked_at)) return "Tool list not read on last check";
  const signIn = checked.every((r) => r.last_auth_hint === "oauth" || r.last_auth_hint === "auth_required");
  if (signIn) return "Sign-in required, tools not read";
  return "Tool list not read on last check";
}

function toolFlagHtml(server) {
  const flag = toolListFlag(server);
  return flag ? '<p class="muted tool-flag">' + esc(flag) + '</p>' : "";
}

function authText(hint) {
  switch (hint) {
    case "open":
      return "No auth (answered initialize)";
    case "oauth":
      return "OAuth (Bearer challenge)";
    case "auth_required":
      return "Auth required (401/403)";
    case "redirect":
      return "Redirect (not followed)";
    case "http_error":
      return "Unexpected HTTP status";
    case "timeout":
      return "Timed out";
    case "unreachable":
      return "Connection failed";
    case "dns_error":
      return "DNS / dead domain";
    case "ssl_expired":
      return "SSL expired";
    case "ssl_error":
      return "TLS / SSL error";
    case "oauth_broken":
      return "Broken OAuth config";
    case "mcp_error":
      return "MCP handshake error";
    case "blocked":
      return "Not probed (URL not allowed)";
    default:
      return "n/a";
  }
}

export function installBox(serverName) {
  const i = NODEWRIGHT_INSTALL;
  const ask = serverName ? `check_server_health ${serverName}` : "check_server_health <server name>";
  return `<section class="box" id="install">
<h2 style="margin-top:0">Check MCP server status from your editor</h2>
<p>Install the free NodeWright MCP Registry server (<code>${esc(MCP_ENDPOINT)}</code>), then ask <code>${esc(ask)}</code>.</p>
<p><a class="btn" href="${safeHref(i.cursor)}">Add to Cursor</a><a class="btn" href="${safeHref(i.vscode)}">Install in VS Code</a></p>
<p class="muted">Claude (claude.ai and Claude Desktop): Settings → Connectors → Add custom connector → <code>${esc(MCP_ENDPOINT)}</code>. Claude Code: <code>${esc(i.claudeCode)}</code></p>
<details><summary>Claude Desktop config via mcp-remote</summary><pre>${esc(i.claudeDesktopConfig)}</pre></details>
</section>`;
}

function connectBox(server, remote, state) {
  if (state !== "up" || !["open", "oauth", "auth_required"].includes(remote.last_auth_hint)) return "";
  const links = installLinks(server.slug, remote.url, { transport: remote.transport });
  if (!links) return "";
  return `<section class="box">
<h2 style="margin-top:0">Connect to ${esc(displayName(server))}</h2>
<p class="muted">These buttons add <em>this server's own</em> endpoint (<code>${esc(links.url)}</code>) to your client. NodeWright does not operate or vouch for it. Your client handles any sign-in.</p>
<p><a class="btn" href="${safeHref(links.cursor)}" rel="nofollow">Add to Cursor</a><a class="btn" href="${safeHref(links.vscode)}" rel="nofollow">Install in VS Code</a></p>
<p class="muted">Claude Code: <code>${esc(links.claudeCode)}</code></p>
<details><summary>Claude Desktop config via mcp-remote</summary><pre>${esc(links.claudeDesktopConfig)}</pre></details>
</section>`;
}

function reportLink(name) {
  const url = `${REPO_URL}/issues/new?template=status-report.yml&title=${encodeURIComponent(`Wrong status: ${name}`)}`;
  return `<a href="${safeHref(url)}" rel="nofollow noopener">Report a wrong status</a>`;
}

function breadcrumbLd(items) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: `${ORIGIN}${it.path}` })),
  };
}

// An uptime percentage never stands alone: the number of checks behind it
// follows in brackets, so 100% from one check does not look like a long record.
function uptimeCell(percent, checks) {
  if (percent == null) return "n/a";
  return `${esc(percent)}%${checks == null ? "" : ` (${esc(checks)})`}`;
}

// --- Server page -----------------------------------------------------------

// data: { server, remotes: [{...row, effective}], stats: Map, daily, related,
//         state, indexable, hostOptedOut, nowMs }
export function renderServerPage(data) {
  const { server, remotes, stats, daily = [], related = [], state, indexable, nowMs } = data;
  const name = displayName(server);
  const heading = headingName(server);
  const path = `/status/${server.slug}`;
  const vendors = vendorKeysOf(server);
  const interval = checkIntervalLabel(remotes, server.tier);
  const headline = headlineRemotes(remotes);
  const authHint = headline.find((r) => r.effective === "up")?.last_auth_hint ?? remotes[0]?.last_auth_hint;
  const label = upLabel(state, authHint);

  if (server.opted_out || data.hostOptedOut) {
    const html = detailLayout(
      {
        title: `${name} MCP server | NodeWright`,
        description: `The owner of the ${name} MCP server asked NodeWright not to monitor it.`,
        canonical: path,
        indexable: false,
      },
      `<nav class="crumbs"><a href="/status">Status</a> › ${esc(name)}</nav>
<h1>${esc(name)}</h1>
<p>The owner asked not to be monitored, so no status is shown.</p>
${installBox(server.name)}`,
    );
    return { html, indexable: false };
  }

  const lastChecked = remotes.map((r) => r.last_checked_at).filter(Boolean).sort().pop() ?? null;
  const firstChecked = mainRemotes(remotes).map((r) => r.first_checked_at).filter(Boolean).sort()[0] ?? null;
  let stateLine = "";
  if (state === "down") {
    const down = remotes.find((r) => r.effective === "down") ?? remotes[0];
    stateLine = `<p>Not reachable from our checker: it could not reach this server ${esc(down?.consecutive_failures ?? 0)} times in a row since ${esc(down?.first_failure_at ?? "n/a")}. The cause may be the network between Cloudflare and the server.</p>`;
  } else if (state === "unknown") {
    stateLine = lastChecked
      ? `<p>Status unknown: our checker has not run recently.</p>`
      : `<p>Status unknown: not checked yet.</p>`;
  } else if (state === "blocked") {
    stateLine = `<p>Not checked: the listed URL is not a public https endpoint that we may probe.</p>`;
  } else if (state === "degraded") {
    stateLine = `<p>Degraded: recent checks failed, were slow (p50 over 3 s), or the endpoint keeps answering with an unexpected HTTP status.</p>`;
  }
  const reasons = headline.map((r) => failureReason(r, r.effective)).filter(Boolean);
  if (reasons.length) {
    stateLine += `<p>Failure reason: ${esc(reasons[0])}.</p>`;
  }

  const rows = remotes
    .map((r) => {
      const s = stats.get(r.id) ?? {};
      const reason = failureReason(r, r.effective);
      return `<tr><td><code>${esc(r.url)}</code></td><td>${esc(r.transport)}</td><td>${stateBadge(r.effective, upLabel(r.effective, r.last_auth_hint))}</td><td>${esc(authText(r.last_auth_hint))}</td><td>${esc(reason ?? "n/a")}</td><td>${esc(r.last_http_status ?? "n/a")}</td><td>${r.last_latency_ms != null ? `${esc(r.last_latency_ms)} ms` : "n/a"}</td><td>${s.p50 != null ? `${esc(s.p50)} ms` : "n/a"}</td><td>${uptimeCell(uptimePercent(s.ok24, s.checks24), s.checks24)}</td><td>${uptimeCell(uptimePercent(s.ok7, s.checks7), s.checks7)}</td><td>${uptimeCell(uptimePercent(s.ok30, s.checks30), s.checks30)}</td><td>${esc(relativeTime(r.last_checked_at, nowMs))}</td></tr>`;
    })
    .join("\n");

  const vendorCrumb = vendors.length ? ` › <a href="/status/vendor/${attr(vendors[0])}">${esc(vendorLabel(vendors[0]))}</a>` : "";
  const httpsRepo = typeof server.repository_url === "string" && /^https:\/\//i.test(server.repository_url);
  const repo = httpsRepo
    ? `<a href="${safeHref(server.repository_url)}" rel="nofollow ugc noopener">${esc(server.repository_url)}</a>`
    : "n/a";
  const relatedHtml = related.length
    ? `<h2>More ${esc(vendorLabel(vendors[0]))} MCP servers</h2><ul>${related.map((r) => `<li><a href="/status/${attr(r.slug)}">${esc(displayName(r))}</a></li>`).join("")}</ul>`
    : "";
  const connect = remotes.map((r) => connectBox(server, r, r.effective)).find(Boolean) ?? "";

  const crumbs = [{ name: "Status", path: "/status" }];
  if (vendors.length) crumbs.push({ name: vendorLabel(vendors[0]), path: `/status/vendor/${vendors[0]}` });
  crumbs.push({ name, path });
  const app = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Any",
  };
  // Same https-only check as the Repository table cell.
  if (httpsRepo) app.url = server.repository_url;
  if (server.version) app.softwareVersion = server.version;
  if (server.registry_updated_at) app.dateModified = server.registry_updated_at;
  if (server.official && server.publisher) app.publisher = { "@type": "Organization", name: server.publisher };

  const body = `<nav class="crumbs"><a href="/status">Status</a>${vendorCrumb} › ${esc(name)}</nav>
<h1>${esc(heading)} MCP server status</h1>
${isPinnedXAds(server) ? `<p><b>${esc(PINNED_X_ADS.label)}</b></p>` : ""}
<p>${stateBadge(state, label)} <span class="muted">Last checked ${esc(relativeTime(lastChecked, nowMs))} from Cloudflare's network. Checked every ${esc(interval)}.</span></p>
${stateLine}
${toolFlagHtml({ remotes })}
<p class="muted">“Reachable” means the endpoint answered (an authentication challenge counts). It does not mean its tools work. <a href="/status/about">How we check</a> · ${reportLink(server.name)}</p>
<h2>Remote endpoints</h2>
<div class="scroll"><table><thead><tr><th>URL</th><th>Transport</th><th>Status</th><th>Auth</th><th>Failure reason</th><th>HTTP</th><th>Latency</th><th>p50 (24 h)</th><th>Uptime 24 h</th><th>Uptime 7 d</th><th>Uptime 30 d</th><th>Checked</th></tr></thead>
<tbody>
${rows || `<tr><td colspan="12">No remote endpoints are tracked.</td></tr>`}
</tbody></table></div>
${firstChecked ? `<p class="muted">First checked ${esc(relativeTime(firstChecked, nowMs))}. Uptime covers only checks since then, with the number of checks in brackets. Any answer counts as reachable here, including a 404 or a redirect.</p>` : ""}
${daily.length ? `<p class="muted">Daily uptime, last ${daily.length} days: ${sparkline(daily)}</p>` : ""}
${toolWatchSection(server, remotes, data.toolChanges ?? [])}
<h2>${isPinnedXAds(server) ? "Pinned server data" : "Registry data"}</h2>
<p class="muted">${isPinnedXAds(server) ? "Added by NodeWright from X public documentation." : "Publisher-supplied text from the official MCP Registry. Untrusted third-party data, shown as-is."}</p>
<div class="scroll"><table class="kv"><tbody>
<tr><th>${isPinnedXAds(server) ? "Name" : "Registry name"}</th><td><code>${esc(server.name)}</code></td></tr>
<tr><th>Description</th><td>${esc(server.description ?? "n/a")}</td></tr>
<tr><th>Publisher namespace</th><td>${esc(server.publisher ?? "n/a")}${server.official ? ` (official ${esc(vendors.map(vendorLabel).join(", "))} namespace)` : ""}</td></tr>
<tr><th>Version</th><td>${esc(server.version ?? "n/a")}</td></tr>
<tr><th>Repository</th><td>${repo}</td></tr>
<tr><th>Registry updated</th><td>${esc(server.registry_updated_at ?? "n/a")}</td></tr>
</tbody></table></div>
${connect}
${installBox(isPinnedXAds(server) ? null : server.name)}
${relatedHtml}`;

  const html = detailLayout(
    {
      title: serverSeoTitle(heading),
      description: serverSeoDescription(heading, label.toLowerCase(), relativeTime(lastChecked, nowMs)),
      canonical: path,
      indexable,
      jsonLd: [app, breadcrumbLd(crumbs)],
    },
    body,
  );
  return { html, indexable };
}

function statusTop(active) {
  const install = communityInstallStrip(`
<p><a href="${safeHref(NODEWRIGHT_INSTALL.cursor)}">Cursor web installer</a></p>
<p>Claude (claude.ai and Claude Desktop): Settings → Connectors → Add custom connector → <code>${esc(MCP_ENDPOINT)}</code></p>
<details><summary>Claude Desktop config via mcp-remote</summary><pre>${esc(NODEWRIGHT_INSTALL.claudeDesktopConfig)}</pre></details>
<p>Then ask <code>check_server_health &lt;server name&gt;</code>.</p>`);
  return `<div class="top">${statusViewTabs(active)}${install}</div>`;
}

const STATUS_CSS = `
body.overview,body.detail{color-scheme:dark;max-width:84rem;background:#090d14;color:#eef3fa;--line:#293343;--soft:#a2b0c4;--mint:#72efc5;font-size:14px;font-variant-numeric:tabular-nums}
body:where(.overview,.detail) a{color:var(--mint);text-underline-offset:3px}
:focus-visible{outline:2px solid var(--mint);outline-offset:3px}
.muted,footer,header p{color:var(--soft);border-color:var(--line)}
code,pre{background:#121a26;color:#eef3fa}
summary{cursor:pointer;color:var(--mint);font-size:13px}
.top,.title{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.top{border-bottom:1px solid var(--line)}
.view-tabs{border:0}
.top nav:has(details[open]){width:100%;padding:10px 0}
.s{white-space:nowrap;font-weight:500;color:#dce6f6;--ring:#64748b}
.s-up{--ring:#10b981}
.s-degraded{--ring:#f59e0b}
.s-down{--ring:#ef4444}
.s::before{content:"";display:inline-block;width:8px;height:8px;background:var(--ring);border-radius:50%;margin-right:7px;vertical-align:2px}
.scroll{overflow-x:auto}
@media(max-width:760px){.top{padding-bottom:8px}}
`;

const DETAIL_CSS = `${STATUS_CSS}
.detail{overflow-wrap:anywhere}
.top{margin-bottom:1rem}
.box,.tile,.btn{border:1px solid var(--line);border-radius:6px;background:#121a26}
.box{padding:.8rem 1rem;margin:1.2rem 0}
.btn{display:inline-block;margin:.2rem .4rem .2rem 0;padding:9px 14px;text-decoration:none;background:var(--mint);color:#06231d;font:650 14px/1.4 system-ui}
.btn:hover{background:#16342f;color:var(--mint);border-color:var(--mint)}
.tiles{display:flex;flex-wrap:wrap;gap:.6rem}
.tile{padding:.5rem .9rem;min-width:7rem}
.tile b{display:block;font-size:1.4rem}
th,td{border-color:var(--line);padding:11px 12px}
th{white-space:nowrap;color:var(--soft);font-size:13px;font-weight:500}
td{overflow-wrap:normal}
td:first-child{min-width:12rem;overflow-wrap:anywhere}
@media(max-width:760px){
.detail .scroll table:not(.kv){min-width:max-content}
.detail .scroll table:not(.kv) td{white-space:nowrap}
.detail .scroll td:first-child{min-width:0}
.detail .scroll table.kv{width:100%;min-width:0}
.detail .scroll .kv td{white-space:normal;overflow-wrap:anywhere}
}
`;

function detailLayout(head, body) {
  return layout(
    { ...head, bodyClass: "detail", inlineInstall: true, extraCss: DETAIL_CSS },
    `${statusTop(null)}
${body}`,
  );
}

// --- Overview ----------------------------------------------------------------

// Overview styles served from /status/overview.css, so the page itself stays
// inside its live size budget. The link comes before OVERVIEW_CSS, so inline
// rules win ties. Theme, table layout and the rules tests check stay inline.
export const OVERVIEW_SHEET_CSS = `.overview header{padding:14px 0}
.overview h1{font-size:clamp(21px,2vw,28px);letter-spacing:-.04em;margin:0}
.overview h2{font-size:17px;margin:28px 0 8px}
.overview header p{margin:8px 0 0}
.overview .title .btn,.overview #nav-install .btn{background:var(--mint);color:#06231d;display:inline-block;text-decoration:none;font:650 14px/1.4 system-ui;border:1px solid var(--line);border-radius:6px;padding:9px 14px;margin:0 0 4px}
.overview #nav-install .btn{margin-right:8px}
.overview .title .btn:hover,.overview #nav-install .btn:hover{background:#16342f;color:var(--mint);border-color:var(--mint)}
.overview .metrics{display:flex;flex-wrap:wrap;gap:12px 0;margin:0;padding:14px 0;list-style:none;border-block:1px solid var(--line)}
.overview .metrics li{display:flex;align-items:center;gap:10px;padding:0 18px;border-right:1px solid var(--line)}
.overview .metrics li:first-child{padding-left:0}
.overview .metrics li:last-child{border:0}
.overview .metrics b{font-size:16px}
.key{display:grid;grid-template-columns:max-content 1fr;gap:8px 20px}
.key dd{margin:0;color:var(--soft)}
.overview th,.overview td{border-color:var(--line);padding:11px 12px;vertical-align:middle}
.overview th{color:var(--soft);font-size:13px;font-weight:500}
.overview tr>:first-child{padding-left:0;width:32%;min-width:12rem;overflow-wrap:anywhere}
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
.drift{margin:12px 0 0;border:1px solid var(--line);background:#0d131d}
.drift>div{padding:14px 18px}
.drift-main{border-right:1px solid var(--line)}
.drift-cta{background:#0a1019}
.drift .kicker{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--mint);font-weight:600}
.overview .drift h2{font-size:19px;margin:0 0 6px}
.drift p{margin:0 0 10px;color:var(--soft)}
.drift-counts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-block:1px solid var(--line);margin:0 0 10px}
.drift-counts div{padding:8px 12px;border-right:1px solid var(--line)}
.drift-counts div:first-child{padding-left:0}
.drift-counts div:last-child{border-right:0}
.drift-counts span,.drift .fine{font-size:12px}
.drift-triggers{margin:0;padding:0;list-style:none;font-size:13px;columns:2;color:#dce6f6}
.drift .price{font-size:28px;color:#eef3fa}
.drift-buy,.drift-mail{display:block;text-align:center;border-radius:4px;font:650 14px/1.3 system-ui;padding:9px 14px;text-decoration:none}
.drift-buy{background:var(--mint);color:#06231d}
.drift-mail{border:1px solid var(--line);color:#eef3fa;margin-top:8px}
@media(max-width:720px){
.drift>div{padding:0;border:0;background:none}
.overview .drift h2{font-size:15px;margin:0}
.drift-counts{display:block;border:0;margin:4px 0 0}
.drift-counts div{display:inline-block;padding:0;border:0}
.drift-counts div+div::before{content:" · "}
.drift-counts span{display:inline;font-size:13px}
.drift-counts b{color:var(--mint)}
.drift-cta{display:flex;flex-wrap:wrap;gap:8px}
.drift-buy,.drift-mail{display:inline-block;margin:0}
.drift .fine{flex-basis:100%;margin:0;order:-1}
}
@media(max-width:760px){
.key{grid-template-columns:1fr}
.key dd{margin-bottom:8px}
.lock-run{justify-content:flex-start}
.lock-cmd{width:100%}
.lock-cmd code{flex:1;white-space:nowrap;word-break:normal;overflow-x:auto}
.lock-cmd button{min-height:44px}
.overview .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr))}
.overview .metrics li{padding:0;border:0;justify-content:space-between}
}
`;

const OVERVIEW_CSS = `${STATUS_CSS}
.overview th{white-space:nowrap}
.uptime tr>:is(:nth-child(4),:nth-child(5)){text-align:right}
.overview td:last-child{white-space:nowrap}
.compact{display:flex;align-items:start;gap:16px;--w:32%}
.compact table{width:var(--s,var(--w));max-width:var(--w);min-width:0}
.compact tr>:last-child{padding-right:0}
@media(min-width:1200px){
.compact:has(>:nth-child(3)){justify-content:space-between;--s:auto}
}
@media(max-width:1199px){
.compact{flex-wrap:wrap;--w:48%}
}
.compact tr>:first-child{width:auto;min-width:0;max-width:28rem}
@media(max-width:760px){
.compact{display:grid;grid-template-columns:1fr;gap:0}
.vendors{grid-template-columns:minmax(0,max-content) repeat(3,max-content)}
.vendors :is(th,td){padding-inline:6px}
.compact :is(table,thead,tbody,tr){display:grid;grid-template-columns:subgrid;grid-column:1/-1;width:auto;max-width:none}
.compact:not(.vendors) thead,.compact>table+table thead{position:absolute;clip-path:inset(50%);height:1px;overflow:hidden}
.compact:not(.vendors) tbody td:first-child{border-bottom:0;padding-bottom:2px}
.compact:not(.vendors) tbody td:last-child{padding-left:0;padding-top:2px}
}
.drift{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);border-left:2px solid var(--mint)}
.drift-counts b{display:block;font-size:24px;overflow-wrap:anywhere}
@media(max-width:720px){
.drift{grid-template-columns:minmax(0,1fr);padding:10px 14px;gap:8px}
.drift .kicker,.drift-triggers,.drift .price,.drift-lead{display:none}
.drift-counts b{display:inline;font-size:13px}
}
@media(max-width:760px){
  .lock{grid-template-columns:minmax(0,1fr)}
  .lock-links{white-space:normal}
}`;

// mcp-lock funnel on /status, a compact strip between the metrics row and the
// "Needs attention" table. LOCK_COPY_JS serves the Copy button from /status/lock.js,
// which the /status CSP allows with script-src 'self' (no 'unsafe-inline').
export const MCP_LOCK_COMMAND = "npx @nodewright/mcp-lock init";
export const LOCK_COPY_JS = `(()=>{const b=document.querySelector("[data-copy-lock]");if(!b)return;let t;b.onclick=async()=>{try{await navigator.clipboard.writeText(b.getAttribute("data-copy-lock"));b.textContent="Copied"}catch{b.textContent="Copy failed";const c=b.closest?.("#mcp-lock")?.querySelector(".lock-cmd code");if(c)window.getSelection()?.selectAllChildren(c)}clearTimeout(t);t=setTimeout(()=>b.textContent="Copy",1600)}})()`;

function mcpLockFunnel() {
  return `<section class="lock" id="mcp-lock" aria-labelledby="mcp-lock-title">
<div><h2 id="mcp-lock-title">Pin your remote MCP servers in CI</h2>
<p>mcp-lock writes <code>mcp-lock.json</code> from your MCP config. <code>mcp-lock check</code> fails CI when a remote server quietly changes its tools, auth, or owner. It covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes.</p></div>
<div class="lock-run"><div class="lock-cmd"><code>${esc(MCP_LOCK_COMMAND)}</code><button type="button" data-copy-lock="${attr(MCP_LOCK_COMMAND)}">Copy</button></div>
<p class="lock-links"><a href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">npm package</a><a href="https://github.com/nodewright-llc/mcp-registry/tree/main/mcp-lock" rel="noopener">GitHub Action</a><a href="/status/pricing">Pricing</a></p></div>
<p class="lock-meta">MIT · Zero runtime deps · SLSA v1 provenance</p>
</section>
<script src="/status/lock.js"></script>`;
}

// Team Drift Alerts Phase 0 section on /status, right under the mcp-lock
// funnel. Desktop is a two-column split (counters, trigger list, CTA column).
// Under 720px the same markup collapses to a compact strip. Counters come
// from data the overview already loaded: no new query, no security fields.
export const DRIFT_ALERTS_STRIPE_URL = "https://buy.stripe.com/3cIfZgby55HU1qz90df7i02";
export const DRIFT_ALERTS_MAILTO = "mailto:support@nodewright.com?subject=Team%20Drift%20Alerts%20early%20access";

function driftAlertsSection(visible, nowMs, tracked, breakingUnavailable) {
  const checked = checkCoverage(visible, nowMs).checked;
  const breaking = visible.filter((s) => s.breakingChange).length;
  const fmt = (n) => Number(n).toLocaleString("en-US");
  return `<section class="drift" id="drift-alerts">
<div class="drift-main"><p class="kicker">Team drift alerts</p>
<h2>Know when an approved MCP server changes, between CI runs</h2>
<p class="drift-lead">Get email or Slack alerts for your team when an approved server changes, between CI runs. Limit: we only read tools that need no sign-in.</p>
<div class="drift-counts">
<div><b data-count="checked-24h">${fmt(checked)}</b> <span>servers checked in 24 hours</span></div>
<div><b data-count="tracked">${fmt(tracked)}</b> <span>MCP servers tracked</span></div>
<div><b data-count="breaking-7d">${breakingUnavailable ? "unavailable" : fmt(breaking)}</b> <span>servers with a breaking tool change in 7 days</span></div>
</div>
<p class="drift-lead">Alert triggers:</p>
<ul class="drift-triggers">
<li>Tool added or removed</li>
<li>Tool changed</li>
<li>Server down</li>
<li>Server back up</li>
</ul></div>
<div class="drift-cta"><p class="price">$49 / month</p>
<p class="fine">Early-access subscription. Billing starts today at $49 a month. Alerts are sending now. We only read tools that need no sign-in. Cancel anytime. Limits: up to 10 servers, one email or Slack destination, and at most 20 alerts a day. <a href="/terms#paid">Terms</a></p>
<a class="drift-buy" href="${DRIFT_ALERTS_STRIPE_URL}">Start early access, $49/mo</a>
<a class="drift-mail" href="${attr(DRIFT_ALERTS_MAILTO)}">Email us instead</a></div>
</section>`;
}

// servers: grouped servers, each with .state, .authHint, .indexable, .lastChange

// Coverage readout for /status, from each visible server's newest
// last_checked_at (live D1 data loaded for this page). A server counts as
// checked when that timestamp is within the window. Never checked (null) or
// unparseable timestamps do not count. Opted-out servers are left out, like
// the other overview counts.
export function checkCoverage(servers, nowMs, windowHours = COVERAGE_WINDOW_HOURS) {
  const cutoff = nowMs - windowHours * 60 * 60 * 1000;
  let checked = 0;
  let total = 0;
  for (const s of servers) {
    if (s.opted_out) continue;
    total++;
    const at = s.lastChecked ? Date.parse(s.lastChecked) : NaN;
    if (Number.isFinite(at) && at >= cutoff) checked++;
  }
  return { checked, total, windowHours };
}

export function coverageSentence({ checked, total, windowHours }) {
  const hours = windowHours === 1 ? "hour" : "hours";
  return `${checked} of ${total} checked in the last ${windowHours} ${hours}.`;
}

export function renderOverview({ servers, nowMs, lastRun, counts: givenCounts = null, total = null, breakingUnavailable = false }) {
  const counts = givenCounts ?? { up: 0, upAuth: 0, degraded: 0, down: 0, unknown: 0 };
  if (!givenCounts) {
    for (const s of servers) {
      if (s.opted_out) continue;
      if (s.state === "up") {
        if (isSignIn(s.authHint)) counts.upAuth++;
        else counts.up++;
      } else if (s.state in counts) counts[s.state]++;
      else counts.unknown++;
    }
  }
  const visible = servers.filter((s) => !s.opted_out);
  const n = total ?? visible.length;
  const attention = visible.filter((s) => s.state === "down" || s.state === "degraded").slice(0, 25);
  const recent = visible
    .filter((s) => s.lastChange)
    .sort((a, b) => (a.lastChange < b.lastChange ? 1 : -1))
    .slice(0, 25);
  const vendors = new Map();
  for (const s of visible) {
    for (const key of vendorKeysOf(s)) {
      const v = vendors.get(key) ?? { total: 0, up: 0, upAuth: 0 };
      v.total++;
      if (s.state === "up") v[isSignIn(s.authHint) ? "upAuth" : "up"]++;
      vendors.set(key, v);
    }
  }
  // HTML closes each cell at the next td or the end of the row, and each
  // row at the next tr or the end of the section. Omit optional end tags
  // to keep the overview tables within the page budget.
  const row = (s) =>
    `<tr><td><a href="/status/${attr(s.slug)}">${esc(displayName(s))}</a>${pinnedOverviewLabel(s)}${overviewBadge(s)}<td>${esc(s.failureReason ?? "n/a")}<td>${uptimeCell(s.uptime7d, s.checks7d)}<td>${uptimeCell(s.uptime30d, s.checks30d)}<td>${s.breakingChange ? "Breaking" : s.lastChange ? "State change" : "n/a"}<td>${esc(relativeTime(s.lastChange, nowMs))}`;
  const vendorRows = [...vendors.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => `<tr><td><a href="/status/vendor/${attr(key)}">${esc(vendorLabel(key))}</a><td>${v.total}<td>${v.up}<td>${v.upAuth}`);
  const indexable = visible.filter((s) => s.indexable).slice(0, 100);

  const coverage = checkCoverage(visible, nowMs);
  const body = `${statusTop("table")}
<header>
<div class="title"><h1>Live MCP server status</h1>
<a class="btn" href="${safeHref(ADD_SERVER_URL)}" rel="noopener">+ Add a server</a></div>
<p>${n} remote MCP servers from ${visible.some(isPinnedXAds) ? "the official MCP Registry and pinned entries" : "the official MCP Registry"}, checked from Cloudflare's network as often as every 10 minutes. ${lastRun ? `Our checker last ran ${esc(relativeTime(lastRun.finished_at, nowMs))}.` : ""} ${esc(coverageSentence(coverage))} <a href="/status/about">How we check</a>. Tool-list changes: <a href="/status/feeds/changes.json">JSON</a> · <a href="/status/feeds/changes.atom">Atom</a>.</p>
<p class="muted count-note">Since December 28, when this board listed 2,059 servers, automatic discovery has added servers from the official MCP Registry, and we added X Ads MCP separately.</p>
</header>
<ul class="metrics">
<li>${stateBadge("up", "Reachable")} <b>${counts.up}</b></li>
<li>${stateBadge("up", "Reachable, sign-in required")} <b>${counts.upAuth}</b></li>
<li>${stateBadge("degraded", "Degraded")} <b>${counts.degraded}</b></li>
<li>${stateBadge("down", "Not reachable")} <b>${counts.down}</b></li>
<li>${stateBadge("unknown", "Unknown")} <b>${counts.unknown}</b></li>
</ul>
<p role="heading" aria-level="2"><strong>What the statuses mean</strong></p>
<dl class="key">
<dt>${stateBadge("up", "Reachable")}<dd>The server answered our check.
<dt>${stateBadge("up", "Reachable, sign-in required")}<dd>The server answered, but you'll need to sign in or have permission to use it.
<dt>${stateBadge("degraded", "Degraded")}<dd>Checks are failing or slow, but the server isn't confirmed down. Answers may also be unexpected, or the server may still be recovering.
<dt>${stateBadge("down", "Not reachable")}<dd>At least 3 checks in a row failed over 15 minutes or more. Recovery usually takes 2 good checks in a row.
<dt>${stateBadge("unknown", "Unknown")}<dd>We don't have a clear recent status for this server. We haven't checked it recently, its answer didn't tell us enough, or our checker blocked the check. Servers marked "Not checked" are counted here.
</dl>
<p class="muted state-note">We check that a server answers and try to read its list of tools. We never run its tools. If a server asks us to wait, we keep showing its last status, even if that status is old.</p>
${mcpLockFunnel()}
${driftAlertsSection(visible, nowMs, n, breakingUnavailable)}
<h2>Needs attention</h2>
${attention.length ? `<div class="scroll"><table class="uptime"><thead><tr><th>Server</th><th>Status</th><th>Failure reason</th><th>Uptime 7 d (checks)</th><th>Uptime 30 d (checks)</th><th>Change</th><th>Since</th></thead><tbody>${attention.map(row).join("")}</tbody></table></div>` : "<p>No tracked server is degraded or unreachable right now.</p>"}
<h2>Official vendors</h2>
${vendorRows.length ? `<div class="vendors compact">${groupTables(vendorRows, 3, "<th>Vendor</th><th>Servers</th><th>Open</th><th>Sign-in</th>")}</div>` : "<p>No vendor servers tracked yet.</p>"}
<h2>Recently changed</h2>
${recent.length ? `<div class="scroll"><table class="uptime"><thead><tr><th>Server</th><th>Status</th><th>Failure reason</th><th>Uptime 7 d (checks)</th><th>Uptime 30 d (checks)</th><th>Change</th><th>Changed</th></thead><tbody>${recent.map(row).join("")}</tbody></table></div>` : "<p>No state changes yet.</p>"}
${breakingSection(visible)}
<details class="policy"><summary>Provenance and neutrality</summary>
<p class="muted">This directory focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so they are not used here. There is no paid placement. Publisher namespaces come from the official MCP Registry. Tool-change feeds are signed with Ed25519. Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.</p></details>`;

  let html = layout(
    {
      bodyClass: "overview",
      inlineInstall: true,
      stylesheet: "/status/overview.css",
      extraCss: OVERVIEW_CSS,
      title: overviewSeoTitle(n, coverage.checked),
      description: overviewSeoDescription(n, coverage.checked),
      canonical: "/status",
      indexable: true,
      jsonLd: [
        { "@context": "https://schema.org", "@type": "WebPage", name: "Live MCP server status", url: `${ORIGIN}/status` },
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          itemListElement: indexable.map((s, i) => ({ "@type": "ListItem", position: i + 1, url: `${ORIGIN}/status/${s.slug}`, name: displayName(s) })),
        },
      ],
    },
    body,
  );
  // Drop source newlines (outside <pre>) to keep the page inside its size budget.
  const parts = html.split(/(<pre>[\s\S]*?<\/pre>)/);
  html = parts.map((part, i) => (i % 2 ? part : part.replace(/\n */g, ""))).join("");
  return { html, indexable: true, counts };
}


// --- Planned pricing ----------------------------------------------------------

// mcp-lock pricing at /status/pricing. Static page, no database read.
// Team drift alerts early access is sold through the live Stripe payment link.
// Vendor / API is still planned: no checkout for it.
const PRICING_CSS = `${DETAIL_CSS}
.tiers{display:grid;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));gap:14px;margin:18px 0}
.tier{border:1px solid var(--line);border-radius:6px;background:#121a26;padding:16px 18px}
.tier h2{font-size:17px;margin:0 0 4px}
.tier .price{font-size:26px;font-weight:650;margin:6px 0}
.tier .planned{display:inline-block;border:1px solid var(--line);padding:2px 8px;font-size:12px;color:var(--soft)}
.tier ul{padding-left:18px;margin:10px 0}
.tier .tier-limit{color:var(--soft);border-left:2px solid var(--line);padding-left:10px}
.tier .early{display:inline-block;border:1px solid var(--mint);padding:2px 8px;font-size:12px;color:var(--mint)}
.tier .drift-buy,.tier .drift-mail{display:inline-block;border-radius:4px;font:650 14px/1.3 system-ui;padding:9px 14px;text-decoration:none;margin:2px 8px 2px 0}
.tier .drift-buy{background:var(--mint);color:#06231d;border:1px solid var(--mint)}
.tier .drift-buy:hover{background:#16342f;color:var(--mint)}
.tier .drift-mail{border:1px solid var(--line);color:#eef3fa;font-weight:600}
.tier .drift-mail:hover{border-color:var(--mint);color:var(--mint)}
.tier .fine{font-size:12px;color:var(--soft);margin:8px 0 0}
`;

export function renderPricing() {
  const body = `<main>
<nav class="crumbs"><a href="/status">Status</a> › Pricing</nav>
<h1>mcp-lock pricing</h1>
<p>mcp-lock and the public status board are free. Team drift alerts early access is $49/month and open now. Vendor / API is still planned, and billing for it is not live yet. Prices for planned tiers could change before they open.</p>
<div class="tiers">
<article class="tier" id="tier-free">
<h2>Free</h2>
<p class="price">$0</p>
<ul>
<li>The open-source <code>@nodewright/mcp-lock</code> CLI, which writes <code>mcp-lock.json</code> and fails CI when a pinned remote server changes.</li>
<li>The public <a href="/status">/status</a> board of remote MCP server checks.</li>
</ul>
<p class="tier-limit">Limit: mcp-lock covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes. You run it yourself in your own CI.</p>
<p><a class="btn" href="https://www.npmjs.com/package/@nodewright/mcp-lock" rel="noopener">Use the free CLI</a></p>
<p class="muted"><code>${esc(MCP_LOCK_COMMAND)}</code></p>
</article>
<article class="tier" id="tier-team">
<h2>Team drift alerts</h2>
<p class="price">$49/mo</p>
<p class="early">Early access</p>
<ul>
<li>Email or Slack alerts when a remote server your team approved changes, between CI runs.</li>
<li>Tool-change alerts show which tool changed and which fields changed.</li>
</ul>
<p class="tier-limit">Get alerts when a server you watch changes its tools, goes down, or comes back up. Limits: this is an early-access plan for up to 10 servers. We only read tools that need no sign-in. Choose one email address or one Slack webhook. Alerts are on for added, removed and changed tools, plus server down and back up. After we spot a change, we send the alert with the next batch, usually about every 15 minutes. Some servers get checked only once a day. Your team gets at most 20 alert messages per day (UTC). An alert is not a security audit.</p>
<p class="fine">Early-access subscription. Billing starts today at $49 a month. Alerts are sending now. Cancel anytime. <a href="/terms#paid">Terms</a></p>
<p><a class="drift-buy" href="${DRIFT_ALERTS_STRIPE_URL}">Start early access, $49/mo</a><a class="drift-mail" href="${attr(DRIFT_ALERTS_MAILTO)}">Email us instead</a></p>
</article>
<article class="tier" id="tier-vendor">
<h2>Vendor / API</h2>
<p class="price">$399/mo</p>
<p class="planned">Planned, billing not live yet</p>
<ul>
<li>A high-volume provenance feed.</li>
<li>Webhook and API access for security and gateway vendors.</li>
</ul>
<p class="tier-limit">Limit: not available yet, so there is no API key or webhook to set up today. Provenance data shows objective facts. It is not a safety verdict, a security audit, or a malware scan.</p>
<p><a href="mailto:support@nodewright.com?subject=mcp-lock%20Vendor%20API%20interest">Email us if you want Vendor / API when it opens</a></p>
</article>
</div>
<p class="muted">Questions: <a href="mailto:support@nodewright.com">support@nodewright.com</a>. The free CLI and status board stay free.</p>
</main>`;
  return layout(
    {
      bodyClass: "detail",
      inlineInstall: true,
      extraCss: PRICING_CSS,
      title: "mcp-lock pricing | NodeWright",
      description: "mcp-lock pricing: Free $0, Team drift alerts early access $49/mo, and Vendor / API $399/mo, which is still planned.",
      canonical: "/status/pricing",
      indexable: true,
    },
    `${statusTop(null)}\n${body}`,
  );
}

// --- Vendor page --------------------------------------------------------------

export function renderVendorPage({ key, servers, nowMs }) {
  const label = vendorLabel(key);
  const visible = servers.filter((s) => !s.opted_out);
  const indexable = visible.some((s) => s.indexable);
  const rows = visible
    .map(
      (s) =>
        `<tr><td><a href="/status/${attr(s.slug)}">${esc(displayName(s))}</a><br><code>${esc(s.name)}</code></td><td>${stateBadge(s.state, upLabel(s.state, s.authHint))}</td><td>${esc(relativeTime(s.lastChecked, nowMs))}</td></tr>`,
    )
    .join("");
  const path = `/status/vendor/${key}`;
  const body = `<nav class="crumbs"><a href="/status">Status</a> › ${esc(label)}</nav>
<h1>${esc(label)} MCP server status</h1>
<p>Servers published under ${esc(label)}'s own registry namespace (the same exact-namespace rule as the NodeWright MCP Registry's official label).</p>
${rows ? `<div class="scroll"><table><thead><tr><th>Server</th><th>Status</th><th>Checked</th></tr></thead><tbody>${rows}</tbody></table></div>` : "<p>No servers from this vendor are tracked yet.</p>"}
${installBox(null)}`;
  const html = detailLayout(
    {
      title: `${label} MCP server status | NodeWright`,
      description: `Live status of ${visible.length} remote MCP servers published by ${label}, checked from Cloudflare's network. One-click install for Cursor, VS Code and Claude.`,
      canonical: path,
      indexable,
      jsonLd: [
        breadcrumbLd([
          { name: "Status", path: "/status" },
          { name: label, path },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          itemListElement: visible.map((s, i) => ({ "@type": "ListItem", position: i + 1, url: `${ORIGIN}/status/${s.slug}`, name: displayName(s) })),
        },
      ],
    },
    body,
  );
  return { html, indexable };
}

// Put the overview badge on the cell itself to save space for pinned labels.
function overviewBadge(server) {
  const cls = server.state;
  const known = ["up", "degraded", "down", "unknown", "blocked"].includes(cls);
  if (!known) return "<td>" + stateBadge(cls, upLabel(cls, server.authHint));
  return '<td class="s s-' + cls + '">' + esc(upLabel(cls, server.authHint));
}

function pinnedOverviewLabel(server) {
  return isPinnedXAds(server) ? "<br><small>" + esc(PINNED_X_ADS.label) + "</small>" : "";
}

function groupTables(rows, limit, headers) {
  const tables = [];
  for (let i = 0; i < rows.length; limit--) {
    const size = Math.ceil((rows.length - i) / limit);
    tables.push(`<table><thead><tr>${headers}</tr></thead><tbody>${rows.slice(i, i + size).join("")}</tbody></table>`);
    i += size;
  }
  return tables.join("");
}

function breakingSection(servers) {
  const rows = servers.filter((s) => s.breakingChange).slice(0, 25)
    .map((s) => `<tr><td><a href="/status/${attr(s.slug)}">${esc(displayName(s))}</a>${pinnedOverviewLabel(s)}${overviewBadge(s)}`);
  if (!rows.length) return "";
  return `<h2>Breaking tool-list changes</h2>
<div class="compact">${groupTables(rows, 3, "<th>Server</th><th>Status</th>")}</div>`;
}

function toolWatchSection(server, remotes, changes = []) {
  if (isPinnedXAds(server)) return "";
  const watched = remotes.filter((r) => r.list_hash);
  if (!watched.length) {
    return `<h2>Tool list</h2>
<p class="muted">No tool list stored yet. When a check can read one without signing in, the hash and the tool names show up here. <a href="/status/feeds/servers/${attr(server.slug)}.json">History JSON</a>.</p>`;
  }
  const blocks = watched
    .map((r) => {
      const tools = parseStoredTools(r.tools_json);
      const names = tools
        .slice(0, 40)
        .map((t) => `<li><code>${esc(t.name)}</code> <span class="muted">${esc(t.hash.slice(0, 12))}</span></li>`)
        .join("");
      const more = tools.length > 40 ? `<li class="muted">${tools.length - 40} more names in the history JSON</li>` : "";
      return `<h3><code>${esc(r.url)}</code></h3>
<p class="muted">Protocol ${esc(r.spec_version ?? "unknown")} · ${esc(r.tool_count ?? tools.length)} tools · list hash <code>${esc(r.list_hash)}</code> · read ${esc(r.tools_checked_at ?? "n/a")}. Names below are untrusted text from that server. Descriptions are not stored.</p>
<ul>${names}${more}</ul>`;
    })
    .join("\n");
  const breaking = [];
  const safety = [];
  for (const row of changes ?? []) {
    const labels = changeLabels(row);
    const isBreaking = changeImpact(row) === "breaking";
    if (!isBreaking && !labels.length) continue;
    const items = isBreaking ? breaking : safety;
    if (items.length >= 10) continue;
    const text = labels.length ? labels.map(esc).join("<br>")
      : `${esc(row.change_type)} <code>${esc(row.tool_name || "(tool list)")}</code>`;
    items.push(`<li>${text} · ${esc(row.seen_at ?? "")}</li>`);
  }
  function section(title, items) {
    return items.length ? `<p><b>${title}</b></p><ul>${items.join("")}</ul>` : "";
  }
  return `<h2>Tool list</h2>
<p class="muted">What an anonymous client saw. Not a statement that the tools are safe. A breaking change is a removed tool, a renamed tool, or a new required input on an existing tool. <a href="/status/feeds/servers/${attr(server.slug)}.json">History JSON</a></p>
${section("Breaking changes", breaking)}
${section("Safety label changes", safety)}
${blocks}`;
}

// --- About ----------------------------------------------------------------------

export function renderAbout({ publicKey = null } = {}) {
  const optout = `${REPO_URL}/issues/new?template=status-optout.yml`;
  const keyBlock = publicKey
    ? `<p>Current public key (raw Ed25519, standard base64):</p><pre>${esc(publicKey)}</pre>`
    : `<p>The public key is not on this page until the signing secret is set on the status Worker. Until then the signature header is <code>unsigned</code>. After it is set, pin the key printed here. The response header is not a source of trust.</p>`;
  const body = `<nav class="crumbs"><a href="/status">Status</a> › About</nav>
<h1>How NodeWright checks MCP servers</h1>
<p class="muted">Change note, 17 December 2026. The previous text said response bodies were never read. That was true then. The tool-list read below is new, and this page describes it before those checks store anything.</p>
<h2>What we check</h2>
<p>We track remote MCP servers from the <a href="https://registry.modelcontextprotocol.io" rel="noopener">official MCP Registry</a>: vendors' own namespaces first, then other active servers with a public remote. We only contact the public <code>remotes[]</code> URLs that publishers list in the registry, plus X Ads MCP, which NodeWright pinned from X public documentation for uptime checks only.</p>
<p>Each check is unauthenticated. We never send credentials, never follow redirects, and never call <code>tools/call</code>. The timeout is 4 seconds per request. Response bodies are capped at 256 KiB; anything larger is discarded and is not treated as a tool-list change.</p>
<p>For streamable HTTP, the checker speaks MCP <code>2026-07-28</code> first: a stateless <code>server/discover</code>, then <code>tools/list</code>, with the protocol version and client capabilities in <code>_meta</code> and the <code>MCP-Protocol-Version</code> and <code>Mcp-Method</code> headers. If that is not a modern MCP response, it falls back to <code>initialize</code> with protocol <code>2025-06-18</code> and then <code>tools/list</code>. Old SSE endpoints are checked with a GET for reachability only; their bodies are not kept.</p>
<p>When a remote answers 401 or 403, the checker also reads OAuth discovery metadata: <code>/.well-known/oauth-protected-resource</code> and <code>/.well-known/oauth-authorization-server</code> (at most two GETs). It checks that each document is JSON and that advertised endpoints are public HTTPS URLs. No test account is used. A missing document is not treated as a broken config. Invalid JSON or a non-HTTPS endpoint is shown as <b>Broken OAuth config</b>.</p>
<p>Failed checks map to a plain reason: SSL expired, HTTP 5xx, Broken OAuth config, MCP handshake error, Timeout, or DNS / dead domain. A healthy server has no failure reason.</p>
<h2>What a tool-list read stores</h2>
<p>When <code>tools/list</code> returns a complete list, we store:</p>
<ul>
<li>five SHA-256 hashes per tool: name and title together, the description, the input schema, the output schema, and the annotations (each missing value is hashed as null)</li>
<li>a SHA-256 of those five hashes, and a SHA-256 of the full list in the order the server returned</li>
<li>the tool count, the time, and the protocol version the server returned</li>
<li>required input names and only four boolean annotation values when supplied: <code>readOnlyHint</code>, <code>destructiveHint</code>, <code>idempotentHint</code> and <code>openWorldHint</code></li>
<li>the tool names, so a feed can say which name was added, removed or changed, and which of those five fields changed</li>
</ul>
<p>We discard description text, full schemas and all other annotation values after hashing. Safety labels describe what the server claims. We do not run tools to verify those claims. The first complete list is a baseline and does not emit change events. After that, added, removed and changed tools are recorded, and a changed tool names the fields whose hashes differ. A protocol error or a partial list does not count as tools disappearing.</p>
<p>Feeds: <a href="/status/feeds/changes.json">JSON</a> (paged with a <code>next</code> link), <a href="/status/feeds/changes.atom">Atom</a>, <a href="/status/feeds/changes.rss">RSS</a>, and a per-server history JSON linked from each status page. They carry hashes, tool names, the change type, the changed field names and timestamps. They also describe safety label changes and newly required inputs.</p>
<h2>Signatures</h2>
<p>Feed bodies are signed with Ed25519. The private key stays in the Worker secret <code>FEED_SIGNING_PRIVATE_KEY</code> and is not in the source repository. Pin the public key printed below, or the fingerprint in the repository README, before you trust a signature. Do not trust the <code>X-NodeWright-Public-Key</code> header on its own: a response can carry any key. <code>X-NodeWright-Key-Id</code> is the first 16 hex characters of the SHA-256 of the raw public key, and the same id is the <code>keyId</code> field inside a signed JSON feed. Check that it matches the pinned fingerprint, then verify the exact GET body. Also check <code>generatedAt</code> and reject a feed that is older than you accept. Steps: <a href="https://github.com/nodewright-llc/mcp-registry/blob/main/docs/feed-signing.md">docs/feed-signing.md</a>.</p>
${keyBlock}
<h2>What the states mean</h2>
<ul>
<li><b>Reachable</b>: the endpoint answered, including an authentication challenge (401/403). It does not mean the server's tools work.</li>
<li><b>Degraded</b>: one or two recent failures, a p50 latency over 3 seconds, or three answers in a row with an unexpected status (for example 404 or 405, or a redirect). An answer like 404 or 405 is never counted as not reachable, and it counts as an answer in the uptime numbers.</li>
<li><b>Not reachable</b>: our checker could not reach it at least 3 times in a row over at least 15 minutes, including a confirmation re-check. The cause may be the network between Cloudflare and the server.</li>
<li><b>Unknown</b>: not checked yet, or our checker has not run recently.</li>
</ul>
<p>When a server lists an old SSE endpoint next to its main one, the main endpoint decides the headline. If the main endpoint is not reachable but the SSE one answers, the server is degraded.</p>
<p>If 30% or more of one run's checks fail, we treat it as our own network problem and record no failures for that run. HTTP 429 means we back off (at least 1 hour, longer if <code>Retry-After</code> says so) and it never counts against uptime.</p>
<h2>How often</h2>
<p>Tier 1 servers (vendors' own verified namespaces, at most 150 remotes) about every 10 minutes, tier 2 active servers (at most 1,500 remotes) every 60 minutes, and tier 3 long-tail servers every 24 hours. An endpoint that keeps answering a plain 403 is checked every 24 hours whatever its tier. Limits: at most 2 remotes per host per run, 100 checks per run, 12 at a time. A tool-list read adds a few requests to that same host and does not shorten the interval. An OAuth discovery read adds at most two GETs after a 401 or 403. Checks run from Cloudflare's network, usually from one location per run. The account is on the Workers Paid plan.</p>
<h2>User-Agent</h2>
<p><code>${esc(STATUS_USER_AGENT)}</code></p>
<h2>Opt out</h2>
<p>If you run one of these servers and want the checker to stop, <a href="${safeHref(optout)}" rel="noopener">open an opt-out issue</a> with the host name. Requests are honored within 48 hours: checks to that host and its subdomains stop, and the page then says the owner asked not to be monitored.</p>
<h2>Neutrality</h2>
<p>No paid placement or paid ranking, ever. Listing, order and these observations are not for sale. This site focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so they are not used here. The facts it publishes are registry-verified publisher namespaces and tool-change feeds signed with Ed25519.</p>
<p>Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.</p>
<h2>Privacy</h2>
<p>Status pages use no cookies. Cloudflare Web Analytics counts page views in aggregate without cookies, and we do not store personal data or raw IP addresses. <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/status/corrections">Correction log</a>.</p>
${installBox(null)}`;
  const html = detailLayout(
    {
      title: "How NodeWright checks MCP server status | NodeWright",
      description: "Methodology for NodeWright's live MCP server status: what we check, what reachable and not reachable mean, how often, our User-Agent, and how to opt out.",
      canonical: "/status/about",
      indexable: true,
      jsonLd: [breadcrumbLd([{ name: "Status", path: "/status" }, { name: "About", path: "/status/about" }])],
    },
    body,
  );
  return { html, indexable: true, aboutUrl: ABOUT_URL };
}

export function renderCorrections(rows = []) {
  const items = rows.length
    ? `<ul>${rows
        .map(
          (row) =>
            `<li><time datetime="${attr(row.published_at)}">${esc(row.published_at)}</time> ${esc(row.summary)}</li>`,
        )
        .join("")}</ul>`
    : `<p>No corrections have been published.</p>`;
  const body = `<nav class="crumbs"><a href="/status">Status</a> › Corrections</nav>
<h1>Correction log</h1>
<p>Status observations and tool-change records can be wrong. This log is the public list of corrections. A correction is appended. A row already published here is not edited or removed to hide it.</p>
<p>To ask for a correction, email <a href="mailto:support@nodewright.com">support@nodewright.com</a> or <a href="${safeHref(`${REPO_URL}/issues/new?template=status-report.yml`)}" rel="noopener">open a status report</a>. We aim to append a correction within 48 hours of confirming the mistake.</p>
${items}
<p class="muted">Observations are point-in-time and are not security certifications. <a href="/terms">Terms</a></p>
${installBox(null)}`;
  const html = detailLayout(
    {
      title: "Correction log | NodeWright MCP status",
      description: "Public corrections to NodeWright MCP status observations and tool-change records.",
      canonical: "/status/corrections",
      indexable: true,
      jsonLd: [breadcrumbLd([{ name: "Status", path: "/status" }, { name: "Corrections", path: "/status/corrections" }])],
    },
    body,
  );
  return { html, indexable: true };
}

export function renderNotFound() {
  return detailLayout(
    { title: "Not found | NodeWright MCP status", description: "This MCP server is not tracked.", canonical: "/status", indexable: false },
    `<h1>Not found</h1><p>This server is not tracked. <a href="/status">See all tracked MCP servers</a>.</p>${installBox(null)}`,
  );
}

export function renderError() {
  return detailLayout(
    { title: "Status temporarily unavailable | NodeWright", description: "The status page is temporarily unavailable.", canonical: "/status", indexable: false },
    `<h1>Temporarily unavailable</h1><p>Please try again in a few minutes.</p>`,
  );
}
