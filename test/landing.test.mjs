// GET / install links and HTML landing page, and GET /health. Both are static:
// they must never call the registry (remote/http.mjs, remote/landing.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { setPackageVersion } from "../lib/core.mjs";
import { HEALTH_PATH, handleMcpHttp } from "../remote/http.mjs";
import { SERVER_NAME, installLinks, landingHtml } from "../remote/landing.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
setPackageVersion(pkg.version);
const ENDPOINT = "https://mcp.nodewright.com/mcp";
const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

// Fails the test if anything tries to reach the network.
async function withNoFetch(fn) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("unexpected fetch");
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0, "no network fetch");
}

test("Cursor links carry the base64 {url} config", () => {
  const links = installLinks(ENDPOINT);
  for (const link of [links.cursor, links.cursorWeb]) {
    const query = new URL(link).searchParams;
    assert.equal(query.get("name"), SERVER_NAME);
    assert.deepEqual(JSON.parse(Buffer.from(query.get("config"), "base64").toString("utf8")), { url: ENDPOINT });
  }
  assert.ok(links.cursor.startsWith("cursor://anysphere.cursor-deeplink/mcp/install?"));
  assert.ok(links.cursorWeb.startsWith("https://cursor.com/install-mcp?"));
  assert.equal(
    links.cursor,
    "cursor://anysphere.cursor-deeplink/mcp/install?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ%3D%3D",
  );
});

test("VS Code links carry the URL-encoded {name, type, url} config", () => {
  const links = installLinks(ENDPOINT);
  const prefix = "vscode:mcp/install?";
  assert.ok(links.vscode.startsWith(prefix));
  assert.deepEqual(JSON.parse(decodeURIComponent(links.vscode.slice(prefix.length))), {
    name: SERVER_NAME,
    type: "http",
    url: ENDPOINT,
  });
  const redirect = new URL(links.vscodeWeb);
  assert.equal(redirect.origin + redirect.pathname, "https://vscode.dev/redirect");
  assert.equal(redirect.searchParams.get("url"), links.vscode);
  assert.equal(new URL(links.vscodeInsidersWeb).searchParams.get("url"), `vscode-insiders${links.vscode.slice(6)}`);
  assert.equal(links.claudeCode, `claude mcp add --transport http ${SERVER_NAME} ${ENDPOINT}`);
});

test("GET / for JSON clients keeps the info fields and adds install links", async () => {
  await withNoFetch(async () => {
    const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    assert.equal(res.headers.get("vary"), "Accept");
    const body = await res.json();
    assert.equal(body.endpoint, ENDPOINT);
    assert.equal(body.version, pkg.version);
    assert.equal(body.transport, "streamable-http");
    assert.deepEqual(body.skills, {
      extension: "io.modelcontextprotocol/skills",
      uri: "skill://mcp-registry/SKILL.md",
      methods: ["skills/list", "skills/get", "resources/list", "resources/read"],
    });
    const links = installLinks(ENDPOINT);
    assert.equal(body.install.name, SERVER_NAME);
    assert.equal(body.install.cursor, links.cursor);
    assert.equal(body.install.vscode, links.vscode);
    assert.equal(body.install.claudeCode, links.claudeCode);
  });
});

test("GET / for a browser returns the HTML landing page with install buttons", async () => {
  await withNoFetch(async () => {
    const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/", { headers: { accept: BROWSER_ACCEPT } }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    const html = await res.text();
    assert.match(html, /^<!doctype html>/);
    const links = installLinks(ENDPOINT);
    assert.ok(html.includes(`href="${links.cursor.replaceAll("&", "&amp;")}"`));
    assert.ok(html.includes(`href="${links.vscode}"`));
    assert.ok(html.includes("Add custom connector"));
    assert.ok(html.includes(links.claudeCode));
    assert.match(html, /<h1>NodeWright Registry<\/h1>/);
    assert.match(html, /Finds MCP servers from the official registry and shows whether they are reachable\./);
    assert.match(html, /href="https:\/\/mcp\.nodewright\.com\/status">Live MCP server status<\/a>/);
    assert.match(html, /<link rel="canonical" href="https:\/\/mcp\.nodewright\.com\/"/);
    assert.match(html, /You can look at the live status page without installing anything/);
    const ledeAt = html.indexOf("Finds MCP servers from the official registry");
    const tryAt = html.indexOf('href="https://mcp.nodewright.com/status">Live MCP server status');
    const installAt = html.indexOf('aria-label="Install NodeWright"');
    assert.ok(ledeAt !== -1 && tryAt > ledeAt && installAt > tryAt);
    assert.doesNotMatch(html.slice(0, installAt), /\u2013|\u2014/);
    assert.match(html, /600 requests per minute per client IP/);
    assert.match(html, /Search query text is not stored/);
    assert.match(html, /verified vendor ranking/);
    assert.match(html, /verifiable provenance and neutrality/);
    assert.match(html, /Install counts and popularity leaderboards can be faked/);
    assert.match(html, /no paid placement/i);
    assert.match(html, /MCP Registry verifies/);
    assert.match(html, /signed with Ed25519/);
    assert.match(html, /objective facts/);
    assert.match(html, /not a safety verdict, a security audit, or a malware scan/);
    assert.match(html, /does not mean the code is safe/);
    assert.match(html, /not listed is not suspicious/);
    assert.doesNotMatch(html, /\b(certified|audited)\b/i);
    assert.match(html, /CC0 1\.0 public-domain dedication/);
    assert.match(html, /built for registry aggregators/);
    assert.match(html, new RegExp(`Version ${pkg.version.replaceAll(".", "\\.")}\\.`));
    assert.match(html, /io\.modelcontextprotocol\/skills/);
    assert.match(html, /skill:\/\/mcp-registry\/SKILL\.md/);
    assert.match(html, /skills\/list/);
    assert.match(html, /skills\/get/);
    assert.match(html, /resources\/list/);
    assert.match(html, /resources\/read/);
    assert.match(html, /https:\/\/modelcontextprotocol\.io\/registry\/terms-of-service/);
    assert.match(html, /https:\/\/modelcontextprotocol\.io\/registry\/registry-aggregators/);
    assert.match(html, /<h2>Example prompts<\/h2>/);
    for (const prompt of [
      "Find the official Stripe MCP server and tell me who publishes it.",
      "What versions of com.stripe/mcp have been published?",
      "List the latest MCP servers published under the com.cloudflare.mcp namespace.",
      "Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.",
    ]) {
      assert.ok(html.includes(prompt), prompt);
    }
  });
  const head = await handleMcpHttp(
    new Request("https://mcp.nodewright.com/", { method: "HEAD", headers: { accept: "text/html" } }),
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("the landing page footer has the followed Serverdex badge link", async () => {
  const badge =
    '<a href="https://serverdex.io/server/io-github-nodewright-llc-mcp-registry?utm_source=badge"><img src="https://serverdex.io/brand/badge.svg" alt="MCP Registry Search — listed on Serverdex" width="123" height="40" loading="lazy"></a>';
  const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/", { headers: { accept: BROWSER_ACCEPT } }));
  const html = await res.text();
  const footer = html.match(/<footer>([\s\S]*?)<\/footer>/);
  assert.ok(footer, "page has a footer");
  assert.ok(footer[1].includes(badge), "footer has the exact Serverdex badge HTML");
  const anchors = html.match(/<a\b[^>]*serverdex\.io[^>]*>/g) ?? [];
  assert.equal(anchors.length, 1);
  assert.doesNotMatch(anchors[0], /\brel\s*=/i, "Serverdex link must be followed (no rel)");
  assert.doesNotMatch(html, /nofollow/i);
});

test("the landing page escapes the endpoint", () => {
  const html = landingHtml({ endpoint: 'https://x.example/"><script>alert(1)</script>', version: "1" });
  assert.ok(!html.includes("<script>"));
});

test("GET /privacy, /terms and /support are HTML with no scripts", async () => {
  for (const path of ["/privacy", "/terms", "/support"]) {
    const res = await handleMcpHttp(new Request(`https://mcp.nodewright.com${path}`));
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type"), /text\/html/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(res.headers.get("content-security-policy"), /style-src 'unsafe-inline'/);
    const html = await res.text();
    assert.match(html, /No paid placement or paid ranking, ever/);
    assert.doesNotMatch(html, /<script/);
    if (path === "/privacy") {
      assert.match(html, /about 3 months/);
      assert.match(html, /Cloudflare Web Analytics counts page visits on the home page, \/claude and the status pages\. It uses no cookies and builds no personal profiles\. \/smithery has no analytics\./i);
      assert.match(html, /no user accounts or sign-in and does not build personal profiles/);
      assert.match(
        html,
        /standard HTTP request metadata \(such as IP address and request headers\) is processed by Cloudflare to route requests, enforce rate limits, and protect the service/,
      );
      assert.match(html, /Tool queries are sent to the public official MCP Registry/);
      assert.match(
        html,
        /For <code>check_server_health<\/code>, the Worker also makes an unauthenticated request to the https remote URL listed in that registry entry/,
      );
      assert.match(html, /NodeWright does not store personal data for free use of the registry and status pages/);
      assert.ok(html.includes("Each search cache entry can be reused for up to about 10 minutes. Results built from cached registry data can be reused for up to about 20 minutes after that data was fetched. The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text."));
      assert.match(html, /Transient request metadata is kept in memory for short-window rate limiting/);
      assert.match(html, /Per-request Cloudflare Workers invocation logs are disabled/);
      assert.match(html, /invocation_logs = false/);
      assert.match(html, /do not record request headers, client IPs, user agents, or session ids/);
      assert.match(html, /explicit runtime error logs the code writes/);
      assert.match(html, /uncaught exceptions/);
      assert.match(html, /status Worker a short run summary/);
      assert.match(html, /support@nodewright\.com/);
      assert.match(html, /privacy questions or deletion inquiries/);
      assert.match(html, /does not collect or store user accounts, authentication tokens, cookies, or personal user profiles/);
      assert.match(html, /does not contain search query text/);
      assert.match(html, /npx -y nodewright-mcp-registry@0\.4\.0/);
      assert.match(html, /Points already stored from before this change may still include a masked search string/);
      assert.match(html, /New points do not include search query text/);
      assert.match(html, /Application code does not write search query text/);
      assert.match(html, /\[observability\.logs\]/);
      assert.match(html, /enabled = true/);
      assert.doesNotMatch(html, /invocation records: request method, URL, status/);
      assert.doesNotMatch(html, /lowercased search text/);
      assert.doesNotMatch(html, /\u2013|\u2014/);
    }
    if (path === "/support") {
      assert.match(html, /NodeWright Registry/);
      assert.match(html, /verified vendor ranking/);
      assert.match(html, /SSRF-guarded live endpoint and auth health checks/);
      assert.match(html, /continuous status telemetry/);
    }
    if (path === "/terms") {
      assert.match(html, /<title>Terms \| NodeWright Registry<\/title>/);
    }
    if (path === "/terms") {
      assert.match(html, /point-in-time/);
      assert.match(html, /not a security certification/);
      assert.match(html, /no warranty/);
      assert.match(html, /verifiable provenance/);
      assert.match(html, /not a safety verdict, a security audit, or a malware scan/);
      assert.match(html, /does not mean the code is safe/);
      assert.match(html, /not listed is not suspicious/);
    }
    if (path === "/support") assert.match(html, /support@nodewright\.com/);
  }
  const missing = await handleMcpHttp(new Request("https://mcp.nodewright.com/missing"));
  assert.equal(missing.status, 404);
});

test("GET /.well-known/openai-apps-challenge returns the exact token as plain text", async () => {
  const token = "6wXXW40h20MFqZiDBvYlqcRAbCXkgJFzfRTsLaIfErI";
  const url = "https://mcp.nodewright.com/.well-known/openai-apps-challenge";
  await withNoFetch(async () => {
    const res = await handleMcpHttp(new Request(url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    const body = await res.text();
    assert.equal(body, token);
    assert.doesNotMatch(body, /<|\s/);
  });
  const head = await handleMcpHttp(new Request(url, { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await head.text(), "");
  const limited = await handleMcpHttp(new Request(url), {
    rateLimit: { limiter: { async limit() { return { success: false }; } } },
  });
  assert.equal(limited.status, 200);
  assert.equal(await limited.text(), token);
});

test("GET /.well-known/muse-challenge/<token> returns the exact line as plain text", async () => {
  const token = "efcd792e82c5a52108017a523a4a89da81f9966be69f88eb7b3a3a9bae7fa061";
  const bodyText = `muse-challenge=${token}`;
  const url = `https://mcp.nodewright.com/.well-known/muse-challenge/${token}`;
  await withNoFetch(async () => {
    const res = await handleMcpHttp(new Request(url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("location"), null);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    const body = await res.text();
    assert.equal(body, bodyText);
    assert.doesNotMatch(body, /<|\s/);
  });
  const head = await handleMcpHttp(new Request(url, { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("location"), null);
  assert.equal(head.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await head.text(), "");
  const limited = await handleMcpHttp(new Request(url), {
    rateLimit: { limiter: { async limit() { return { success: false }; } } },
  });
  assert.equal(limited.status, 200);
  assert.equal(limited.headers.get("location"), null);
  assert.equal(await limited.text(), bodyText);
});

test("GET /health is static JSON with a short public cache", async () => {
  assert.equal(HEALTH_PATH, "/health");
  await withNoFetch(async () => {
    const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/health"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("cache-control"), "public, max-age=60");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await res.json(), { status: "ok", name: "mcp-registry", version: pkg.version });
  });
  const head = await handleMcpHttp(new Request("https://mcp.nodewright.com/health", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const post = await handleMcpHttp(new Request("https://mcp.nodewright.com/health", { method: "POST" }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD, OPTIONS");
});

test("GET /health still counts against the rate limit", async () => {
  const keys = [];
  const limiter = {
    async limit({ key }) {
      keys.push(key);
      return { success: false };
    },
  };
  const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/health"), { rateLimit: { limiter } });
  assert.equal(res.status, 429);
  assert.equal(keys.length, 1);
});

test("MCP probes (initialize, tools/list) answer without a registry fetch", async () => {
  await withNoFetch(async () => {
    for (const msg of [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]) {
      const res = await handleMcpHttp(
        new Request("https://mcp.nodewright.com/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify(msg),
        }),
      );
      assert.equal(res.status, 200);
      assert.ok((await res.json()).result);
    }
  });
});
