// Live MCP Ecosystem Map HTML. Server-rendered honeycomb clusters; a small
// inline script filters already-escaped nodes. Untrusted registry text never
// goes through innerHTML.

import { ORIGIN, REPO_URL } from "./config.mjs";
import { attr, esc, layout, safeHref } from "./html.mjs";
import { STATE_LABEL } from "./state.mjs";

function displayName(server) {
  return server.title && String(server.title).trim() ? String(server.title).trim() : server.name;
}

const ADD_SERVER_URL = `${REPO_URL}/issues/new?title=${encodeURIComponent("[Add MCP Server] ")}&body=${encodeURIComponent(
  ["Server name:", "Registry or endpoint URL:", "Category:", "", "Please add this remote MCP server to NodeWright status monitoring."].join("\n"),
)}`;

const MAP_CSS = `
body.map{color-scheme:dark;max-width:84rem;background:#090d14;color:#eef3fa;--line:#293343;--soft:#a2b0c4;--mint:#72efc5;--size:min(38px,13vw)}
.map [hidden],.map>.box{display:none!important}
.map a{color:var(--mint)}
.map .muted,.map footer{color:var(--soft);border-color:var(--line)}
.map .view-tabs{margin:0;align-items:center}
.view-tabs::after{content:"Select a category to zoom in or a server for details";margin-left:auto;color:var(--soft);font-size:13px}
.map .view-tabs{gap:20px;border-bottom:1px solid var(--line);padding-bottom:0}
.map .view-tabs a{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--soft);padding:6px 0 8px;margin-bottom:-1px;font-size:13px}
.map .view-tabs [aria-current]{color:#eef3fa;background:none;border-bottom-color:var(--mint)}
.map .view-tabs a:hover{background:none;color:#eef3fa}
.map-bar{position:sticky;top:0;z-index:3;background:#090d14f7;padding:14px 0;border-bottom:1px solid var(--line)}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.row+.row{margin-top:12px}
.map h1{font-size:clamp(21px,2vw,28px);letter-spacing:-.04em;margin:0 auto 0 0}
.map input,.map button,.map .btn{font:500 14px/1.4 system-ui;border:1px solid var(--line);background:#121a26;color:#dce6f6;border-radius:9px;padding:9px 14px;margin:0;cursor:pointer}
.map input{cursor:text;min-width:0}
#map-q{flex:0 1 26rem}
.map .btn{background:var(--mint);color:#06231d;font-weight:650;border-radius:6px}
.map button:hover,.map .btn:hover,.map .view-tabs a:hover{border-color:var(--mint);color:var(--mint);background:#16342f}
.map :focus-visible{outline:2px solid var(--mint);outline-offset:3px}
.map .pill,.map .tog{border:0;border-bottom:2px solid transparent;border-radius:0;background:none;padding:6px 2px 7px;font-size:13px;color:var(--soft)}
.map .pill+.pill,.map .tog{margin-left:6px}
.map .tog{padding-left:14px;border-left:1px solid var(--line);margin-left:12px}
.map .pill:hover,.map .tog:hover,#map-back:hover{background:none;border-color:transparent;color:#eef3fa}
.map .tog:hover{border-left-color:var(--line)}
.map .pill[aria-pressed=true],.map .tog[aria-pressed=true]{background:none;color:#fff;border-bottom-color:var(--mint)}
.map .tog[aria-pressed=true]{border-left-color:var(--line)}
#map-back{border-radius:4px;padding:5px 10px;font-size:13px}
[data-state=up]{--ring:#10b981}
[data-state=degraded]{--ring:#f59e0b}
[data-state=down]{--ring:#ef4444}
[data-state=unknown]{--ring:#64748b}
.pill:not([data-state=all])::before,.signal::before{content:"";display:inline-block;width:8px;height:8px;background:var(--ring);border-radius:50%;margin-right:7px}
.pill span,.category span{color:var(--soft);margin-left:6px;font:13px system-ui;font-variant-numeric:tabular-nums}
#map-count{margin-left:auto;font-size:13px}
.map-grid{columns:18rem 4;column-gap:24px;margin-top:24px}
.cluster{break-inside:avoid;padding-bottom:32px;text-align:center}
.cluster h2{margin:0 0 10px}
.map .category{background:transparent;border:1px solid transparent;font-size:16px;font-weight:600;padding:4px 8px}
.category::after{content:" ↗";color:var(--mint);font-size:13px}
.map-grid.focused{columns:1;--size:min(60px,13vw)}
.focused .category{font-size:21px}
.hrow{display:flex;justify-content:center;gap:calc(var(--size)*.16)}
.hb{position:relative;display:grid;grid-template:100% / 100%;place-items:center;width:var(--size);height:var(--size);border-radius:50%;box-sizing:border-box;border:3px solid var(--ring);background:white;text-decoration:none;font:750 12px system-ui;transition:transform .16s,box-shadow .16s;scroll-margin-top:160px}
.map .hb{color:#162339}
.hb img{width:68%;height:68%;object-fit:contain;border-radius:18%}
.hb.hit{box-shadow:0 0 10px #72efc570}
.hb:hover,.hb:focus-visible{transform:scale(1.24);box-shadow:0 0 16px var(--ring);z-index:2}
#map-tip,#drawer{background:#121b29;border:1px solid #354256;color:#f1f5fa;box-shadow:0 14px 50px #0009;overflow-wrap:anywhere;box-sizing:border-box}
#map-tip{position:fixed;z-index:5;width:min(260px,90vw);border-radius:14px;padding:14px;font-size:13px;pointer-events:none}
#map-tip strong{font-size:16px;display:block}
.signal{display:inline-block;background:none;border-radius:0;padding:2px 0;margin:8px 0;font-size:13px;color:#dce6f6}
.host,.registry,dt{font-size:13px;color:var(--soft)}
#drawer{margin:0 0 0 auto;width:min(420px,100%);height:100%;max-height:none;max-width:none;padding:24px}
#drawer::backdrop{background:#020610b8}
#drawer h2{font-size:24px;margin:20px 0 4px}
#drawer dl{display:grid;grid-template-columns:auto 1fr;gap:16px;border-block:1px solid var(--line);padding:24px 0}
#drawer dd{text-align:right;margin:0}
#drawer input{flex:1;background:#090d14}
#drawer a{margin-top:24px}
@media(prefers-reduced-motion:no-preference){
  #drawer[open]{animation:slide .2s ease-out}
  @keyframes slide{from{transform:translateX(100%)}}
}
@media(max-width:760px){
  body.map{padding:12px}
  .view-tabs::after{display:none}
  .map-bar{position:static}
  .map h1{width:100%}
  #map-q{flex:1}
  .map .pill,.map .tog{padding:6px 8px}
}`;

export const MAP_JS = `(() => {
const get = id => document.getElementById(id);
const search = get("map-q");
const pills = [...document.querySelectorAll(".pill")];
const official = get("map-official");
const back = get("map-back");
const tip = get("map-tip");
const drawer = get("drawer");
const copy = get("copy");
const url = get("status-url");
let state = "all";
let selected = null;
let opener;

function fallback(img) {
  if (!img.matches?.(".hb img")) return;
  img.hidden = true;
  img.nextElementSibling.hidden = false;
}
function checkIcon(img) {
  if (img.matches?.(".hb img") && img.complete && img.naturalWidth <= 1) fallback(img);
}
document.addEventListener("load", event => checkIcon(event.target), true);
document.addEventListener("error", event => fallback(event.target), true);
document.querySelectorAll(".hb img").forEach(img => {
  if (img.complete && img.naturalWidth <= 1) fallback(img);
});

function fill(panel, node) {
  const data = node.dataset;
  panel.querySelector(".name").textContent = data.title;
  panel.querySelector(".host").textContent = data.host;
  panel.querySelector(".group").textContent = data.category;
  const signal = panel.querySelector(".signal");
  signal.dataset.state = data.state;
  signal.textContent = data.state[0].toUpperCase() + data.state.slice(1);
}
function move(x, y) {
  tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8)) + "px";
  tip.style.top = Math.max(8, y + 16 + tip.offsetHeight > innerHeight ? y - tip.offsetHeight - 16 : y + 16) + "px";
}
function hideTip() { tip.hidden = true; }
function bind(node) {
  function show(event) {
    fill(tip, node);
    tip.hidden = false;
    const rect = node.getBoundingClientRect();
    if (event.type === "focus") move(rect.right, rect.top);
    else move(event.clientX, event.clientY);
  }
  node.addEventListener("focus", show);
  node.addEventListener("mouseenter", show);
  node.addEventListener("mousemove", event => move(event.clientX, event.clientY));
  node.addEventListener("mouseleave", hideTip);
  node.addEventListener("blur", hideTip);
  node.addEventListener("click", event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    hideTip();
    opener = node;
    fill(drawer, node);
    drawer.querySelector(".registry").textContent = node.dataset.id;
    get("latency").textContent = node.dataset.latency;
    get("uptime").textContent = node.dataset.uptime;
    url.value = node.href;
    get("view-status").href = node.href;
    copy.textContent = "Copy";
    drawer.showModal();
  });
}
window.addEventListener("scroll", hideTip, true);
get("close").addEventListener("click", () => drawer.close());
drawer.addEventListener("click", event => {
  if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left) drawer.close();
});
drawer.addEventListener("close", () => {
  opener.focus({preventScroll:true});
  hideTip();
});
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(url.value);
  } catch {
    url.focus();
    url.select();
    try {
      if (!document.execCommand("copy")) throw Error();
    } catch {
      copy.textContent = "Copy manually";
      return;
    }
  }
  copy.textContent = "Copied";
});

const clusters = [...document.querySelectorAll(".cluster")].map(section => {
  const nodes = [...section.querySelectorAll(".hb")];
  const rows = [...section.querySelectorAll(".hrow")];
  nodes.forEach(bind);
  section.querySelector(".category").addEventListener("click", () => {
    selected = section;
    apply();
    back.focus();
    window.scrollTo(0, 0);
  });
  return {section, nodes, rows};
});

function apply() {
  hideTip();
  back.hidden = !selected;
  get("grid").classList.toggle("focused", !!selected);
  const needle = search.value.trim().toLowerCase();
  const counts = {all:0, up:0, degraded:0, down:0, unknown:0};
  for (const {section, nodes, rows} of clusters) {
    if (selected && selected !== section) {
      section.hidden = true;
      continue;
    }
    const visible = nodes.filter(node => {
      const data = node.dataset;
      const match = data.q.includes(needle) && (official.getAttribute("aria-pressed") !== "true" || data.official === "1");
      if (match) {
        counts.all++;
        counts[data.state]++;
      }
      node.hidden = !match || (state !== "all" && state !== data.state);
      node.classList.toggle("hit", !node.hidden && !!needle);
      return !node.hidden;
    });
    section.hidden = !visible.length;
    section.querySelector(".category span").textContent = visible.length;
    let offset = 0;
    rows.forEach((row, index) => {
      row.hidden = offset >= visible.length;
      const end = offset + 6 - index % 2;
      const next = visible.slice(offset, end);
      if (row.childElementCount !== next.length || next.some((node, i) => row.children[i] !== node)) {
        row.replaceChildren(...next);
      }
      offset = end;
    });
  }
  pills.forEach(btn => {
    btn.setAttribute("aria-pressed", btn.dataset.state === state);
    btn.querySelector("span").textContent = counts[btn.dataset.state];
  });
  const total = counts[state];
  get("empty").hidden = total !== 0;
  get("map-count").textContent = total + (total === 1 ? " match" : " matches");
}
search.addEventListener("input", apply);
pills.forEach(btn => btn.addEventListener("click", () => {
  state = btn.dataset.state;
  apply();
}));
official.addEventListener("click", () => {
  official.setAttribute("aria-pressed", official.getAttribute("aria-pressed") !== "true");
  apply();
});
back.addEventListener("click", () => {
  const button = selected.querySelector(".category");
  selected = null;
  apply();
  if (button.closest(".cluster").hidden) search.focus();
  else button.focus();
});
})();`;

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

function uptimeText(value) {
  return value == null ? "n/a" : `${value}%`;
}

function latencyText(value) {
  return value == null ? "n/a" : `${value} ms`;
}

function stateLabel(state) {
  if (state === "down") return "Not reachable";
  return STATE_LABEL[state] ?? "Unknown";
}

function iconHost(server) {
  const namespace = server.name.split("/")[0].toLowerCase();
  const domain = /^io\.github(?:\.|$)/.test(namespace) ? "github.com" : namespace.split(".").reverse().join(".");
  const host = String(server.remoteHost ?? domain).toLowerCase();
  const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  return host.length <= 253 && hostname.test(host) ? host : "";
}

function badgeHtml(server, category) {
  const title = displayName(server);
  const host = iconHost(server);
  const state = server.state === "up" || server.state === "degraded" || server.state === "down" ? server.state : "unknown";
  const uptime = uptimeText(server.uptime_7d);
  const latency = latencyText(server.latency_ms);
  const label = `${title} · ${server.name} · ${stateLabel(state)} · 7-day uptime ${uptime} · Latency ${latency}`;
  const hay = `${title} ${server.name} ${server.slug} ${category} ${server.category} ${host}`.toLowerCase();
  const image = host ? `<img src="/status/map/favicon/${attr(host)}" loading="lazy" decoding="async" alt="" referrerpolicy="no-referrer">` : "";
  return `<a class="hb ${state}" href="/status/${attr(server.slug)}" aria-label="${attr(label)}" aria-haspopup="dialog"
 data-q="${attr(hay)}" data-state="${state}" data-official="${server.official ? "1" : "0"}"
 data-title="${attr(title)}" data-id="${attr(server.name)}" data-host="${attr(host || "Unavailable")}"
 data-category="${attr(category)}" data-uptime="${attr(uptime)}" data-latency="${attr(latency)}">${image}<span${host ? " hidden" : ""}>${esc(monogram(server))}</span></a>`;
}

function clusterHtml(cluster) {
  const rows = [];
  for (let i = 0; i < cluster.count;) {
    const size = 6 - rows.length % 2;
    const nodes = cluster.servers.slice(i, i + size).map(server => badgeHtml(server, cluster.name));
    rows.push(`<div class="hrow">${nodes.join("")}</div>`);
    i += size;
  }
  return `<section class="cluster" data-category="${attr(cluster.id)}">
<h2><button class="category">${esc(cluster.name)} <span>${cluster.count}</span></button></h2>
${rows.join("")}
</section>`;
}

export function mapSeoTitle(total) {
  return `Live MCP Ecosystem Map: ${total} Monitored MCP Servers | NodeWright`;
}

export function mapSeoDescription(total) {
  return `Interactive honeycomb map of ${total} monitored MCP servers, grouped by ecosystem category with live up, degraded, down and unknown status.`;
}

export function renderMap({ model, nowMs }) {
  const n = model.total;
  const c = model.counts;
  const pills = [
    ["all", "All"],
    ["up", "Up"],
    ["degraded", "Degraded"],
    ["down", "Down"],
    ["unknown", "Unknown"],
  ]
    .map(([id, label], i) => `<button type="button" class="pill" data-state="${id}" aria-pressed="${i === 0 ? "true" : "false"}">${label} <span>${i === 0 ? n : c[id]}</span></button>`)
    .join("");
  const clusters = model.clusters.length ? model.clusters.map(clusterHtml).join("") : `<p>No monitored servers to show yet.</p>`;
  const body = `${statusViewTabs("map")}
<div class="map-bar">
<div class="row">
<h1>Live MCP Ecosystem Map</h1>
<input id="map-q" type="search" maxlength="100" aria-label="Find an MCP server" placeholder="Find an MCP server..." autocomplete="off">
<a class="btn" href="${safeHref(ADD_SERVER_URL)}" rel="noopener">+ Add a server</a>
</div>
<div class="row">${pills}
<button class="tog" id="map-official" aria-pressed="false">Official</button>
<button id="map-back" hidden>Back to all categories</button>
<span id="map-count" class="muted" aria-live="polite">${n} matches</span>
</div>
</div>
<noscript><p class="muted">Search and filters need JavaScript. Every monitored server is still listed below.</p></noscript>
<p id="empty" hidden>No matching servers. Try clearing the search or changing a filter.</p>
<div class="map-grid" id="grid">${clusters}</div>
<div id="map-tip" hidden role="tooltip">
<strong class="name"></strong><span class="signal"></span>
<div class="group"></div><div class="host"></div>
</div>
<dialog id="drawer" aria-labelledby="drawer-name">
<div class="row"><button id="close" autofocus>Close</button><span class="signal"></span></div>
<h2 class="name" id="drawer-name"></h2>
<div class="registry"></div>
<dl>
<dt>Category</dt><dd class="group"></dd>
<dt>Host</dt><dd class="host"></dd>
<dt>Latency</dt><dd id="latency"></dd>
<dt>7-day uptime</dt><dd id="uptime"></dd>
</dl>
<label for="status-url">Status URL</label>
<div class="row"><input id="status-url" readonly><button id="copy" aria-live="polite">Copy</button></div>
<a class="btn" id="view-status">View status page</a>
</dialog>
<script>${MAP_JS}</script>`;
  const html = layout(
    {
      title: mapSeoTitle(n),
      description: mapSeoDescription(n),
      canonical: "/status/map",
      indexable: true,
      bodyClass: "map",
      extraCss: MAP_CSS,
      jsonLd: [
        { "@context": "https://schema.org", "@type": "WebPage", name: "Live MCP Ecosystem Map", url: `${ORIGIN}/status/map` },
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          itemListElement: model.servers.slice(0, 100).map((s, i) => ({
            "@type": "ListItem",
            position: i + 1,
            url: `${ORIGIN}/status/${s.slug}`,
            name: displayName(s),
          })),
        },
      ],
    },
    body,
  );
  return { html, indexable: true, nowMs };
}
