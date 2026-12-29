import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import { TOOLS, setPackageVersion } from "../lib/core.mjs";

const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const URL_UNDER_TEST = "https://mcp.nodewright.com/.well-known/ai-catalog.json";

setPackageVersion(pkg.version);

function request(method = "GET") {
  return handleMcpHttp(new Request(URL_UNDER_TEST, { method }));
}

test("AI catalog returns JSON with the required fields and public server details", async () => {
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "public, max-age=3600");

  const body = await response.text();
  const catalog = JSON.parse(body);
  assert.equal(catalog.specVersion, "1.0");
  assert.ok(Array.isArray(catalog.entries));
  assert.equal(catalog.entries.length, 1);
  assert.equal(catalog.host.displayName, pkg.author);

  const entry = catalog.entries[0];
  assert.equal(entry.identifier, "urn:air:nodewright.com:mcp:mcp-registry");
  assert.equal(entry.type, "application/mcp-server-card+json");
  assert.equal("url" in entry, false);
  assert.ok(entry.data);

  const card = entry.data;
  assert.equal(card.$schema, "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json");
  for (const field of ["name", "title", "description", "version", "repository", "websiteUrl", "icons"]) {
    assert.deepEqual(card[field], server[field], field);
  }
  assert.ok(card.description.length >= 1 && card.description.length <= 100);
  assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.deepEqual(
    card.remotes.map(({ type, url }) => ({ type, url })),
    server.remotes,
  );
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, [
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    "2025-11-25",
  ]);

  const metadata = entry.extensions["https://ai-catalog.org/extensions/metadata"];
  assert.equal(metadata.license, pkg.license);
  assert.deepEqual(
    metadata.tools,
    TOOLS.map(({ name, annotations }) => ({ name, annotations: { readOnlyHint: annotations.readOnlyHint } })),
  );
  for (const tool of metadata.tools) assert.equal(tool.annotations.readOnlyHint, true);
  assert.doesNotMatch(body, /[\w.+-]+@[\w-]+\.[\w.-]+/);
});

test("AI catalog supports HEAD and CORS preflight and rejects writes", async () => {
  const get = await request();
  const head = await request("HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "application/json");
  assert.equal(head.headers.get("access-control-allow-origin"), "*");
  assert.equal(head.headers.get("cache-control"), get.headers.get("cache-control"));
  assert.equal(await head.text(), "");

  const options = await request("OPTIONS");
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  assert.match(options.headers.get("access-control-allow-methods"), /GET/);

  const post = await request("POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD, OPTIONS");
});
