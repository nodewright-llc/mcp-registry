// Which hosts the status checker's OAuth discovery may contact. No network:
// fetch is mocked. All names are made up.

import assert from "node:assert/strict";
import test from "node:test";

import { checkOAuthDiscovery } from "../status/src/oauth.mjs";

const REMOTE = "https://mcp.example.com/mcp";
const OWN_METADATA = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";

async function discover(remoteUrl, metadataUrl, handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), redirect: init.redirect });
    return handler(String(url));
  };
  try {
    const result = await checkOAuthDiscovery(remoteUrl, { wwwAuthenticate: `Bearer resource_metadata="${metadataUrl}"` });
    return { result, calls, urls: calls.map((call) => call.url) };
  } finally {
    globalThis.fetch = original;
  }
}

const notFound = () => new Response(null, { status: 404 });
const resourceDoc = (servers) => Response.json({ resource: REMOTE, authorization_servers: servers });
const authDoc = (origin) => Response.json({
  issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
});

test("an off-site resource_metadata URL is never fetched; the remote's own well-known URL is", async () => {
  const cases = [
    [REMOTE, "https://victim.example.net/meta"],
    [REMOTE, "https://mcp.example.com.attacker.example/meta"],
    [REMOTE, "https://notexample.com/meta"],
    // Different owners under a shared or country suffix.
    ["https://one.workers.dev/mcp", "https://two.workers.dev/meta"],
    ["https://one-uc.a.run.app/mcp", "https://two-uc.a.run.app/meta"],
    ["https://mcp.one.co.uk/mcp", "https://mcp.two.co.uk/meta"],
    ["https://93.184.216.34/mcp", "https://93.185.216.34/meta"],
  ];
  for (const [remote, metadata] of cases) {
    const { result, urls } = await discover(remote, metadata, notFound);
    assert.equal(urls.includes(metadata), false, metadata);
    assert.equal(urls[0], `${new URL(remote).origin}/.well-known/oauth-protected-resource/mcp`);
    assert.ok(urls.every((url) => new URL(url).host === new URL(remote).host), metadata);
    assert.equal(result.broken, false, "an ignored URL alone is not a broken config");
  }
});

test("same-origin and same-site resource_metadata URLs are still used", async () => {
  const cases = [
    [REMOTE, "https://mcp.example.com/custom/meta"],
    [REMOTE, "https://api.example.com/meta"],
    [REMOTE, "https://example.com/meta"],
    ["https://mcp.one.co.uk/mcp", "https://auth.one.co.uk/meta"],
    ["https://one.workers.dev/mcp", "https://one.workers.dev/meta"],
  ];
  for (const [remote, metadata] of cases) {
    const { urls } = await discover(remote, metadata, notFound);
    assert.equal(urls[0], metadata);
  }
});

test("private, http, and credentialed resource_metadata URLs are not fetched", async () => {
  for (const metadata of ["https://127.0.0.1/meta", "https://[::1]/meta", "http://mcp.example.com/meta", "https://u:p@mcp.example.com/meta"]) {
    const { urls } = await discover(REMOTE, metadata, notFound);
    assert.equal(urls[0], OWN_METADATA, metadata);
    assert.equal(urls.includes(metadata), false);
  }
});

test("a public authorization server on another host is allowed, and only the first is followed", async () => {
  const { result, urls } = await discover(REMOTE, OWN_METADATA, (url) =>
    url === OWN_METADATA
      ? resourceDoc(["https://login.example.net", "https://second.example.org", "https://third.example.org"])
      : authDoc("https://login.example.net"));
  assert.equal(result.valid, true);
  assert.deepEqual(urls, [OWN_METADATA, "https://login.example.net/.well-known/oauth-authorization-server"]);
});

test("a private or non-https authorization server is refused without a request to it", async () => {
  for (const server of ["https://10.0.0.5", "https://169.254.169.254", "https://auth.internal", "http://login.example.net", "https://login.example.net:9000"]) {
    const { result, urls } = await discover(REMOTE, OWN_METADATA, () => resourceDoc([server]));
    assert.equal(result.broken, true, server);
    assert.deepEqual(urls, [OWN_METADATA], server);
  }
});

test("redirects from either metadata URL are not followed", async () => {
  const redirect = () => new Response(null, { status: 302, headers: { location: "https://victim.example.net/" } });
  const first = await discover(REMOTE, OWN_METADATA, redirect);
  assert.deepEqual(first.urls, [OWN_METADATA]);
  const second = await discover(REMOTE, OWN_METADATA, (url) =>
    url === OWN_METADATA ? resourceDoc(["https://login.example.net"]) : redirect());
  assert.equal(second.calls.length, 2);
  assert.ok([...first.calls, ...second.calls].every((call) => call.redirect === "manual"));
});
