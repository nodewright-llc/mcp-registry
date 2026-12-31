import assert from "node:assert/strict";
import test from "node:test";
import { claudeStartResponse } from "../remote/claude-start.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import { smitheryResponse } from "../remote/smithery-page.mjs";

const origin = "https://mcp.nodewright.com";
const script = "https://static.cloudflareinsights.com/beacon.min.js/";
const rum = "https://mcp.nodewright.com/cdn-cgi/rum";

for (const [path, respond, scripts, connections] of [
  ["/claude", claudeStartResponse, [script], [rum]],
  ["/smithery", smitheryResponse, ["'self'"], [origin]],
]) {
  test(`${path} CSP allows only the expected sources for each directive`, () => {
    const response = respond(new Request(origin + path));
    const csp = response.headers.get("content-security-policy");
    const directives = csp.split(";").map(part => part.trim().split(/\s+/));
    const connectDirectives = directives.filter(([name]) => name === "connect-src");
    assert.deepEqual(connectDirectives, [["connect-src", ...connections]]);
    for (const token of directives.flat()) {
      assert.equal(token.includes("*"), false, token);
      assert.doesNotMatch(token, /^[a-z][a-z0-9+.-]*:$/i);
    }
    if (path === "/smithery") assert.doesNotMatch(csp, /cloudflareinsights/i);
    assert.deepEqual(directives, [
      ["default-src", "'none'"],
      ["script-src", ...scripts],
      ["style-src", "'unsafe-inline'"],
      ["connect-src", ...connections],
      ["frame-ancestors", "'none'"],
      ["base-uri", "'none'"],
      ["form-action", "'none'"],
    ]);
  });
}

for (const method of ["GET", "HEAD"]) {
  test(`${method} /favicon.ico returns 204 after rate limiting`, async () => {
    const request = new Request(origin + "/favicon.ico", { method });
    const rateLimit = { limiter: { limit: async () => ({ success: false }) } };
    assert.equal((await handleMcpHttp(request, { rateLimit })).status, 429);
    const response = await handleMcpHttp(request);
    assert.equal(response.status, 204);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
  });
}

test("POST /favicon.ico still returns 404", async () => {
  const request = new Request(origin + "/favicon.ico", { method: "POST" });
  assert.equal((await handleMcpHttp(request)).status, 404);
});
