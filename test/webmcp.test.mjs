import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

import { handleMcpHttp } from "../remote/http.mjs";
import { WEBMCP_JS, WEBMCP_ORIGIN_TRIAL } from "../remote/webmcp.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { slugify } from "../status/src/slug.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const ORIGIN = "https://mcp.nodewright.com";

function mcp(text, isError = false) {
  return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } });
}

async function browser({ legacy = true, modern = false, respond } = {}) {
  const oldTools = new Map();
  const newTools = new Map();
  const calls = [];
  const encoded = [];
  const document = legacy ? { modelContext: { async registerTool(t) { oldTools.set(t.name, t); } } } : {};
  const window = modern ? { toolManager: { async registerTool(t) { newTools.set(t.name, t); } } } : {};
  const fetch = async (path, init) => {
    calls.push({ path, init, body: init.body ? JSON.parse(init.body) : null });
    if (respond) return respond(path, init, calls);
    if (path === "/mcp") return mcp("registry result");
    return Response.json({ name: "com.example/bluebird", state: "up" });
  };
  const context = { document, window, fetch, encodeURIComponent: (value) => { encoded.push(value); return encodeURIComponent(value); }, Set, Promise, Error, JSON, Object, Array };
  vm.runInNewContext(WEBMCP_JS, context);
  await new Promise((resolve) => setImmediate(resolve));
  return { oldTools, newTools, calls, encoded };
}

test("home and status serve the WebMCP script; legal pages stay unchanged", async () => {
  const home = await handleMcpHttp(new Request(ORIGIN + "/", { headers: { Accept: "text/html" } }));
  assert.match(await home.text(), /<script src="\/webmcp\.js" defer><\/script>/);

  const a = await handleMcpHttp(new Request(ORIGIN + "/webmcp.js"));
  const b = await handleStatusRequest(new Request(ORIGIN + "/status/webmcp.js"), {}, undefined, { cache: null });
  for (const r of [a, b]) {
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/javascript/);
    assert.equal(await r.text(), WEBMCP_JS);
  }
  const head = await handleMcpHttp(new Request(ORIGIN + "/webmcp.js", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const post = await handleMcpHttp(new Request(ORIGIN + "/webmcp.js", { method: "POST" }));
  assert.equal(post.status, 405);

  for (const path of ["/terms", "/privacy", "/support"]) {
    const page = await handleMcpHttp(new Request(ORIGIN + path, { headers: { Accept: "text/html" } }));
    assert.doesNotMatch(await page.text(), /webmcp/i);
  }
  const pricing = await handleStatusRequest(new Request(ORIGIN + "/status/pricing"), {}, undefined, { cache: null });
  assert.doesNotMatch(await pricing.text(), /webmcp/i);
});

test("status overview loads the same-origin script without changing its CSP", { skip }, async () => {
  const r = await handleStatusRequest(new Request(ORIGIN + "/status"), { STATUS_DB: createFakeD1(sqlite) }, undefined, { cache: null });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<script src="\/status\/webmcp\.js" defer><\/script>/);
  assert.match(r.headers.get("content-security-policy"), /script-src 'self' https:\/\/static\.cloudflareinsights\.com;/);
});

test("unsupported browsers make no requests", async () => {
  const b = await browser({ legacy: false });
  assert.equal(b.calls.length, 0);
  assert.equal(b.oldTools.size + b.newTools.size, 0);
});

test("exactly three read-only tools register and call only public read endpoints", async () => {
  const b = await browser();
  assert.equal(b.calls.length, 0);
  assert.deepEqual([...b.oldTools.keys()], ["search_servers", "get_server_status", "get_server_details"]);
  for (const t of b.oldTools.values()) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.untrustedContentHint, true);
    assert.equal(t.annotations.consequentialHint, false);
    assert.equal(t.inputSchema.additionalProperties, false);
  }

  const controller = new AbortController();
  assert.equal(await b.oldTools.get("search_servers").execute({ query: " bluebird ", limit: 3 }, { signal: controller.signal }), "registry result");
  assert.equal(await b.oldTools.get("get_server_details").execute({ name: "com.example/bluebird", version: "1.0.0" }), "registry result");
  const status = JSON.parse(await b.oldTools.get("get_server_status").execute({ name: "com.example/bluebird" }));
  assert.equal(status.state, "up");

  assert.deepEqual(b.calls.map((c) => [c.init.method, c.path]), [
    ["POST", "/mcp"],
    ["POST", "/mcp"],
    ["GET", "/status/api/com-example--bluebird.json"],
  ]);
  assert.deepEqual(b.calls[0].body.params, { name: "search_servers", arguments: { query: "bluebird", limit: 3 } });
  assert.deepEqual(b.calls[1].body.params, { name: "get_server", arguments: { name: "com.example/bluebird", version: "1.0.0" } });
  for (const c of b.calls) {
    assert.equal(c.init.credentials, "omit");
    if (c.body) assert.equal(c.body.method, "tools/call");
  }
  assert.equal(b.calls[0].init.signal, controller.signal);
});

test("status lookup uses the status worker's slug rules and resolves collisions", async () => {
  const names = ["io.github.Owner/Blue_Bird", "com.example/map", "../outside", "com.example/-"];
  for (const name of names.slice(0, 2)) {
    const b = await browser({ respond: () => Response.json({ name, state: "up" }) });
    await b.oldTools.get("get_server_status").execute({ name });
    assert.equal(b.calls[0].path, "/status/api/" + slugify(name) + ".json");
  }

  const b = await browser({
    respond(path) {
      if (path === "/status/api/com-example--bluebird.json") return Response.json({ name: "com-example/bluebird", state: "down" });
      if (path.startsWith("/status/api/summary.json")) return Response.json({ servers: [{ name: "com.example/bluebird", slug: "com-example--bluebird-2" }], nextPage: null });
      if (path === "/status/api/com-example--bluebird-2.json") return Response.json({ name: "com.example/bluebird", state: "up" });
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  const result = JSON.parse(await b.oldTools.get("get_server_status").execute({ name: "com.example/bluebird" }));
  assert.equal(result.name, "com.example/bluebird");
  assert.equal(result.state, "up");

  const missing = await browser({ respond: () => Response.json({ error: "not_found" }, { status: 404 }) });
  await assert.rejects(missing.oldTools.get("get_server_status").execute({ name: "../../outside" }), /No public status found/);
  for (const c of missing.calls) assert.match(c.path, /^\/status\/api\//);
});

test("invalid input is rejected before fetching and endpoint errors are reported", async () => {
  const b = await browser();
  await assert.rejects(b.oldTools.get("search_servers").execute({ query: "ab" }), /invalid length/);
  await assert.rejects(b.oldTools.get("search_servers").execute({ query: "  a " }), /3 to 100/);
  await assert.rejects(b.oldTools.get("search_servers").execute({ limit: 21 }), /whole number/);
  await assert.rejects(b.oldTools.get("search_servers").execute({ url: "https://example.com" }), /Unknown input/);
  await assert.rejects(b.oldTools.get("get_server_details").execute({}), /name is required/);
  await assert.rejects(b.oldTools.get("get_server_status").execute([]), /must be an object/);
  assert.equal(b.calls.length, 0);

  const toolError = await browser({ respond: () => mcp("Server not found", true) });
  await assert.rejects(toolError.oldTools.get("get_server_details").execute({ name: "com.example/missing" }), /Server not found/);
  const limited = await browser({ respond: () => new Response("", { status: 429, headers: { "Retry-After": "30" } }) });
  await assert.rejects(limited.oldTools.get("search_servers").execute({}), /30 seconds/);
  const unavailable = await browser({ respond: () => new Response("", { status: 503 }) });
  await assert.rejects(unavailable.oldTools.get("get_server_status").execute({ name: "com.example/bluebird" }), /HTTP 503/);
});

test("the newer window.toolManager API gets the same three read-only tools", async () => {
  const b = await browser({ legacy: false, modern: true });
  assert.deepEqual([...b.newTools.keys()], ["search_servers", "get_server_status", "get_server_details"]);
  for (const t of b.newTools.values()) {
    assert.equal(t.naturalLanguageProperties.annotations.effectHint, "none");
    assert.equal(t.naturalLanguageProperties.annotations.outputTrustHint, "untrusted");
    assert.deepEqual(JSON.parse(JSON.stringify(t.naturalLanguageProperties.outputSchema)), { type: "string" });
  }
  assert.equal(await b.newTools.get("get_server_details").execute({ name: "com.example/bluebird" }), "registry result");
});


test("WebMCP script stays independent of Worker bundler helpers", () => {
  const source = readFileSync(new URL("../remote/webmcp.mjs", import.meta.url), "utf8");
  // Wrangler keeps function names by default and injects helpers into functions.
  assert.ok(source.includes("const WEBMCP_JS = " + String.fromCharCode(96) + "(function webmcpClient() {"));
  assert.ok(!source.includes("webmcpClient.toString"));
  assert.doesNotMatch(WEBMCP_JS, /__name\(/);
});

test("home and status HTML responses carry the Chrome origin trial token", { skip }, async () => {
  const decoded = Buffer.from(WEBMCP_ORIGIN_TRIAL, "base64").toString("latin1");
  const payload = JSON.parse(decoded.slice(decoded.indexOf('{"origin"')));
  assert.equal(payload.origin, "https://mcp.nodewright.com:443");
  assert.equal(payload.feature, "WebMCP");

  const env = { STATUS_DB: createFakeD1(sqlite) };
  for (const method of ["GET", "HEAD"]) {
    const home = await handleMcpHttp(new Request(ORIGIN + "/", { method, headers: { Accept: "text/html" } }));
    const status = await handleStatusRequest(new Request(ORIGIN + "/status", { method }), env, undefined, { cache: null });
    for (const r of [home, status]) {
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /text\/html/);
      assert.equal(r.headers.get("origin-trial"), WEBMCP_ORIGIN_TRIAL);
    }
  }

  const others = [
    await handleMcpHttp(new Request(ORIGIN + "/", { headers: { Accept: "application/json" } })),
    await handleMcpHttp(new Request(ORIGIN + "/webmcp.js")),
    await handleMcpHttp(new Request(ORIGIN + "/terms")),
    await handleStatusRequest(new Request(ORIGIN + "/status/pricing"), env, undefined, { cache: null }),
    await handleStatusRequest(new Request(ORIGIN + "/status/webmcp.js"), env, undefined, { cache: null }),
  ];
  for (const r of others) assert.equal(r.headers.get("origin-trial"), null);
});

test("status lookup fetches a long suffixed slug unchanged", async () => {
  const base = "bluebird-" + "a".repeat(191);
  const longSlug = base + "-2";
  assert.equal(base.length, 200);
  assert.equal(longSlug.length, 202);
  const b = await browser({
    respond(path) {
      if (path === "/status/api/" + base + ".json") return Response.json({ name: "first/owner", slug: base });
      if (path === "/status/api/" + longSlug + ".json") return Response.json({ name: "second/owner", slug: longSlug });
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  const result = JSON.parse(await b.oldTools.get("get_server_status").execute({ name: longSlug }));
  assert.equal(result.name, "second/owner");
  assert.deepEqual(b.calls.map((c) => c.path), ["/status/api/" + longSlug + ".json"]);
});

test("status lookup encodes path segments and keeps special characters inside /status/api/", async () => {
  const inputs = [
    "../../health",
    "..",
    "bluebird/../../terms",
    "bluebird/other",
    "bluebird?next=https://example.com",
    "bluebird#fragment",
    "bluebird%2f..%2fhealth",
    "https://example.com/outside",
    "bluebird\\..\\terms",
  ];
  for (const name of inputs) {
    const b = await browser({
      respond(path) {
        if (path.startsWith("/status/api/summary.json")) {
          return Response.json({ servers: [{ name, slug: "bluebird-2" }], nextPage: null });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    await assert.rejects(b.oldTools.get("get_server_status").execute({ name }), /No public status found/);
    const detailCalls = b.calls.filter((c) => !c.path.startsWith("/status/api/summary.json"));
    assert.ok(detailCalls.length >= 1, name);
    assert.equal(detailCalls[detailCalls.length - 1].path, "/status/api/bluebird-2.json", name);
    for (const c of b.calls) {
      assert.equal(c.init.method, "GET");
      assert.ok(c.path.startsWith("/status/api/"), c.path);
      const url = new URL(c.path, ORIGIN);
      assert.equal(url.origin, ORIGIN);
      assert.ok(url.pathname.startsWith("/status/api/"), c.path);
      assert.equal(url.hash, "");
      if (!c.path.startsWith("/status/api/summary.json")) {
        assert.equal(url.search, "");
        assert.match(c.path, /^\/status\/api\/[a-z0-9][a-z0-9-]*\.json$/);
      }
    }
    // Both generated and summary-provided slugs must pass through URL encoding.
    assert.deepEqual(
      b.encoded.map((value) => "/status/api/" + encodeURIComponent(value) + ".json"),
      detailCalls.map((c) => c.path),
      name,
    );
  }

  const direct = await browser({ respond: () => Response.json({ name: "com.example/bluebird" }) });
  await direct.oldTools.get("get_server_status").execute({ name: "com-example--bluebird" });
  assert.deepEqual(direct.encoded, ["com-example--bluebird"]);
});

test("status lookup rejects a slugified input that resolves to a different server", async () => {
  for (const name of ["\u9ce5", "COM.EXAMPLE/other", "Blue Bird"]) {
    const b = await browser({
      respond(path) {
        if (path.startsWith("/status/api/summary.json")) return Response.json({ servers: [], nextPage: null });
        return Response.json({ name: "com.example/other-server", state: "up" });
      },
    });
    await assert.rejects(
      b.oldTools.get("get_server_status").execute({ name }),
      (err) => err.message.startsWith("No public status found for " + name + "."),
    );
  }

  const exact = await browser({ respond: () => Response.json({ name: "Blue Bird", state: "up" }) });
  const result = JSON.parse(await exact.oldTools.get("get_server_status").execute({ name: "Blue Bird" }));
  assert.equal(result.name, "Blue Bird");
});
