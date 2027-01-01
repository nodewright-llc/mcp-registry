import { NODEWRIGHT_INSTALL } from "./install.mjs";
import { changeLabels } from "./feeds.mjs";
import { changeImpact } from "./tool-watch.mjs";
import { MCP_ENDPOINT, ORIGIN, REPO_URL } from "./config.mjs";
import { attr, communityInstallStrip, relativeTime, esc, layout, safeHref } from "./html.mjs";
import { STATE_LABEL } from "./state.mjs";

export function displayName(server) {
  return server.title && String(server.title).trim() ? String(server.title).trim() : server.name;
}

export const ADD_SERVER_URL = `${REPO_URL}/issues/new?title=${encodeURIComponent("[Add MCP Server] ")}&body=${encodeURIComponent(
  ["Server name:", "Registry or endpoint URL:", "Category:", "", "Please add this remote MCP server to NodeWright status monitoring."].join("\n"),
)}`;

export function statusViewTabs(active) {
  const table = active === "table" ? ` aria-current="page"` : "";
  const map = active === "map" ? ` aria-current="page"` : "";
  return `<nav class="view-tabs" aria-label="Status views"><a href="/status"${table}>Status Table</a><a href="/status/map"${map}>Ecosystem Map</a></nav>`;
}

export function monogram(server) {
  const raw = displayName(server).replace(/[^a-zA-Z0-9]+/g, " ").trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  const token = (parts[0] || String(server.name || "?")).replace(/[^a-zA-Z0-9]/g, "");
  return (token.slice(0, 2) || "?").toUpperCase();
}

export function mapSeoTitle(total) {
  return `Live MCP Ecosystem Map: ${total} Monitored MCP Servers | NodeWright`;
}

export function mapSeoDescription(total) {
  return `Map of ${total} monitored MCP servers, grouped by ecosystem category with live reachable, degraded, not reachable and unknown status.`;
}

function statusTop(active) {
  const install = communityInstallStrip(`
<p><a href="${safeHref(NODEWRIGHT_INSTALL.cursor)}">Cursor web installer</a></p>
<p>Claude (claude.ai and Claude Desktop): Settings → Connectors → Add custom connector → <code>${esc(MCP_ENDPOINT)}</code></p>
<details><summary>Claude Desktop config via mcp-remote</summary><pre>${esc(NODEWRIGHT_INSTALL.claudeDesktopConfig)}</pre></details>
<p>Then ask <code>check_server_health &lt;server name&gt;</code>.</p>`);
  return `<div class="top">${statusViewTabs(active)}${install}</div>`;
}

const MAP_CSS = `
.map .btn{display:inline-block;text-decoration:none}
.map .muted{font-size:.9rem}
body.map{color-scheme:dark;max-width:84rem;background:#090d14;color:#eef3fa;--line:#293343;--soft:#a2b0c4;--mint:#72efc5;font-size:14px;font-variant-numeric:tabular-nums}
body:where(.map) a{color:var(--mint);text-underline-offset:3px}
:focus-visible{outline:2px solid var(--mint);outline-offset:3px}
.muted,footer,header p{color:var(--soft);border-color:var(--line)}
code,pre{background:#121a26;color:#eef3fa}
summary{cursor:pointer;color:var(--mint);font-size:13px}
.top,.title{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.top{border-bottom:1px solid var(--line)}
.view-tabs{border:0}
.top nav:has(details[open]){width:100%;padding:10px 0}
@media(max-width:760px){.top{padding-bottom:8px}}
.map #nav-install .btn{background:var(--mint);color:#06231d;font:650 14px/1.4 system-ui;padding:9px 14px;margin:0 8px 4px 0;border-radius:4px}
[hidden]{display:none!important}
.map h1{margin:24px 0 0;font-size:clamp(22px,3vw,30px);letter-spacing:-.03em}
.map h2{margin:0;font-size:18px}
.map h1+p{margin:5px 0 16px}
.stats,.categories{display:grid;grid-template-columns:repeat(5,1fr)}
.stats{border-block:1px solid var(--line);padding:14px 0}
.stats>*{padding-left:16px;border-left:1px solid var(--line)}
.stats>:first-child{padding:0;border:0}
.stats b{display:block;font-size:24px;color:var(--tone,#eef3fa)}
.stats small{font-size:14px;color:var(--soft)}
.stats a,.categories a{color:inherit;text-decoration:none}
.stats a:hover,.map button:hover{background:#152330;color:var(--mint)}
[data-state=up]{--tone:#36d399}
[data-state=degraded]{--tone:#ffbf49}
[data-state=down]{--tone:#ff7575}
[data-state=unknown]{--tone:#a2b0c4}
.band,.sort,.pager{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.band{margin:24px 0 10px}
.map button{font:inherit;font-size:13px;cursor:pointer;color:var(--soft);background:none;border:0;border-bottom:2px solid transparent;padding:9px 0;margin:0;border-radius:0}
.map button[aria-pressed=true]{border-color:var(--mint);color:white}
.categories{grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;background:var(--line);border:1px solid var(--line)}
.categories a{background:#0e1520;padding:15px 18px}
.categories a:hover,.categories a:focus{background:#203448}
.categories a::before{content:"→";float:right;color:var(--soft)}
.categories small{display:block;font-size:13px;color:var(--soft)}
.bar{display:block;height:9px;background:#425066;margin:8px 0}
.change,.server{display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:8px;padding:12px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.change{grid-template-columns:2fr 3fr auto}
.change strong{color:#ffbf49}
.server span{color:var(--tone,var(--soft))}
#heading{scroll-margin-top:60px;box-sizing:border-box;width:100%;margin:14px 0;padding:12px 16px;background:#0e1520;border:1px solid #8391a6;border-radius:0;outline:none}
#heading:focus-visible{border-color:var(--mint)}
.server.no-uptime{grid-template-columns:2fr 1fr 2fr}
#back{display:flex;align-items:center;min-height:44px;box-sizing:border-box;position:sticky;top:0;background:#090d14;padding:12px 0}
.pager{justify-content:center;margin:16px 0}
.metric-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media(max-width:760px){
.stats{grid-template-columns:repeat(6,1fr);row-gap:10px;font-size:13px}
.stats>*{grid-column:span 2;padding-left:10px}
.stats>:nth-child(-n+2){grid-column:span 3}
.stats>:nth-child(3){border:0;padding:0}
.stats b{font-size:20px}
.categories{grid-template-columns:1fr}
.categories a{padding:10px}
.categories small{font-size:12px}
.bar{margin:5px 0;height:7px}
.sort{width:100%;gap:4px}
.map button{font-size:12px}
.server,.change{grid-template-columns:1fr auto;font-size:12px}
.server a,.change a{grid-column:1/-1;font-size:14px}
.server{display:flex;flex-wrap:wrap;gap:4px 12px}
.server a{flex-basis:100%}
.server.head{display:none}
.server .metric-label{position:static;clip-path:none;width:auto;height:auto}
}
`;

export const MAP_JS = `(() => {
const byId = id => document.getElementById(id);
const grid = byId("grid"), list = byId("list"), summary = byId("summary");
const sorts = document.querySelectorAll("[data-sort]");
for (const button of sorts) button.onclick = () => {
  for (const tab of sorts) tab.setAttribute("aria-pressed", String(tab === button));
  const key = button.dataset.sort;
  grid.append(...Array.from(grid.children).sort((a,b) =>
    (key === "name" ? 0 : b.dataset[key] - a.dataset[key]) || a.dataset.name.localeCompare(b.dataset.name)));
};
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
const labels = ${JSON.stringify(STATE_LABEL)};
const triggers = Array.from(summary.querySelectorAll("a[data-name]"));
let trigger, version = 0;
function navigate(link, fromSummary) {
  link.onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const mapDepth = fromSummary ? 1 : (history.state?.mapDepth ?? 0) + 1;
    history.pushState({ mapDepth }, "", link.hash);
    show();
  };
}
for (const link of triggers) navigate(link, true);
let returning = false, renderedHash;
byId("back").onclick = event => {
  event.preventDefault();
  const depth = history.state?.mapDepth;
  if (depth) {
    returning = true;
    history.go(-depth);
  } else {
    history.replaceState(null, "", "#summary");
    show();
  }
};
addEventListener("popstate", () => {
  // Pagination can lead back to a direct link instead of a summary entry.
  if (returning) {
    returning = false;
    if (triggers.some(a => a.hash === location.hash.split("&")[0])) {
      history.replaceState(null, "", "#summary");
    }
  }
  return show();
});
// A traversal can also fire hashchange after popstate has rendered the page.
addEventListener("hashchange", () => {
  if (location.hash !== renderedHash) return show();
});
async function show() {
  renderedHash = location.hash;
  const current = ++version;
  const [filter, paging, extra] = location.hash.split("&");
  const link = triggers.find(a => a.hash === filter);
  const validPage = paging === undefined ||
    (/^page=[1-9][0-9]*$/.test(paging) && Number.isSafeInteger(Number(paging.slice(5))));
  if (!link || extra !== undefined || !validPage) {
    list.hidden = true;
    summary.hidden = false;
    if (trigger) trigger.focus();
    return;
  }
  trigger = link;
  summary.hidden = true;
  list.hidden = false;
  const heading = byId("heading"), results = byId("results");
  heading.textContent = link.dataset.name;
  const message = byId("message");
  results.textContent = "";
  message.textContent = "Loading servers...";
  heading.focus();
  try {
    const response = await fetch("/status/api/map/slice.json?" + location.hash.slice(1));
    if (current !== version) return;
    if (response.status === 400) {
      message.textContent = "That page does not exist.";
      return;
    }
    if (!response.ok) throw Error();
    const {servers, page, pages, pageSize, total} = await response.json();
    if (current !== version) return;
    const first = (page - 1) * pageSize + 1;
    const range = servers.length === 1 ? first : first + " to " + (first + servers.length - 1);
    message.textContent = servers.length ? "Showing " + range + " of " + total : "No servers on this page.";
    const header = element("div", "");
    const showUptime = servers.some(s => s.uptime_7d != null);
    const rowClass = showUptime ? "server" : "server no-uptime";
    header.className = rowClass + " head";
    for (const label of (showUptime ? ["Server","State","7-day uptime","Latency"] : ["Server","State","Latency"])) header.append(element("b", label));
    if (servers.length) results.append(header);
    for (const s of servers) {
      const row = element("div", "");
      row.className = rowClass;
      const name = element("a", s.title || s.name);
      name.href = "/status/" + encodeURIComponent(s.slug);
      const state = element("span", labels[s.state]);
      state.dataset.state = s.state;
      const uptime = s.uptime_7d == null ? "N/A" : s.uptime_7d + "%" + (s.checks_7d ? " (" + s.checks_7d + (s.checks_7d === 1 ? " check)" : " checks)") : "");
      const latency = s.timed_out ? "Timed out" : s.latency_ms == null ? "N/A" : s.latency_ms + " ms";
      row.append(name, state);
      function appendMetric(label, value) {
        const metric = element("span", value);
        const prefix = element("span", label + " ");
        prefix.className = "metric-label";
        metric.prepend(prefix);
        row.append(metric);
      }
      if (showUptime) appendMetric("7-day uptime", uptime);
      appendMetric("Latency", latency);
      results.append(row);
    }
    if (!pages) return;
    const nav = element("nav", "");
    nav.className = "pager";
    function step(label, target) {
      const a = element("a", label);
      a.href = filter + (target === 1 ? "" : "&page=" + target);
      navigate(a, false);
      nav.append(a);
    }
    if (page > pages) {
      message.textContent = "That page does not exist.";
      step("Last page", pages);
      results.append(nav);
      return;
    }
    if (page > 1) step("Previous", page - 1);
    nav.append(element("span", "Page " + page + " of " + pages));
    if (page < pages) step("Next", page + 1);
    results.append(nav);
  } catch {
    if (current !== version) return;
    results.textContent = "";
    message.textContent = "Could not load servers.";
    const retry = element("button", "Retry");
    retry.onclick = show;
    results.append(retry);
  }
}
show();
})();`;

const number = n => n.toLocaleString("en-US");
const percent = (n, total) => (total ? n * 100 / total : 0).toFixed(1) + "%";

function categoryRow({ id, name, count, counts }, total) {
  const issues = counts.down + counts.degraded;
  const rate = count ? issues / count : 0;
  let end = 0;
  const colors = { up: "#36d399", degraded: "#ffbf49", down: "#ff7575", unknown: "#8391a6" };
  const bar = Object.entries(colors).map(([key, color]) => {
    const start = end;
    end += counts[key];
    return `${color} ${percent(start, count)} ${percent(end, count)}`;
  });
  const label = Object.entries(counts).map(([key, n]) => number(n) + " " + STATE_LABEL[key]).join(", ");
  const report = !count ? "No servers" : counts.up === count ? "All reachable" :
    `${number(counts.down)} not reachable, ${number(counts.degraded)} degraded · ${percent(issues, count)}` +
    (counts.unknown ? `, ${number(counts.unknown)} unknown` : "");
  return `<a href="#category=${id}" data-name="${attr(name)}" data-size="${count}" data-rate="${rate}" data-issues="${issues}">
<b>${esc(name)}</b> · ${number(count)} ${count === 1 ? "server" : "servers"}, ${percent(count, total)}
<span class="bar" role="img" aria-label="${attr(label)}" style="background:${count ? "linear-gradient(90deg," + bar.join(",") + ")" : "var(--line)"}"></span>
<small>${report}</small></a>`;
}

export function renderMap({ model, nowMs, changes = [] }) {
  const { total, counts } = model;
  const stats = Object.entries(counts).map(([key, n]) =>
    `<a href="#state=${key}" data-name="${STATE_LABEL[key]}" data-state="${key}">${STATE_LABEL[key]}<b>${number(n)}${key === "up" ? " <small>" + percent(n, total) + "</small>" : ""}</b></a>`);
  const categories = [...model.categories].sort((a,b) => b.count - a.count || a.name.localeCompare(b.name));
  const recent = changes.slice(0, 5).map(row => {
    const server = model.servers.find(s => s.name === row.server_name);
    const labels = changeLabels(row);
    return `<div class="change"><a href="/status/${attr(encodeURIComponent(row.slug))}">${esc(server ? displayName(server) : row.server_name)}</a>
<span>${labels.length ? labels.map(esc).join("<br>") :
      `${esc(row.change_type)} ${esc(row.tool_name)}${changeImpact(row) === "breaking" ? " <strong>breaking</strong>" : ""}`}</span>
<span class="muted">${relativeTime(row.seen_at, nowMs)}</span></div>`;
  });
  const body = `${statusTop("map")}
<h1>Live MCP Ecosystem Map</h1>
<p class="muted">See which MCP servers are reachable in each category.</p>
<section id="summary">
<div class="stats"><div>Tracked<b>${number(total)}</b></div>${stats.join("")}</div>
<div class="band"><h2>Category Health Map</h2><div class="sort">
<button data-sort="size" aria-pressed="true">Largest</button>
<button data-sort="rate" aria-pressed="false">Highest issue rate</button>
<button data-sort="issues" aria-pressed="false">Most issues</button>
<button data-sort="name" aria-pressed="false">A to Z</button></div></div>
<div id="grid" class="categories">${categories.map(c => categoryRow(c, total)).join("")}</div>
<noscript>See the <a href="/status">full server list</a> without JavaScript.</noscript></section>
<section id="list" hidden><a id="back" href="#summary">← Back to categories</a>
<h2 id="heading" tabindex="-1"></h2><div id="message" aria-live="polite"></div><div id="results"></div></section>
<div class="band"><h2>Recent changes</h2></div>
${recent.join("") || "<p>No tool changes in the last 7 days.</p>"}
<p><a href="/status">View all server statuses</a></p>
<script>${MAP_JS}</script>`;
  const html = layout({
    title: mapSeoTitle(total), description: mapSeoDescription(total), canonical: "/status/map",
    indexable: true, bodyClass: "map", inlineInstall: true, extraCss: MAP_CSS,
    jsonLd: [{ "@context": "https://schema.org", "@type": "WebPage", name: "Live MCP Ecosystem Map", url: `${ORIGIN}/status/map` }],
  }, body);
  return { html, indexable: true, nowMs };
}
