// Page renderers: pure functions from loaded data to { html, indexable }.
// No D1 access here, so escaping, SEO and wording rules are unit-tested.

import { ABOUT_URL, MCP_ENDPOINT, ORIGIN, REPO_URL, STATUS_USER_AGENT, TIER_LABEL } from "./config.mjs";
import { attr, esc, layout, pct, relativeTime, safeHref, sparkline, stateBadge } from "./html.mjs";
import { NODEWRIGHT_INSTALL, installLinks } from "./install.mjs";
import { STATE_LABEL } from "./state.mjs";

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

export function vendorLabel(key) {
  return String(key).charAt(0).toUpperCase() + String(key).slice(1);
}

export function vendorKeysOf(server) {
  return String(server.vendor_keys || "").split(",").filter(Boolean);
}

function upLabel(state, authHint) {
  if (state === "up" && (authHint === "oauth" || authHint === "auth_required")) return "Up (sign-in required)";
  return STATE_LABEL[state] ?? "Unknown";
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
      return "Not reachable";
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

// --- Server page -----------------------------------------------------------

// data: { server, remotes: [{...row, effective}], stats: Map, daily, related,
//         state, indexable, hostOptedOut, nowMs }
export function renderServerPage(data) {
  const { server, remotes, stats, daily = [], related = [], state, indexable, nowMs } = data;
  const name = displayName(server);
  const heading = headingName(server);
  const path = `/status/${server.slug}`;
  const vendors = vendorKeysOf(server);
  const firstHost = remotes[0]?.host ?? "";
  const interval = TIER_LABEL[server.tier] ?? TIER_LABEL[3];
  const authHint = remotes.find((r) => r.effective === "up")?.last_auth_hint ?? remotes[0]?.last_auth_hint;
  const label = upLabel(state, authHint);

  if (server.opted_out || data.hostOptedOut) {
    const html = layout(
      {
        title: `${name} MCP server | NodeWright`,
        description: `The owner of the ${name} MCP server asked NodeWright not to monitor it.`,
        canonical: path,
        indexable: false,
      },
      `<nav class="crumbs"><a href="/status">Status</a> › ${esc(name)}</nav>
<h1>${esc(name)}</h1>
<p>The owner asked us not to monitor this server, so no status is shown.</p>
${installBox(server.name)}`,
    );
    return { html, indexable: false };
  }

  const lastChecked = remotes.map((r) => r.last_checked_at).filter(Boolean).sort().pop() ?? null;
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

  const rows = remotes
    .map((r) => {
      const s = stats.get(r.id) ?? {};
      return `<tr><td><code>${esc(r.url)}</code></td><td>${esc(r.transport)}</td><td>${stateBadge(r.effective, upLabel(r.effective, r.last_auth_hint))}</td><td>${esc(authText(r.last_auth_hint))}</td><td>${esc(r.last_http_status ?? "n/a")}</td><td>${s.p50 != null ? `${esc(s.p50)} ms` : "n/a"}</td><td>${esc(pct(s.ok24, s.checks24))}</td><td>${esc(pct(s.ok7, s.checks7))}</td><td>${esc(relativeTime(r.last_checked_at, nowMs))}</td></tr>`;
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
<p>${stateBadge(state, label)} <span class="muted">Last checked ${esc(relativeTime(lastChecked, nowMs))} from Cloudflare's network. Checked every ${esc(interval)}.</span></p>
${stateLine}
<p class="muted">“Up” means the endpoint answered (an authentication challenge counts). It does not mean its tools work. <a href="/status/about">How we check</a> · ${reportLink(server.name)}</p>
<h2>Remote endpoints</h2>
<table><thead><tr><th>URL</th><th>Transport</th><th>Status</th><th>Auth</th><th>HTTP</th><th>p50 (24 h)</th><th>Uptime 24 h</th><th>Uptime 7 d</th><th>Checked</th></tr></thead>
<tbody>
${rows || `<tr><td colspan="9">No remote endpoints are tracked.</td></tr>`}
</tbody></table>
${daily.length ? `<p class="muted">Daily uptime, last ${daily.length} days: ${sparkline(daily)}</p>` : ""}
<h2>Registry data</h2>
<p class="muted">Publisher-supplied text from the official MCP Registry. Untrusted third-party data, shown as-is.</p>
<table><tbody>
<tr><th>Registry name</th><td><code>${esc(server.name)}</code></td></tr>
<tr><th>Description</th><td>${esc(server.description ?? "n/a")}</td></tr>
<tr><th>Publisher namespace</th><td>${esc(server.publisher ?? "n/a")}${server.official ? ` (official ${esc(vendors.map(vendorLabel).join(", "))} namespace)` : ""}</td></tr>
<tr><th>Version</th><td>${esc(server.version ?? "n/a")}</td></tr>
<tr><th>Repository</th><td>${repo}</td></tr>
<tr><th>Registry updated</th><td>${esc(server.registry_updated_at ?? "n/a")}</td></tr>
</tbody></table>
${connect}
${installBox(server.name)}
${relatedHtml}`;

  const html = layout(
    {
      title: `${heading} MCP server status: ${label.toLowerCase()} | NodeWright`,
      description: `Live status, uptime and latency for the ${heading} remote MCP server (${firstHost}). Checked every ${interval}. One-click install for Cursor, VS Code and Claude.`,
      canonical: path,
      indexable,
      jsonLd: [app, breadcrumbLd(crumbs)],
    },
    body,
  );
  return { html, indexable };
}

// --- Overview ----------------------------------------------------------------

// servers: grouped servers, each with .state, .authHint, .indexable, .lastChange
export function renderOverview({ servers, nowMs, lastRun }) {
  const counts = { up: 0, upAuth: 0, degraded: 0, down: 0, unknown: 0 };
  for (const s of servers) {
    if (s.opted_out) continue;
    if (s.state === "up") {
      if (s.authHint === "oauth" || s.authHint === "auth_required") counts.upAuth++;
      else counts.up++;
    } else if (s.state in counts) counts[s.state]++;
    else counts.unknown++;
  }
  const visible = servers.filter((s) => !s.opted_out);
  const n = visible.length;
  const attention = visible.filter((s) => s.state === "down" || s.state === "degraded").slice(0, 25);
  const recent = visible
    .filter((s) => s.lastChange)
    .sort((a, b) => (a.lastChange < b.lastChange ? 1 : -1))
    .slice(0, 25);
  const vendors = new Map();
  for (const s of visible) {
    for (const key of vendorKeysOf(s)) {
      const v = vendors.get(key) ?? { total: 0, up: 0 };
      v.total++;
      if (s.state === "up") v.up++;
      vendors.set(key, v);
    }
  }
  const row = (s) =>
    `<tr><td><a href="/status/${attr(s.slug)}">${esc(displayName(s))}</a></td><td>${stateBadge(s.state, upLabel(s.state, s.authHint))}</td><td>${esc(relativeTime(s.lastChange, nowMs))}</td></tr>`;
  const vendorRows = [...vendors.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => `<tr><td><a href="/status/vendor/${attr(key)}">${esc(vendorLabel(key))}</a></td><td>${v.total}</td><td>${v.up}</td></tr>`)
    .join("");
  const indexable = visible.filter((s) => s.indexable).slice(0, 100);

  const body = `<h1>Live MCP server status</h1>
<p>${n} remote MCP servers from the official MCP Registry, checked from Cloudflare's network as often as every 30 minutes. ${lastRun ? `Our checker last ran ${esc(relativeTime(lastRun.finished_at, nowMs))}.` : ""} <a href="/status/about">How we check</a>.</p>
<div class="tiles">
<div class="tile"><b>${counts.up}</b>Up</div>
<div class="tile"><b>${counts.upAuth}</b>Up, sign-in required</div>
<div class="tile"><b>${counts.degraded}</b>Degraded</div>
<div class="tile"><b>${counts.down}</b>Not reachable</div>
<div class="tile"><b>${counts.unknown}</b>Unknown</div>
</div>
${installBox(null)}
<h2>Needs attention</h2>
${attention.length ? `<table><thead><tr><th>Server</th><th>Status</th><th>Since</th></tr></thead><tbody>${attention.map(row).join("")}</tbody></table>` : "<p>No tracked server is degraded or unreachable right now.</p>"}
<h2>Official vendors</h2>
${vendorRows ? `<table><thead><tr><th>Vendor</th><th>Servers</th><th>Up</th></tr></thead><tbody>${vendorRows}</tbody></table>` : "<p>No vendor servers tracked yet.</p>"}
<h2>Recently changed</h2>
${recent.length ? `<table><thead><tr><th>Server</th><th>Status</th><th>Changed</th></tr></thead><tbody>${recent.map(row).join("")}</tbody></table>` : "<p>No state changes yet.</p>"}`;

  const html = layout(
    {
      title: `Live MCP server status: ${n} remote MCP servers checked as often as every 30 min`,
      description: `Live status, uptime and latency for ${n} remote MCP servers from the official MCP Registry, checked from Cloudflare's network. One-click install for Cursor, VS Code and Claude.`,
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
  return { html, indexable: true, counts };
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
${rows ? `<table><thead><tr><th>Server</th><th>Status</th><th>Checked</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No servers from this vendor are tracked yet.</p>"}
${installBox(null)}`;
  const html = layout(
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

// --- About ----------------------------------------------------------------------

export function renderAbout() {
  const optout = `${REPO_URL}/issues/new?template=status-optout.yml`;
  const body = `<nav class="crumbs"><a href="/status">Status</a> › About</nav>
<h1>How NodeWright checks MCP servers</h1>
<h2>What we check</h2>
<p>We track a curated set of remote MCP servers from the <a href="https://registry.modelcontextprotocol.io" rel="noopener">official MCP Registry</a>: vendors' own namespaces first, then active servers with a repository and a description. We only contact the public <code>remotes[]</code> URLs that publishers list in the registry.</p>
<p>Each check is one unauthenticated request: an MCP <code>initialize</code> POST (or a GET for SSE). We never send credentials, never follow redirects, never read or store response bodies, and never call tools. The timeout is 4 seconds.</p>
<h2>What the states mean</h2>
<ul>
<li><b>Up</b>: the endpoint answered, including an authentication challenge (401/403). It does not mean the server's tools work.</li>
<li><b>Degraded</b>: one or two recent failures, a p50 latency over 3 seconds, or three answers in a row with an unexpected status (for example 404 or 405, or a redirect). An answer like 404 or 405 is never counted as down.</li>
<li><b>Not reachable</b>: our checker could not reach it at least 3 times in a row over at least 15 minutes, including a confirmation re-check. The cause may be the network between Cloudflare and the server.</li>
<li><b>Unknown</b>: not checked yet, or our checker has not run recently.</li>
</ul>
<p>If 30% or more of one run's checks fail, we treat it as our own network problem and record no failures for that run. HTTP 429 means we back off (at least 1 hour, longer if <code>Retry-After</code> says so) and it never counts against uptime.</p>
<h2>How often</h2>
<p>Vendors' own servers about every 30 minutes, other tracked servers every 2 to 12 hours, at most 2 requests per host per run. Checks run from Cloudflare's network, usually from one location per run.</p>
<h2>User-Agent</h2>
<p><code>${esc(STATUS_USER_AGENT)}</code></p>
<h2>Opt out</h2>
<p>If you run one of these servers and want us to stop, <a href="${safeHref(optout)}" rel="noopener">open an opt-out issue</a> with the host name. We honor requests within 48 hours: we stop all checks to that host and its subdomains and the page then says the owner asked us not to monitor it.</p>
<h2>Privacy</h2>
<p>Status pages use no cookies and no tracking scripts.</p>
${installBox(null)}`;
  const html = layout(
    {
      title: "How NodeWright checks MCP server status | NodeWright",
      description: "Methodology for NodeWright's live MCP server status: what we check, what up and down mean, how often, our User-Agent, and how to opt out.",
      canonical: "/status/about",
      indexable: true,
      jsonLd: [breadcrumbLd([{ name: "Status", path: "/status" }, { name: "About", path: "/status/about" }])],
    },
    body,
  );
  return { html, indexable: true, aboutUrl: ABOUT_URL };
}

export function renderNotFound() {
  return layout(
    { title: "Not found | NodeWright MCP status", description: "This MCP server is not tracked.", canonical: "/status", indexable: false },
    `<h1>Not found</h1><p>This server is not tracked. <a href="/status">See all tracked MCP servers</a>.</p>${installBox(null)}`,
  );
}

export function renderError() {
  return layout(
    { title: "Status temporarily unavailable | NodeWright", description: "The status page is temporarily unavailable.", canonical: "/status", indexable: false },
    `<h1>Temporarily unavailable</h1><p>Please try again in a few minutes.</p>`,
  );
}
