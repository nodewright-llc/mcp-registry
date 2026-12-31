import { smitheryScript } from "./smithery-client.mjs";

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Replace Smithery links | NodeWright</title>
<style>
:root{color-scheme:dark;--line:#293343;--soft:#a2b0c4;--mint:#72efc5}
body{font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:60rem;margin:0 auto;padding:1rem}
body.landing{max-width:84rem;background:#090d14;color:#eef3fa;font-size:14px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
a{color:var(--mint);text-underline-offset:3px}
:focus-visible{outline:2px solid var(--mint);outline-offset:3px}
.view-tabs{display:flex;align-items:center;gap:20px;border-bottom:1px solid var(--line)}
.view-tabs a{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--soft);padding:6px 0 8px;margin-bottom:-1px;font-size:13px;text-decoration:none}
.view-tabs a[aria-current]{color:#eef3fa;border-bottom-color:var(--mint)}
.view-tabs a:hover{background:none;color:#eef3fa}
.top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.top{border-bottom:1px solid var(--line)}
.top .view-tabs{border:0}
@media(max-width:760px){.top{padding-bottom:8px}}
header{padding:14px 0}
h1{font-size:clamp(21px,2vw,28px);letter-spacing:-.04em;margin:0}
h2{font-size:17px;margin:28px 0 8px}
p,small,th{color:var(--soft)}
.editors{display:grid;grid-template-columns:1fr 1fr;gap:20px}
label{display:block;font-weight:600;font-size:16px}
textarea{display:block;box-sizing:border-box;width:100%;height:32vh;min-height:12rem;margin:8px 0 12px;resize:vertical;padding:14px;color:inherit;background:#101722;border:1px solid var(--line);font:14px/1.5 monospace}
button{font:600 14px system-ui;cursor:pointer;padding:9px 16px;border-radius:4px;border:1px solid var(--mint);background:var(--mint);color:#090d14}
#copy{background:transparent;color:var(--mint)}
button:disabled{opacity:.55;cursor:default}
button:hover:enabled{filter:brightness(1.15)}
#message{margin-left:12px;color:var(--mint)}
table{width:100%;border-collapse:collapse;text-align:left}th{white-space:nowrap}td{overflow-wrap:anywhere}
td,th{padding:10px 8px;border-bottom:1px solid var(--line)}
@media(max-width:760px){.editors{grid-template-columns:1fr}textarea{height:12rem}
table,tbody,tr,td{display:block}thead{display:none}tr{margin-bottom:16px}
td:before{display:block;color:var(--soft);font-size:12px}
td:nth-child(1):before{content:"Old reference"}td:nth-child(2):before{content:"New URL"}
td:nth-child(3):before{content:"Confidence"}td:nth-child(4):before{content:"Status"}td:nth-child(5):before{content:"Official"}td:nth-child(6):before{content:"Why"}}
</style><script src="/smithery.js" defer></script></head>
<body class="landing">
<div class="top">
<nav class="view-tabs" aria-label="Status views">
<a href="/status">Status Table</a>
<a href="/status/map">Ecosystem Map</a>
</nav>
</div>
<main>
<header><h1>Replace Smithery links</h1>
<p>Paste your MCP config to find server URLs from the MCP Registry. We never send or save your pasted text or keys. To show live status, the page asks our status service about the matched servers by their registry names.</p></header>
<div class="editors">
<div><label for="input">Original config</label>
<textarea id="input" autocomplete="off" spellcheck="false" placeholder='{"mcpServers": {}}'></textarea>
<button id="convert">Replace links</button><span id="message" role="status"></span></div>
<div><label for="output">Fixed config</label>
<textarea id="output" autocomplete="off" spellcheck="false" readonly></textarea>
<button id="copy" disabled>Copy config</button></div>
</div>
<p>Smithery keys are also removed from unmatched Smithery entries. Their URLs stay as pasted, including any key in the URL. Review headers and environment variables before connecting to a new host. pnpm dlx, yarn dlx, cmd /c and mcp-remote commands aren't recognized yet and stay as pasted.</p>
<section id="report" hidden><h2>Changes</h2>
<small>Status is the latest NodeWright check for the matched server. High confidence means the smithery.ai page for that slug lists the same vendor URL. Medium means the match uses the vendor name or a guessed spelling, or the smithery.ai page lists a different URL.</small>
<table><colgroup><col style="width:24%"><col style="width:22%"><col style="width:9%"><col style="width:9%"><col style="width:8%"><col></colgroup><thead><tr><th>Old reference</th><th>New URL</th><th>Confidence</th><th>Status</th><th>Official</th><th>Why</th></tr></thead>
<tbody id="rows"></tbody></table></section>
</main></body></html>`;

export function smitheryResponse(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const path = new URL(request.url).pathname;
  if (path === "/smithery/") return Response.redirect(new URL("/smithery", request.url), 301);
  if (path !== "/smithery" && path !== "/smithery.js") return;
  const js = path === "/smithery.js";
  return new Response(request.method === "HEAD" ? null : js ? smitheryScript : page, {
    headers: {
      "content-type": (js ? "text/javascript" : "text/html") + "; charset=utf-8",
      "content-security-policy": "default-src 'none'; script-src 'self' https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src https://mcp.nodewright.com https://cloudflareinsights.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
