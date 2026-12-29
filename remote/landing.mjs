// Install links for the remote endpoint, and the small HTML page GET / serves
// to browsers. The HTML page opens with what the site does and a link to the
// live status page, then the install options. Everything here is built from
// the endpoint URL only: no registry fetch, no state. JSON clients of GET /
// get the same links in an `install` object (remote/http.mjs infoResponse).
//
// Link formats:
// - Cursor: cursor://anysphere.cursor-deeplink/mcp/install?name=<name>&config=<base64 of the
//   server's JSON config>, here {"url": "<endpoint>"}. https://cursor.com/install-mcp takes the
//   same query and opens the deep link, so it also works where custom schemes are stripped
//   (GitHub READMEs).
// - VS Code: vscode:mcp/install?<URL-encoded JSON {name, type: "http", url}>. Web pages link
//   to it through https://vscode.dev/redirect?url=<URL-encoded vscode: link>.
// The install strip at the top of the HTML page uses the same client name
// and always points at the public hosted endpoint.

import { GLAMA_LISTING_URL, INDEPENDENT_DISCLAIMER, communityInstall } from "./community-install.mjs";

const SERVER_NAME = "nodewright-mcp-registry";

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function installLinks(endpoint) {
  const cursorQuery = `name=${encodeURIComponent(SERVER_NAME)}&config=${encodeURIComponent(
    base64(JSON.stringify({ url: endpoint })),
  )}`;
  const vscodeConfig = encodeURIComponent(JSON.stringify({ name: SERVER_NAME, type: "http", url: endpoint }));
  const vscode = `vscode:mcp/install?${vscodeConfig}`;
  const vscodeInsiders = `vscode-insiders:mcp/install?${vscodeConfig}`;
  return {
    cursor: `cursor://anysphere.cursor-deeplink/mcp/install?${cursorQuery}`,
    cursorWeb: `https://cursor.com/install-mcp?${cursorQuery}`,
    vscode,
    vscodeWeb: `https://vscode.dev/redirect?url=${encodeURIComponent(vscode)}`,
    vscodeInsidersWeb: `https://vscode.dev/redirect?url=${encodeURIComponent(vscodeInsiders)}`,
    claudeCode: `claude mcp add --transport http ${SERVER_NAME} ${endpoint}`,
    claudeDesktop: `Settings > Connectors > Add custom connector, then paste ${endpoint}`,
    mcpRemote: `npx -y mcp-remote ${endpoint}`,
  };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function communityStrip() {
  const links = communityInstall();
  const e = escapeHtml;
  return `<nav class="install" aria-label="Install NodeWright">
<div class="buttons">
<a href="${e(links.cursor)}">Add to Cursor</a>
<a href="${e(links.vscode)}">Install in VS Code</a>
</div>
<p>Claude Code:</p>
<pre><code>${e(links.claudeCode)}</code></pre>
<p>Config:</p>
<pre><code>${e(links.json)}</code></pre>
</nav>
<p>${e(INDEPENDENT_DISCLAIMER)}</p>`;
}

function landingHtml({ endpoint, version }) {
  const links = installLinks(endpoint);
  const e = escapeHtml;
  const cursorJson = JSON.stringify({ mcpServers: { [SERVER_NAME]: { url: endpoint } } }, null, 2);
  const vscodeJson = JSON.stringify({ servers: { [SERVER_NAME]: { type: "http", url: endpoint } } }, null, 2);
  const bridgeJson = JSON.stringify(
    { mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "mcp-remote", endpoint] } } },
    null,
    2,
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NodeWright Registry</title>
<meta name="description" content="Finds MCP servers from the official registry and shows whether they are reachable. Look at live status without installing.">
<link rel="canonical" href="https://mcp.nodewright.com/">
<meta property="og:title" content="NodeWright Registry">
<meta property="og:description" content="Finds MCP servers from the official registry and shows whether they are reachable. Look at live status without installing.">
<meta property="og:url" content="https://mcp.nodewright.com/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="NodeWright">
<meta property="og:image" content="https://nodewright.com/og/nodewright-og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="NodeWright Registry">
<meta name="twitter:description" content="Finds MCP servers from the official registry and shows whether they are reachable. Look at live status without installing.">
<meta name="twitter:image" content="https://nodewright.com/og/nodewright-og.png">
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.5}
body{max-width:46rem;margin:2rem auto;padding:0 1rem}
code,pre{font-family:ui-monospace,monospace;font-size:.9em}
pre{padding:.75rem;overflow-x:auto;border:1px solid #8884;border-radius:6px}
.buttons{display:flex;flex-wrap:wrap;gap:.5rem}
.buttons a{display:inline-block;padding:.5rem .9rem;border-radius:6px;border:1px solid #8888;text-decoration:none;font-weight:600}
.lede{font-size:1.15rem;margin:.75rem 0}
.try{margin:1rem 0 .5rem}
.primary{display:inline-block;padding:.65rem 1.1rem;border-radius:6px;background:#0b57d0;color:#fff;text-decoration:none;font-weight:600}
.install{border:1px solid #8884;border-radius:6px;padding:.75rem 1rem;margin:1rem 0}
.install p{margin:.4rem 0}
.install code{word-break:break-all}
@media (prefers-color-scheme:dark){.primary{background:#8ab4f8;color:#121212}}
</style>
</head>
<body>
<h1>NodeWright Registry</h1>
<p class="lede">Finds MCP servers from the official registry and shows whether they are reachable.</p>
<p class="try"><a class="primary" href="https://mcp.nodewright.com/status">Live MCP server status</a></p>
<p>You can look at the live status page without installing anything. Install options are below if you want to search from an editor.</p>
${communityStrip()}
<p>NodeWright Registry is a read-only downstream client of the open official MCP Registry at registry.modelcontextprotocol.io, which publishes its index for clients like this one. Official MCP Registry metadata is published under the <a href="https://modelcontextprotocol.io/registry/terms-of-service">CC0 1.0 public-domain dedication</a> and the registry is <a href="https://modelcontextprotocol.io/registry/registry-aggregators">built for registry aggregators</a>. On that open index, NodeWright Registry adds its own live health checks, auth hints, verified-vendor flags, and status feeds, plus verified vendor ranking (known publisher namespaces are labeled official and listed first) and SSRF-guarded endpoint checks. Hosted on Cloudflare Workers: nothing to install, no API key, no sign-in. Version ${e(version)}.</p>
<p>mcp.nodewright.com focuses on verifiable provenance and neutrality. Install counts and popularity leaderboards can be faked, so this site does not use them. There is no paid placement. Publisher namespaces are the ones the official MCP Registry verifies. Tool-change feeds are signed with Ed25519.</p>
<p>Provenance data and signed change diffs are objective facts. They are not a safety verdict, a security audit, or a malware scan. A listed repository or a verified namespace does not mean the code is safe. A server that is not listed is not suspicious for that reason.</p>
<p>This server also supports the official MCP Skills extension, <code>io.modelcontextprotocol/skills</code>, read-only. Skills-aware clients can call <code>skills/list</code> and <code>skills/get</code> for <code>skill://mcp-registry/SKILL.md</code>, list it with <code>resources/list</code>, and read it with <code>resources/read</code>. Clients that do not use Skills keep using the five tools as before.</p>
<p>Endpoint (Streamable HTTP):</p>
<pre><code>${e(endpoint)}</code></pre>
<p>Rate limit: 600 requests per minute per client IP. Anonymous aggregate operational telemetry is recorded. Search query text is not stored. <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/status">Live status</a>.</p>

<h2>Example prompts</h2>
<ul>
<li>Find the official Stripe MCP server and tell me who publishes it.</li>
<li>What versions of com.stripe/mcp have been published?</li>
<li>List the latest MCP servers published under the com.cloudflare namespace.</li>
<li>Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.</li>
</ul>

<h2>One-click install</h2>
<div class="buttons">
<a href="${e(links.cursor)}">Add to Cursor</a>
<a href="${e(links.vscode)}">Install in VS Code</a>
<a href="${e(links.vscodeInsidersWeb)}">Install in VS Code Insiders</a>
</div>
<p>Each client shows the server and asks you to confirm before it is added.</p>

<h2>Claude Desktop and Claude.ai</h2>
<p>Settings &gt; Connectors &gt; Add custom connector, then paste <code>${e(endpoint)}</code>.</p>

<h2>Claude Code</h2>
<pre><code>${e(links.claudeCode)}</code></pre>

<h2>Config files</h2>
<p>Cursor (<code>~/.cursor/mcp.json</code> or <code>.cursor/mcp.json</code>):</p>
<pre><code>${e(cursorJson)}</code></pre>
<p>VS Code (<code>.vscode/mcp.json</code>):</p>
<pre><code>${e(vscodeJson)}</code></pre>
<p>A client that only speaks stdio can bridge with <a href="https://www.npmjs.com/package/mcp-remote">mcp-remote</a> (needs Node.js):</p>
<pre><code>${e(bridgeJson)}</code></pre>

<p>Source, docs, and the local stdio version: <a href="https://github.com/nodewright-llc/mcp-registry">github.com/nodewright-llc/mcp-registry</a>. Machine-readable info: send this page's URL with <code>Accept: application/json</code>. Health: <a href="/health"><code>/health</code></a>.</p>
<p>Not an official MCP project. The MCP Registry is a preview service with no SLA.</p>
<footer>
<p><a href="${e(GLAMA_LISTING_URL)}">NodeWright Registry on Glama</a></p>
<a href="https://serverdex.io/server/io-github-nodewright-llc-mcp-registry?utm_source=badge"><img src="https://serverdex.io/brand/badge.svg" alt="MCP Registry Search — listed on Serverdex" width="123" height="40" loading="lazy"></a>
</footer>
<script src="/webmcp.js" defer></script>
</body>
</html>
`;
}

export { SERVER_NAME, installLinks, landingHtml };
