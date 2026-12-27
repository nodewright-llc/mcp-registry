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

const MAP_CSS = `body.map{max-width:78rem}
.view-tabs{display:flex;flex-wrap:wrap;gap:.4rem;margin:.4rem 0 1rem}
.view-tabs a{display:inline-block;padding:.3rem .75rem;border:1px solid #d0d0d0;border-radius:999px;text-decoration:none;color:inherit;font-size:.9rem}
.view-tabs a[aria-current=page]{background:#0b57d0;border-color:#0b57d0;color:#fff}
.map-sum{display:flex;flex-wrap:wrap;gap:.5rem;margin:.4rem 0 1rem}
.map-sum span{border:1px solid #ddd;border-radius:8px;padding:.25rem .6rem;font-size:.9rem}
.map-bar{position:sticky;top:0;z-index:3;background:inherit;padding:.5rem 0 .7rem;border-bottom:1px solid #e3e3e3;margin-bottom:1rem}
.map-bar .row{display:flex;flex-wrap:wrap;gap:.45rem;align-items:center}
.map-bar input[type=search]{flex:1 1 14rem;min-width:12rem;padding:.4rem .6rem;border:1px solid #ccc;border-radius:6px;font:inherit}
.pill,.tog{border:1px solid #ccc;background:#fff;border-radius:999px;padding:.25rem .7rem;font:inherit;cursor:pointer}
.pill[aria-pressed=true],.tog[aria-pressed=true]{background:#0b57d0;border-color:#0b57d0;color:#fff}
.map-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(17.5rem,1fr));gap:.9rem}
.cluster{border:1px solid #ddd;border-radius:10px;padding:.7rem .75rem 1rem}
.cluster.hit{outline:2px solid #0b57d0}
.cluster h2{margin:.1rem 0 .2rem;font-size:1.05rem}
.cluster .meta{margin:0 0 .55rem}
.honey{display:flex;flex-direction:column;align-items:flex-start;gap:.38rem;padding:.2rem .15rem .25rem}
.hrow{display:flex;justify-content:flex-start;gap:.5rem}
.hrow.off{margin-left:1.15rem}
.hb{position:relative;display:inline-flex;align-items:center;justify-content:center;width:2.15rem;height:2.15rem;border-radius:50%;text-decoration:none;font:700 .64rem/1 system-ui,sans-serif;color:#1a1a1a;background:var(--tint,#e8eefc);box-shadow:0 0 0 2.5px var(--ring,#888)}
.hb.up{--ring:#2e9b4f}.hb.degraded{--ring:#d9a400}.hb.down{--ring:#c83737}.hb.unknown{--ring:#888}
.hb.hit{outline:2px solid #0b57d0;outline-offset:2px}
.hb[hidden],.cluster[hidden],.hrow[hidden]{display:none!important}
#map-tip{position:fixed;z-index:5;max-width:16rem;background:#111;color:#fff;padding:.4rem .55rem;border-radius:6px;font:12px/1.4 system-ui,sans-serif;pointer-events:none}
#map-tip[hidden]{display:none!important}
@media (prefers-color-scheme:dark){.view-tabs a,.pill,.tog,.map-sum span,.cluster,.map-bar input{border-color:#444;background:#1b1b1b;color:#e8e8e8}.view-tabs a[aria-current=page],.pill[aria-pressed=true],.tog[aria-pressed=true]{background:#8ab4f8;border-color:#8ab4f8;color:#111}.hb{color:#111}.map-bar{border-color:#333}}
@media (max-width:40rem){body.map{padding:.7rem}.map-bar{position:static}.hb{width:2.2rem;height:2.2rem}.hrow.off{margin-left:1.05rem}}`;

export const MAP_JS = `(function(){
var q=document.getElementById("map-q");
var count=document.getElementById("map-count");
var badges=[].slice.call(document.querySelectorAll(".hb"));
var clusters=[].slice.call(document.querySelectorAll(".cluster"));
var pills=[].slice.call(document.querySelectorAll(".pill"));
var tog=document.getElementById("map-official");
var tip=document.getElementById("map-tip");
var state="all";
var officialOnly=false;
function hideTip(){ if(tip) tip.hidden=true; }
function showTip(el){
  if(!tip) return;
  tip.textContent=el.getAttribute("aria-label")||"";
  tip.hidden=false;
  var r=el.getBoundingClientRect();
  var tw=tip.offsetWidth, th=tip.offsetHeight;
  var left=Math.min(window.innerWidth-tw-8, Math.max(8, r.left+r.width/2-tw/2));
  var top=r.bottom+8;
  if(top+th>window.innerHeight-8) top=Math.max(8, r.top-th-8);
  tip.style.left=left+"px";
  tip.style.top=top+"px";
}
function apply(){
  var needle=(q&&q.value||"").trim().toLowerCase();
  var shown=0;
  badges.forEach(function(el){
    var hay=el.getAttribute("data-q")||"";
    var st=el.getAttribute("data-state")||"unknown";
    var off=el.getAttribute("data-official")==="1";
    var matchQ=!needle||hay.indexOf(needle)!==-1;
    var on=matchQ&&(state==="all"||st===state)&&(!officialOnly||off);
    el.hidden=!on;
    if(on&&needle&&matchQ) el.classList.add("hit"); else el.classList.remove("hit");
    if(on) shown++;
  });
  clusters.forEach(function(c){
    var rows=[].slice.call(c.querySelectorAll(".hrow"));
    rows.forEach(function(row){
      row.hidden=![].slice.call(row.querySelectorAll(".hb")).some(function(el){return !el.hidden;});
    });
    var any=[].slice.call(c.querySelectorAll(".hb")).some(function(el){return !el.hidden;});
    c.hidden=!any;
    if(any&&needle) c.classList.add("hit"); else c.classList.remove("hit");
  });
  if(count) count.textContent=shown+(shown===1?" match":" matches");
}
if(q) q.addEventListener("input",apply);
pills.forEach(function(btn){
  btn.addEventListener("click",function(){
    state=btn.getAttribute("data-state")||"all";
    pills.forEach(function(p){p.setAttribute("aria-pressed",p===btn?"true":"false");});
    apply();
  });
});
if(tog) tog.addEventListener("click",function(){
  officialOnly=!officialOnly;
  tog.setAttribute("aria-pressed",officialOnly?"true":"false");
  apply();
});
badges.forEach(function(el){
  el.addEventListener("mouseenter",function(){showTip(el);});
  el.addEventListener("focus",function(){showTip(el);});
  el.addEventListener("mouseleave",hideTip);
  el.addEventListener("blur",hideTip);
});
window.addEventListener("scroll",function(){
  var active=document.activeElement;
  if(active&&active.classList&&active.classList.contains("hb")) showTip(active);
  else hideTip();
},true);
apply();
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

export function badgeTint(slug) {
  let hash = 0;
  for (const ch of String(slug ?? "")) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 42% 88%)`;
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

function badgeHtml(server) {
  const title = displayName(server);
  const state = server.state === "up" || server.state === "degraded" || server.state === "down" ? server.state : "unknown";
  const label = `${title} · ${server.name} · ${stateLabel(state)} · 7-day uptime ${uptimeText(server.uptime_7d)} · Latency ${latencyText(server.latency_ms)}`;
  const hay = `${title} ${server.name} ${server.slug} ${server.category}`.toLowerCase();
  return `<a class="hb ${state}" href="/status/${attr(server.slug)}" style="--tint:${attr(badgeTint(server.slug))}" aria-label="${attr(label)}" data-q="${attr(hay)}" data-state="${attr(state)}" data-official="${server.official ? "1" : "0"}"><span>${esc(monogram(server))}</span></a>`;
}

function honeycomb(servers, perRow = 6) {
  if (!servers.length) return "";
  const rows = [];
  for (let i = 0; i < servers.length; i += perRow) rows.push(servers.slice(i, i + perRow));
  return `<div class="honey">${rows
    .map((row, i) => `<div class="hrow${i % 2 ? " off" : ""}">${row.map(badgeHtml).join("")}</div>`)
    .join("")}</div>`;
}

function clusterHtml(cluster) {
  const c = cluster.counts;
  return `<section class="cluster" data-category="${attr(cluster.id)}">
<h2>${esc(cluster.name)}</h2>
<p class="muted meta">${cluster.count} server${cluster.count === 1 ? "" : "s"} · ${c.up} up · ${c.degraded} degraded · ${c.down} down · ${c.unknown} unknown</p>
${honeycomb(cluster.servers)}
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
    .map(([id, label], i) => `<button type="button" class="pill" data-state="${id}" aria-pressed="${i === 0 ? "true" : "false"}">${label}</button>`)
    .join("");
  const clusters = model.clusters.length ? model.clusters.map(clusterHtml).join("") : `<p>No monitored servers to show yet.</p>`;
  const body = `${statusViewTabs("map")}
<h1>Live MCP Ecosystem Map</h1>
<p>${n} monitored remote MCP servers from the official MCP Registry, grouped by category. Rings show live status from Cloudflare checks. <a href="/status/about">How we check</a>.</p>
<div class="map-sum" aria-label="Live status summary">
<span><b>${c.up}</b> up</span>
<span><b>${c.degraded}</b> degraded</span>
<span><b>${c.down}</b> down</span>
<span><b>${c.unknown}</b> unknown</span>
</div>
<div class="map-bar">
<div class="row">
<label class="muted" for="map-q">Find an MCP server</label>
<input id="map-q" type="search" maxlength="100" placeholder="Find an MCP server..." autocomplete="off">
<span id="map-count" class="muted" aria-live="polite">${n} matches</span>
<a class="btn" href="${safeHref(ADD_SERVER_URL)}" rel="noopener">+ Add a server</a>
</div>
<div class="row" style="margin-top:.45rem">${pills}<button type="button" class="tog" id="map-official" aria-pressed="false">Official</button></div>
</div>
<noscript><p class="muted">Search and filters need JavaScript. Every monitored server is still listed below.</p></noscript>
<div class="map-grid">${clusters}</div>
<div id="map-tip" hidden role="tooltip"></div>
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
