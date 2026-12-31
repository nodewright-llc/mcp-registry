const intro = "NodeWright Registry finds MCP servers in the official MCP Registry and shows whether they answer.";

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${intro}">
<link rel="canonical" href="https://mcp.nodewright.com/claude">
<title>Using this from Claude? | NodeWright Registry</title>
<style>
:root{--line:#293343;--soft:#a2b0c4;--mint:#72efc5}
body{background:#090d14;color:#eef3fa;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:84rem;margin:auto;padding:1rem;overflow-wrap:anywhere}
a,li::marker{color:var(--mint)}
nav{display:flex;flex-wrap:wrap;gap:20px}
.view-tabs{border-bottom:1px solid var(--line)}
.view-tabs a{border-bottom:2px solid transparent;color:var(--soft);padding:6px 0 8px;margin-bottom:-1px;font-size:13px;text-decoration:none}
.view-tabs a:hover,.view-tabs a:focus-visible{color:#eef3fa;border-bottom-color:var(--mint)}
h1,h2{line-height:1.2;margin:2rem 0 1rem}
h1{font-size:clamp(2rem,6vw,2.75rem)}
h2{font-size:1.35rem}
p,li{margin:.65rem 0}
ul{padding-left:1.25rem}
pre{background:#101722;border:1px solid var(--line);padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere}
.limits,footer{color:var(--soft);font-size:14px}
main,footer{max-width:46rem}
footer{margin-top:2rem;padding:1rem 0;border-top:1px solid var(--line)}
</style>
</head>
<body>
<nav class="view-tabs" aria-label="Status views">
<a href="/status">Status Table</a>
<a href="/status/map">Ecosystem Map</a>
</nav>
<main>
<h1>Using this from Claude?</h1>
<p>${intro}</p>
<p class="limits">The registry is free and read-only. Checks can be wrong, and this is not a security check.</p>
<h2>Add it in Claude</h2>
<p>If you found us in Claude's directory, open the listing and connect it there: <a href="https://claude.ai/directory/nodewright-mcp-registry">NodeWright Registry in Claude's directory</a>.</p>
<p>In Claude, open Connectors, choose Add custom connector, then paste this URL:</p>
<pre><code>https://mcp.nodewright.com/mcp</code></pre>
<h2>Try it in under a minute</h2>
<p>Ask Claude one of these:</p>
<ul>
<li>Find the official Stripe MCP server and tell me who publishes it.</li>
<li>What versions of com.stripe/mcp have been published?</li>
<li>Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.</li>
</ul>
<h2>See the live status board</h2>
<p><a href="https://mcp.nodewright.com/status">Live MCP server status</a></p>
<p>The status board shows which tracked servers answered the latest check.</p>
</main>
<footer>
<nav aria-label="Footer">
<a href="/">NodeWright Registry home</a>
<a href="/privacy">Privacy</a>
<a href="/terms">Terms</a>
<a href="/support">Support</a>
</nav>
<p>Not an official MCP project.</p>
</footer>
</body>
</html>`;

export function claudeStartResponse(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/claude" && path !== "/claude/") return;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: request.method === "OPTIONS" ? 204 : 405,
      headers: { Allow: "GET, HEAD, OPTIONS" },
    });
  }
  if (path === "/claude/") {
    const target = new URL("/claude", request.url);
    target.search = url.search;
    return Response.redirect(target, 301);
  }
  return new Response(request.method === "HEAD" ? null : page, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; script-src https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src https://cloudflareinsights.com https://mcp.nodewright.com/cdn-cgi/rum; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "cache-control": "public, max-age=3600",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
