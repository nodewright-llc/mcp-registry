import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import test from "node:test";

import { TOOLS, UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";
import { MAX_REQUEST_BODY_BYTES, handleMcpHttp } from "../remote/http.mjs";
import { createNodeServer } from "../remote/node.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const ACCEPT_BOTH = "application/json, text/event-stream";

function named(name) {
  return {
    server: {
      name,
      version: "1.0.0",
      title: name,
      description: `${name} server`,
      packages: [],
      remotes: [],
      repository: { url: "https://example.com/repo", source: "github" },
    },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

// Answers like the registry: a case-insensitive substring match on the name.
// Only registry URLs reach it; the test client below uses node:http, not fetch.
function registryOf(names, seen = []) {
  return async (url) => {
    const parsed = new URL(String(url));
    if (parsed.origin === "https://mcp.nodewright.com") {
      return new Response("unavailable", { status: 503 });
    }
    assert.equal(parsed.origin, "https://registry.modelcontextprotocol.io");
    const search = parsed.searchParams.get("search");
    seen.push(search);
    const hits = names.filter((name) => name.toLowerCase().includes(search.toLowerCase()));
    return new Response(JSON.stringify({ servers: hits.map(named), metadata: { count: hits.length } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

let fetchQueue = Promise.resolve();

function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  fetchQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

const PAGERDUTY_NAMES = [
  "io.github.PagerDuty/pagerduty-mcp",
  "io.github.pagerdutyhq/pagerduty-lookalike",
  "com.pagerduty.evil/mcp",
  "io.github.someone/pagerduty-tools",
];

function post(body, headers = {}) {
  return handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT_BOTH, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};

function assertCors(response) {
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("access-control-allow-headers"), /MCP-Protocol-Version/);
  assert.match(response.headers.get("access-control-expose-headers"), /Mcp-Session-Id/);
}

async function rpcErrorOf(response, status, code) {
  assert.equal(response.status, status);
  assertCors(response);
  assert.match(response.headers.get("content-type"), /application\/json/);
  const body = await response.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.error.code, code);
  return body;
}

function payloadAfterLabel(text) {
  assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

// A real HTTP client on node:http, so mocking globalThis.fetch for the registry
// does not intercept the test's own requests to the local server.
function httpRequest(port, { method = "POST", path = "/mcp", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withNodeServer(fn, options) {
  const server = createNodeServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(server.address().port);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("remote initialize answers with the requested protocol and CORS headers", async () => {
  const response = await post(INITIALIZE);
  assert.equal(response.status, 200);
  assertCors(response);
  assert.equal(response.headers.get("mcp-protocol-version"), "2025-06-18");
  assert.equal(response.headers.get("mcp-session-id"), null);
  const body = await response.json();
  assert.equal(body.id, 1);
  assert.equal(body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(body.result.capabilities, {
    tools: {},
    resources: {},
    extensions: { "io.modelcontextprotocol/skills": {} },
  });
  assert.equal(body.result.serverInfo.name, "mcp-registry");
  assert.equal(body.result.serverInfo.version, pkg.version);
});

test("remote tools/list returns exactly the stdio server's tools", async () => {
  const response = await post({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, "list");
  assert.deepEqual(body.result.tools, JSON.parse(JSON.stringify(TOOLS)));
  assert.deepEqual(
    body.result.tools.map((tool) => tool.name),
    ["search_servers", "get_server", "list_server_versions", "list_servers", "check_server_health", "replace_smithery_url"],
  );
});

test("remote search_servers flags only the vendor's own namespace as official, same as stdio", async () => {
  await withMockFetch(registryOf(PAGERDUTY_NAMES), async () => {
    const args = { query: "pagerduty" };
    const response = await post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search_servers", arguments: args } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.id, 7);
    assert.equal(body.result.isError, false);
    const payload = payloadAfterLabel(body.result.content[0].text);
    const official = payload.servers.filter((server) => server.official).map((server) => server.name);
    assert.deepEqual(official, ["io.github.PagerDuty/pagerduty-mcp"]);
    assert.equal(payload.servers[0].name, "io.github.PagerDuty/pagerduty-mcp");
    assert.equal(payload.servers[0].publisher, "github.com/PagerDuty");
    for (const name of ["io.github.pagerdutyhq/pagerduty-lookalike", "com.pagerduty.evil/mcp", "io.github.someone/pagerduty-tools"]) {
      const found = payload.servers.find((server) => server.name === name);
      assert.ok(found, name);
      assert.equal(found.official, false, name);
    }
    assert.equal(payload.officialFor, "pagerduty");

    // Zero drift: the HTTP result is the same tool result the stdio server returns.
    const direct = await executeToolCall("search_servers", args);
    assert.deepEqual(body.result, direct.result);
  });
});

test("remote tool input errors and unknown tools and methods keep their JSON-RPC shape", async () => {
  let body = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_servers", arguments: { query: "ab" } } })).json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /at least 3 characters/);

  body = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_everything" } })).json();
  assert.equal(body.error.code, -32602);

  body = await (await post({ jsonrpc: "2.0", id: 3, method: "prompts/list" })).json();
  assert.equal(body.error.code, -32601);

  body = await (await post({ jsonrpc: "2.0", id: 4, method: "ping" })).json();
  assert.deepEqual(body.result, {});
});

test("remote notifications and client responses get 202 with no body", async () => {
  for (const message of [
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 9, result: {} },
  ]) {
    const response = await post(message);
    assert.equal(response.status, 202);
    assertCors(response);
    assert.equal(await response.text(), "");
  }
});

test("remote answers as one SSE event when the client accepts only text/event-stream", async () => {
  const response = await post(INITIALIZE, { accept: "text/event-stream" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /^event: message\ndata: /);
  assert.ok(text.endsWith("\n\n"));
  const data = JSON.parse(text.split("\n")[1].slice("data: ".length));
  assert.equal(data.result.serverInfo.name, "mcp-registry");
});

test("remote CORS preflight, GET info, and method and path errors", async () => {
  const preflight = await handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://claude.ai", "access-control-request-method": "POST" },
    }),
  );
  assert.equal(preflight.status, 204);
  assertCors(preflight);
  assert.match(preflight.headers.get("access-control-allow-methods"), /POST/);

  const info = await handleMcpHttp(new Request("https://mcp.example/"));
  assert.equal(info.status, 200);
  const infoBody = await info.json();
  assert.equal(infoBody.endpoint, "https://mcp.example/mcp");
  assert.equal(infoBody.version, pkg.version);

  const get = await handleMcpHttp(new Request("https://mcp.example/mcp", { headers: { accept: "text/event-stream" } }));
  await rpcErrorOf(get, 405, -32600);
  assert.equal(get.headers.get("allow"), "POST, OPTIONS");
  await rpcErrorOf(await handleMcpHttp(new Request("https://mcp.example/mcp", { method: "DELETE" })), 405, -32600);
  await rpcErrorOf(await handleMcpHttp(new Request("https://mcp.example/other", { method: "POST" })), 404, -32600);
});

test("remote rejects bad headers, bad JSON, batches, and invalid requests with 4xx", async () => {
  await rpcErrorOf(await post(INITIALIZE, { "content-type": "text/plain" }), 415, -32600);
  await rpcErrorOf(await post(INITIALIZE, { accept: "text/html" }), 406, -32600);
  await rpcErrorOf(await post(INITIALIZE, { "mcp-protocol-version": "1999-01-01" }), 400, -32600);
  await rpcErrorOf(await post("{not json"), 400, -32700);
  await rpcErrorOf(await post([INITIALIZE]), 400, -32600);
  await rpcErrorOf(await post({ id: 1, method: "initialize" }), 400, -32600);
  await rpcErrorOf(await post({ jsonrpc: "2.0", id: null, method: "ping" }), 400, -32600);
  await rpcErrorOf(await post({ jsonrpc: "2.0", id: { nested: true }, method: "ping" }), 400, -32600);
  await rpcErrorOf(await post("null"), 400, -32600);
  // A supported protocol header is fine.
  assert.equal((await post(INITIALIZE, { "mcp-protocol-version": "2025-06-18" })).status, 200);
});

test("remote rejects oversized bodies by declared length and by streamed size", async () => {
  const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(MAX_REQUEST_BODY_BYTES) } });
  await rpcErrorOf(await post(big), 413, -32600);

  // No Content-Length: the handler stops reading once the stream passes the cap.
  const encoder = new TextEncoder();
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > 100) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode("x".repeat(16_384)));
    },
  });
  const response = await handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
      body: stream,
      duplex: "half",
    }),
  );
  await rpcErrorOf(response, 413, -32600);
  assert.ok(pulls < 100, `read ${pulls} chunks`);
});

// A ping whose JSON body is exactly `bytes` bytes long.
function pingOfSize(bytes) {
  const head = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"';
  const tail = '"}}';
  const body = `${head}${"x".repeat(bytes - head.length - tail.length)}${tail}`;
  assert.equal(Buffer.byteLength(body), bytes);
  return body;
}

// The body as a stream with no Content-Length, so only the streamed-size check applies.
function streamedPost(bytes) {
  let offset = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + 16_384));
      offset += 16_384;
    },
  });
  return handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
      body: stream,
      duplex: "half",
    }),
  );
}

test("a body of exactly 65,536 bytes is read and 65,537 bytes is refused", async () => {
  assert.equal(MAX_REQUEST_BODY_BYTES, 65_536);
  const encoder = new TextEncoder();
  // Streamed, no Content-Length: the running byte count decides.
  const atCap = await streamedPost(encoder.encode(pingOfSize(65_536)));
  assert.equal(atCap.status, 200);
  assert.deepEqual((await atCap.json()).result, {});
  await rpcErrorOf(await streamedPost(encoder.encode(pingOfSize(65_537))), 413, -32600);

  // Over real HTTP with a Content-Length header: the declared length decides first.
  await withNodeServer(async (port) => {
    for (const [bytes, status] of [[65_536, 200], [65_537, 413]]) {
      const body = pingOfSize(bytes);
      const response = await httpRequest(port, {
        headers: { "content-type": "application/json", accept: ACCEPT_BOTH, "content-length": String(bytes) },
        body,
      });
      assert.equal(response.status, status, `${bytes} bytes`);
    }
  });
});

test("a body that is not valid UTF-8 is a parse error, and valid UTF-8 is read as is", async () => {
  // {"\xff"}: one byte that can never appear in UTF-8.
  const invalid = new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]);
  const body = await rpcErrorOf(await streamedPost(invalid), 400, -32700);
  assert.equal(body.id, null);
  assert.match(body.error.message, /not valid UTF-8/);
  // A lone continuation byte inside an otherwise valid request is refused too.
  const truncated = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"é"}}');
  const at = truncated.indexOf(0xc3);
  const broken = new Uint8Array([...truncated.slice(0, at), ...truncated.slice(at + 1)]);
  assert.match((await rpcErrorOf(await streamedPost(broken), 400, -32700)).error.message, /not valid UTF-8/);
  const ok = await streamedPost(truncated);
  assert.equal(ok.status, 200);
});

test("an unexpected error answers 500 with only Internal error, and is passed to onError", async () => {
  const secret = new Error("secret detail: /home/deploy/.env");
  const request = {
    url: "https://mcp.example/mcp",
    method: "POST",
    headers: {
      get() {
        throw secret;
      },
    },
  };
  const seen = [];
  const response = await handleMcpHttp(request, { onError: (err) => seen.push(err) });
  const body = await rpcErrorOf(response, 500, -32603);
  assert.deepEqual(body, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
  assert.deepEqual(seen, [secret]);

  // A logger that throws does not change the answer.
  const again = await handleMcpHttp(request, {
    onError() {
      throw new Error("logger broke");
    },
  });
  assert.equal((await rpcErrorOf(again, 500, -32603)).error.message, "Internal error");
});

test("the Node runner logs an unexpected error to stderr before answering 500", async () => {
  const lines = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).startsWith("mcp-registry: internal error:")) {
      lines.push(String(chunk));
      return true;
    }
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  try {
    // Response headers that cannot be copied make sendResponse throw inside the
    // runner before it writes anything.
    const originalForEach = Headers.prototype.forEach;
    Headers.prototype.forEach = () => {
      throw new Error("header copy failed");
    };
    try {
      await withNodeServer(async (port) => {
        const response = await httpRequest(port, {
          headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
          body: JSON.stringify(INITIALIZE),
        });
        assert.equal(response.status, 500);
        assert.deepEqual(JSON.parse(response.text).error, { code: -32603, message: "Internal error" });
      });
    } finally {
      Headers.prototype.forEach = originalForEach;
    }
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /header copy failed/);
});

test("a 504 also aborts the registry fetches still in flight, with no retries after it", async () => {
  const signals = [];
  let calls = 0;
  const mock = (url, init) =>
    new Promise((resolve, reject) => {
      calls += 1;
      signals.push(init.signal);
      const timer = setTimeout(() => resolve(new Response("{}", { status: 200 })), 300);
      init.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      });
    });
  await withMockFetch(mock, async () => {
    const response = await handleMcpHttp(
      new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_server", arguments: { name: "io.github.x/y" } } }),
      }),
      { deadlineMs: 50 },
    );
    await rpcErrorOf(response, 504, -32603);
    assert.equal(calls, 1);
    assert.equal(signals[0].aborted, true);
    // Wait past the slow mock and any retry backoff: nothing else is fetched.
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(calls, 1);
  });
});

test("remote answers 504 when a request runs past its deadline", async () => {
  await withMockFetch(
    () => new Promise((resolve) => setTimeout(() => resolve(new Response("{}", { status: 200 })), 300)),
    async () => {
      const response = await handleMcpHttp(
        new Request("https://mcp.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_server", arguments: { name: "io.github.x/y" } } }),
        }),
        { deadlineMs: 50 },
      );
      const body = await rpcErrorOf(response, 504, -32603);
      assert.equal(body.id, 5);
      assert.match(body.error.message, /Timed out after 50ms/);
      // Let the slow mock finish before fetch is restored.
      await new Promise((resolve) => setTimeout(resolve, 350));
    },
  );
});

test("end to end over HTTP: initialize, initialized, tools/list, and search_servers", async () => {
  await withMockFetch(registryOf(PAGERDUTY_NAMES), async () => {
    await withNodeServer(async (port) => {
      const headers = { "content-type": "application/json", accept: ACCEPT_BOTH };
      const init = await httpRequest(port, { headers, body: JSON.stringify(INITIALIZE) });
      assert.equal(init.status, 200);
      assert.equal(init.headers["access-control-allow-origin"], "*");
      assert.equal(init.headers["mcp-protocol-version"], "2025-06-18");
      const initBody = JSON.parse(init.text);
      assert.equal(initBody.result.serverInfo.version, pkg.version);

      const versioned = { ...headers, "mcp-protocol-version": "2025-06-18" };
      const initialized = await httpRequest(port, {
        headers: versioned,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(initialized.status, 202);
      assert.equal(initialized.text, "");

      const list = await httpRequest(port, { headers: versioned, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
      assert.equal(list.status, 200);
      assert.deepEqual(JSON.parse(list.text).result.tools.map((tool) => tool.name), ["search_servers", "get_server", "list_server_versions", "list_servers", "check_server_health", "replace_smithery_url"]);

      const call = await httpRequest(port, {
        headers: versioned,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_servers", arguments: { query: "PagerDuty MCP" } } }),
      });
      assert.equal(call.status, 200);
      const result = JSON.parse(call.text).result;
      assert.equal(result.isError, false);
      const payload = payloadAfterLabel(result.content[0].text);
      assert.equal(payload.servers[0].name, "io.github.PagerDuty/pagerduty-mcp");
      assert.equal(payload.servers[0].official, true);
      assert.equal(payload.servers.filter((server) => server.official).length, 1);

      const preflight = await httpRequest(port, {
        method: "OPTIONS",
        headers: { origin: "https://gemini.google.com", "access-control-request-method": "POST" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers["access-control-allow-origin"], "*");

      const big = await httpRequest(port, {
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", params: { pad: "x".repeat(MAX_REQUEST_BODY_BYTES * 2) } }),
      });
      assert.equal(big.status, 413);
      assert.equal(JSON.parse(big.text).error.code, -32600);

      const bad = await httpRequest(port, { headers, body: "{oops" });
      assert.equal(bad.status, 400);
      assert.equal(JSON.parse(bad.text).error.code, -32700);
    });
  });
});

test("worker config deploys the shared handler on the free plan only", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../remote/worker.mjs", import.meta.url), "utf8");
  assert.match(toml, /^main = "remote\/worker\.mjs"$/m);
  assert.match(toml, /^compatibility_flags = \["nodejs_compat"\]$/m);
  // No bindings that need a paid plan or extra setup. The free STATUS_WORKER
  // Service Binding is allowed: it is same-account Worker-to-Worker only.
  assert.doesNotMatch(toml, /\[\[?(kv_namespaces|d1_databases|durable_objects|r2_buckets|queues|routes)/);
  assert.match(toml, /^\[\[services\]\]$/m);
  assert.match(toml, /^binding = "STATUS_WORKER"$/m);
  assert.match(toml, /^service = "nodewright-mcp-status"$/m);
  assert.equal((toml.match(/^\[\[services\]\]$/gm) ?? []).length, 1);
  // No paid usage model and no [limits] block (cpu_ms needs a paid plan). The
  // free [[ratelimits]] binding is allowed.
  assert.doesNotMatch(toml, /usage_model|^\s*\[limits\]|cpu_ms/m);
  assert.match(worker, /from "\.\/http\.mjs"/);
  assert.match(worker, /setPackageVersion\(pkg\.version\)/);
  assert.match(worker, /env\?\.STATUS_WORKER\?\.fetch/);
  assert.match(worker, /statusFetch:/);
  // server.json lists the npm package over stdio and the one hosted remote.
  const serverJson = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  assert.deepEqual(serverJson.packages.map((p) => p.transport), [{ type: "stdio" }]);
  assert.deepEqual(serverJson.remotes, [{ type: "streamable-http", url: "https://mcp.nodewright.com/mcp" }]);
});
