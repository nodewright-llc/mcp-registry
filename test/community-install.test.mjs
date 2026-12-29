// Community-directory install links (name "nodewright-mcp-registry"), the
// independent non-affiliation sentence, llms-install.md, and the Glama listing
// link already published in the README.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import { landingHtml } from "../remote/landing.mjs";
import { supportHtml } from "../remote/site-pages.mjs";
import {
  GLAMA_LISTING_URL,
  HOSTED_MCP_URL,
  INDEPENDENT_DISCLAIMER,
  communityInstall,
} from "../remote/community-install.mjs";
import { renderAbout, renderNotFound, renderOverview } from "../status/src/pages.mjs";

const CURSOR =
  "cursor://anysphere.cursor-deeplink/mcp/install?name=nodewright-mcp-registry&config=eyJ1cmwiOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbS9tY3AifQ==";
const VSCODE =
  "vscode:mcp/install?%7B%22name%22%3A%22nodewright-mcp-registry%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.nodewright.com%2Fmcp%22%7D";
const CLAUDE = "claude mcp add --transport http nodewright-mcp-registry https://mcp.nodewright.com/mcp";
const JSON_CONFIG = '{"mcpServers":{"nodewright-mcp-registry":{"url":"https://mcp.nodewright.com/mcp"}}}';
// Text nodes escape quotes, so the rendered page source is not the raw JSON.
const JSON_CONFIG_HTML = JSON_CONFIG.replaceAll('"', "&quot;");
const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

function readRepo(name) {
  return readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
}

test("community install links use the package install name and the hosted endpoint", () => {
  const links = communityInstall();
  assert.equal(HOSTED_MCP_URL, "https://mcp.nodewright.com/mcp");
  assert.equal(links.cursor, CURSOR);
  assert.equal(links.vscode, VSCODE);
  assert.equal(links.claudeCode, CLAUDE);
  assert.equal(links.json, JSON_CONFIG);
  assert.deepEqual(JSON.parse(Buffer.from(new URL(links.cursor).searchParams.get("config"), "base64").toString("utf8")), {
    url: HOSTED_MCP_URL,
  });
  assert.deepEqual(JSON.parse(decodeURIComponent(links.vscode.slice("vscode:mcp/install?".length))), {
    name: "nodewright-mcp-registry",
    type: "http",
    url: HOSTED_MCP_URL,
  });
  assert.equal(
    INDEPENDENT_DISCLAIMER,
    "Independent project by NodeWright LLC. Not affiliated with the Model Context Protocol project, Anthropic, OpenAI, or GitHub.",
  );
  assert.equal(GLAMA_LISTING_URL, "https://glama.ai/mcp/servers/nodewright-llc/mcp-registry");
});

test("the landing page keeps the install strip, disclaimer, and Glama link", async () => {
  const html = landingHtml({ endpoint: HOSTED_MCP_URL, version: "0.0.0" });
  const installAt = html.indexOf('aria-label="Install NodeWright"');
  const h1At = html.indexOf("<h1>");
  const tryAt = html.indexOf('href="https://mcp.nodewright.com/status">Live MCP server status');
  assert.ok(h1At !== -1 && tryAt > h1At && installAt > tryAt);
  assert.ok(installAt < html.indexOf("<h2>"));
  assert.ok(html.includes(`href="${CURSOR.replaceAll("&", "&amp;")}"`));
  assert.ok(html.includes(`href="${VSCODE}"`));
  assert.ok(html.includes(CLAUDE));
  assert.ok(html.includes(JSON_CONFIG_HTML));
  assert.ok(html.includes(INDEPENDENT_DISCLAIMER));
  const footer = html.match(/<footer>([\s\S]*?)<\/footer>/);
  assert.ok(footer, "page has a footer");
  const glamaAnchors = footer[1].match(/<a\b[^>]*glama\.ai[^>]*>/g) ?? [];
  assert.deepEqual(glamaAnchors, [`<a href="${GLAMA_LISTING_URL}">`]);
  const webmcpScript = '<script src="/webmcp.js" defer></script>';
  assert.equal(html.split(webmcpScript).length - 1, 1, "one deferred same-origin WebMCP script");
  assert.doesNotMatch(html.replace(webmcpScript, ""), /<script/i);

  const res = await handleMcpHttp(new Request("https://mcp.nodewright.com/", { headers: { accept: BROWSER_ACCEPT } }));
  const served = await res.text();
  assert.ok(served.includes(INDEPENDENT_DISCLAIMER));
  assert.ok(served.includes(`href="${CURSOR.replaceAll("&", "&amp;")}"`));
  assert.ok(served.includes(`href="${GLAMA_LISTING_URL}"`));
});

test("the support page states the independent non-affiliation disclaimer", () => {
  const html = supportHtml();
  assert.match(html, /<h1>Support<\/h1>/);
  assert.ok(html.includes(INDEPENDENT_DISCLAIMER));
  assert.ok(html.indexOf(INDEPENDENT_DISCLAIMER) < html.indexOf("support@nodewright.com"));
  assert.doesNotMatch(html, /<script/i);
});

test("README leads with the same install links and disclaimer", () => {
  const readme = readRepo("README.md");
  const installAt = readme.indexOf("## Install");
  assert.ok(installAt !== -1);
  assert.ok(installAt < readme.indexOf("## Live MCP server status"));
  const top = readme.slice(0, readme.indexOf("## Live MCP server status"));
  assert.ok(top.includes(CURSOR));
  assert.ok(top.includes(VSCODE));
  assert.ok(top.includes(CLAUDE));
  assert.ok(top.includes(JSON_CONFIG));
  assert.ok(top.includes(INDEPENDENT_DISCLAIMER));
  assert.ok(top.includes(GLAMA_LISTING_URL));
});

test("llms-install.md documents the endpoint, zero auth, config, and a verification call", () => {
  const doc = readRepo("llms-install.md");
  assert.match(doc, /^# Install NodeWright Registry/);
  assert.ok(doc.includes(HOSTED_MCP_URL));
  assert.match(doc, /Streamable HTTP/);
  assert.match(doc, /Zero auth required/);
  assert.ok(doc.includes(JSON_CONFIG));
  assert.match(doc, /curl[\s\S]*POST https:\/\/mcp\.nodewright\.com\/mcp/);
  assert.match(doc, /"method":"initialize"/);
  assert.ok(doc.includes(INDEPENDENT_DISCLAIMER));
  assert.ok(doc.includes("io.modelcontextprotocol/skills"));
  assert.ok(doc.includes("skill://mcp-registry/SKILL.md"));
  assert.ok(doc.includes("skills/list"));
  assert.ok(doc.includes("skills/get"));
  assert.ok(doc.includes("resources/list"));
  assert.ok(doc.includes("resources/read"));
});

test("every status page has a compact install strip for the package install name", () => {
  const pages = [
    renderOverview({ servers: [], nowMs: Date.parse("2026-12-12T12:00:00Z") }).html,
    renderAbout().html,
    renderNotFound(),
  ];
  for (const html of pages) {
    const stripAt = html.indexOf('aria-label="Install NodeWright"');
    assert.ok(stripAt !== -1, "install strip present");
    assert.ok(stripAt < html.indexOf("<h1>"), "strip sits above the page heading");
    assert.ok(html.includes(`href="${CURSOR.replaceAll("&", "&amp;")}"`));
    assert.ok(html.includes(`href="${VSCODE}"`));
    assert.ok(html.includes(CLAUDE));
    assert.ok(html.includes(JSON_CONFIG_HTML));
  }
});
