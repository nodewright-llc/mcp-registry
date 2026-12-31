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
  assert.equal(
    response.headers.get("content-security-policy"),
    "default-src 'none'; script-src https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src https://cloudflareinsights.com https://mcp.nodewright.com/cdn-cgi/rum; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const html = await response.text();
  for (const text of [
    "Using this from Claude?",
    "https://mcp.nodewright.com/mcp",
    "https://claude.ai/directory/nodewright-mcp-registry",
    "https://mcp.nodewright.com/status",
    "Find the official Stripe MCP server and tell me who publishes it.",
    "What versions of com.stripe/mcp have been published?",
    "Check whether io.github.PagerDuty/pagerduty-mcp is reachable and whether it requires a sign-in.",
    "The registry is free and read-only. Checks can be wrong, and this is not a security check.",
    "In Claude, open Connectors, choose Add custom connector, then paste this URL:",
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
  for (const method of ["GET", "HEAD"]) {
    const withQuery = claudeStartResponse(request(method, "/claude/?from=claude&tag=a%2Fb&tag=two"));
    assert.equal(withQuery.status, 301);
    assert.equal(withQuery.headers.get("location"), origin + "/claude?from=claude&tag=a%2Fb&tag=two");
  }
  for (const path of ["/claude", "/claude/?from=claude"]) {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const response = claudeStartResponse(request(method, path));
      assert.equal(response.status, method === "OPTIONS" ? 204 : 405, method + " " + path);
      assert.equal(response.headers.get("allow"), "GET, HEAD, OPTIONS");
      assert.equal(response.headers.get("location"), null);
    }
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

test("Claude connector instructions drop the old Settings path", async () => {
  const files = ["remote/claude-start.mjs", "remote/landing.mjs", "README.md"];
  for (const file of files) {
    const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /Settings\s*(?:>|&gt;|&#62;|→)\s*Connectors/i, file);
    assert.ok(source.includes("In Claude, open Connectors, choose Add custom connector, then paste this URL:"), file);
  }
});
