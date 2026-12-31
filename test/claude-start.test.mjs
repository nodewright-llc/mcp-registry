import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { claudeStartResponse } from "../remote/claude-start.mjs";
import { handleMcpHttp } from "../remote/http.mjs";

const origin = "https://mcp.nodewright.com";
const request = (method = "GET", path = "/claude") => new Request(origin + path, { method });

test("Claude setup page includes connector, prompts, limits and status", async () => {
  const response = claudeStartResponse(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
  const html = await response.text();
  for (const text of [
    "Using this from Claude?",
    "https://mcp.nodewright.com/mcp",
    "https://claude.ai/directory/nodewright-mcp-registry",
    "https://mcp.nodewright.com/status",
    "Find the official Stripe MCP server and tell me who publishes it.",
    "What versions of com.stripe/mcp have been published?",
    "Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.",
    "free and read-only",
    "not a security check",
  ]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /[\u2013\u2014]|border-radius:\s*(999|50%)|<script/i);
});

test("Claude HEAD mirrors GET headers without a body", async () => {
  const head = claudeStartResponse(request("HEAD"));
  assert.equal(head.status, 200);
  assert.deepEqual([...head.headers], [...claudeStartResponse(request()).headers]);
  assert.equal(await head.text(), "");
});

test("Claude canonical redirect and allowed methods", () => {
  const redirect = claudeStartResponse(request("GET", "/claude/"));
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get("location"), origin + "/claude");
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const response = claudeStartResponse(request(method));
    assert.equal(response.status, method === "OPTIONS" ? 204 : 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD, OPTIONS");
  }
});

test("Worker checks Claude before MCP and leaves home unchanged", async () => {
  // The Worker uses a bundler-specific JSON import that Node cannot load directly.
  const source = readFileSync(new URL("../remote/worker.mjs", import.meta.url), "utf8");
  assert.match(source, /async fetch\([\s\S]*claudeStartResponse\(request\)[\s\S]*return handleMcpHttp\(/);
  const home = request("GET", "/");
  assert.equal(claudeStartResponse(home), undefined);
  assert.equal((await handleMcpHttp(home)).status, 200);
});
