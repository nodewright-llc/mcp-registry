import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import { TOOLS } from "../lib/core.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const ORIGIN = "https://mcp.nodewright.com";
const REPO = "https://github.com/nodewright-llc/mcp-registry";
const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const server = JSON.parse(read("server.json"));
const pkg = JSON.parse(read("package.json"));
const sqlite = await loadSqlite();

const STATUS_PATHS = new Set([
  "/status",
  "/status/pricing",
  "/status/about",
  "/status/map",
  "/sitemap.xml",
  "/sitemap-status.xml",
]);

function request(method = "GET") {
  return handleMcpHttp(new Request(ORIGIN + "/llms.txt", { method }));
}

async function content() {
  const response = await request();
  assert.equal(response.status, 200);
  return response.text();
}

function isStatusPath(path) {
  const config = read("status/wrangler.toml");
  const patterns = [...config.matchAll(/pattern\s*=\s*"mcp\.nodewright\.com([^"]+)"/g)].map((m) => m[1]);
  return patterns.some((p) => (p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path === p));
}

test("/llms.txt is served by the root HTTP handler with public caching and CORS", async () => {
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(isStatusPath("/llms.txt"), false);
});

test("/llms.txt contains the llms.txt format, required sections and read-only tools", async () => {
  const body = await content();
  const lines = body.split("\n");
  assert.equal(lines[0], "# " + server.title);
  assert.equal(lines[1], "");
  assert.equal(lines[2], "> " + server.description);
  assert.equal(lines.filter((line) => /^# /.test(line)).length, 1);

  const required = [
    "MCP endpoint",
    "Read-only tools",
    "Server status",
    "Discovery",
    "Source and policies",
  ];
  const sections = new Map(
    body.split(/^## /m).slice(1).map((part) => {
      const end = part.indexOf("\n");
      return [part.slice(0, end).trim(), part.slice(end + 1)];
    }),
  );
  for (const name of required) {
    assert.ok(sections.has(name), name + " section exists");
    const bullets = sections.get(name).split("\n").filter((line) => line.startsWith("- "));
    assert.ok(bullets.length > 0, name + " has links");
    for (const bullet of bullets) assert.match(bullet, /^- \[[^\]]+\]\(https:\/\/[^)]+\): .+/);
  }

  assert.equal(TOOLS.length, 6);
  for (const tool of TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    // The migration page awaits public copy approval before inclusion in llms.txt.
    if (tool.name === "replace_smithery_url") continue;
    assert.ok(sections.get("Read-only tools").includes("- [" + tool.name + "]("), tool.name);
  }

  for (const path of [
    "/",
    "/mcp",
    "/status",
    "/status/pricing",
    "/status/about",
    "/status/map",
    "/.well-known/ai-catalog.json",
    "/sitemap.xml",
    "/privacy",
    "/terms",
  ]) {
    assert.ok(body.includes("](" + ORIGIN + path + ")"), path);
  }
  assert.ok(body.includes("](" + REPO + ")"));
  assert.ok(body.includes("](" + REPO + "/blob/main/LICENSE)"));
  assert.ok(body.includes(pkg.license));
  assert.match(body, /streamable-http/);
  assert.doesNotMatch(body, /[\u2013\u2014]|AI-powered|security[ _-]?signals|SECURITY_SIGNALS/i);
});

test("every link in /llms.txt is an existing route or repository file", async () => {
  const body = await content();
  const links = [...body.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length > 0);
  // Catch bare URLs as well, so every URL in the document is checked.
  const urls = [...new Set([...links, ...(body.match(/https?:\/\/[^\s)]+/g) || [])])];

  const db = sqlite ? createFakeD1(sqlite) : null;
  for (const link of urls) {
    if (link === REPO) continue;
    if (link.startsWith(REPO + "/blob/main/")) {
      const [file, anchor] = link.slice((REPO + "/blob/main/").length).split("#");
      const source = read(file);
      if (anchor) {
        const headings = [...source.matchAll(/^#+ (.+)$/gm)].map((m) =>
          m[1].trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"),
        );
        assert.ok(headings.includes(anchor), link);
      }
      continue;
    }

    const url = new URL(link);
    assert.equal(url.origin, ORIGIN, "unknown link: " + link);
    assert.equal(url.search, "", link);
    assert.equal(url.hash, "", link);

    if (isStatusPath(url.pathname)) {
      assert.ok(STATUS_PATHS.has(url.pathname), "unknown status route: " + link);
      if (db) {
        const response = await handleStatusRequest(new Request(link), { STATUS_DB: db }, null, {
          now: () => Date.parse("2026-12-28T12:00:00Z"),
          cache: null,
        });
        assert.equal(response.status, 200, link);
      } else if (url.pathname !== "/status") {
        assert.ok(read("status/src/routes.mjs").includes('path === "' + url.pathname + '"'), link);
      }
      continue;
    }

    if (url.pathname === "/mcp") {
      const response = await handleMcpHttp(
        new Request(link, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      assert.equal(response.status, 200, link);
      const result = await response.json();
      assert.deepEqual(result.result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
      continue;
    }

    assert.ok(
      ["/", "/.well-known/ai-catalog.json", "/privacy", "/terms"].includes(url.pathname),
      "unknown route: " + link,
    );
    const response = await handleMcpHttp(new Request(link, { headers: { Accept: "text/html" } }));
    assert.equal(response.status, 200, link);
  }
});

test("/llms.txt supports HEAD and CORS preflight and rejects writes", async () => {
  const get = await request();
  const head = await request("HEAD");
  assert.equal(head.status, 200);
  for (const header of ["content-type", "cache-control", "access-control-allow-origin"]) {
    assert.equal(head.headers.get(header), get.headers.get(header));
  }
  assert.equal(await head.text(), "");

  const options = await request("OPTIONS");
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");

  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await request(method);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD, OPTIONS");
  }
});

test("/llms.txt describes search queries consistently with the privacy page", async () => {
  const body = await content();
  assert.doesNotMatch(body, /Search query text is not stored/i);
  assert.ok(body.includes("New analytics records do not store search query text, but older analytics records may still include a masked search string until they expire. Search queries are sent to the official MCP Registry. Each search cache entry can be reused for up to about 10 minutes. Results built from cached registry data can be reused for up to about 20 minutes after that data was fetched. The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text."));
});

test("/llms.txt rate limit matches MCP_RATE_LIMITER in wrangler.toml", async () => {
  const body = await content();
  const limiters = read("wrangler.toml").split(/^\s*\[\[ratelimits\]\]\s*$/m).slice(1);
  const general = limiters
    .map((block) => block.split(/^\s*\[\[(?!ratelimits)/m)[0])
    .filter((block) => /^\s*name\s*=\s*"MCP_RATE_LIMITER"\s*$/m.test(block));
  assert.equal(general.length, 1);
  const simple = general[0].split(/^\s*\[ratelimits\.simple\]\s*$/m)[1];
  assert.ok(simple, "MCP_RATE_LIMITER has a simple rate limit");
  const limit = simple.match(/^\s*limit\s*=\s*(\d+)\s*$/m);
  const period = simple.match(/^\s*period\s*=\s*(\d+)\s*$/m);
  assert.ok(limit && period);
  assert.equal(Number(period[1]), 60);

  const published = body.match(/Rate limit: (\d+) requests per minute per client IP\./);
  assert.ok(published, "published rate limit");
  assert.equal(Number(published[1]), Number(limit[1]));
});
