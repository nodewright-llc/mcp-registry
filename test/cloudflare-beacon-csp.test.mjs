import assert from "node:assert/strict";
import test from "node:test";
import { claudeStartResponse } from "../remote/claude-start.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import { smitheryResponse } from "../remote/smithery-page.mjs";

const origin = "https://mcp.nodewright.com";
const script = "https://static.cloudflareinsights.com";
const connect = "https://cloudflareinsights.com";

for (const [path, respond, scripts, connections] of [
  ["/claude", claudeStartResponse, [script], [connect]],
  ["/smithery", smitheryResponse, ["'self'", script], [origin, connect]],
]) {
  test(`${path} CSP allows only the expected sources for each directive`, () => {
    const response = respond(new Request(origin + path));
    const csp = response.headers.get("content-security-policy");
    const directives = csp.split(";").map(part => part.trim().split(/\s+/));
    for (const token of directives.flat()) {
      assert.doesNotMatch(token, /^(?:https?:|\*)$/);
    }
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
  });
}

test("POST /favicon.ico still returns 404", async () => {
  const request = new Request(origin + "/favicon.ico", { method: "POST" });
  assert.equal((await handleMcpHttp(request)).status, 404);
});
