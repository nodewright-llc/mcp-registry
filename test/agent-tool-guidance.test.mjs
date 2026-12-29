import assert from "node:assert/strict";
import test from "node:test";
import { TOOLS, executeToolCall } from "../lib/core.mjs";
import { handleMcpHttp } from "../remote/http.mjs";

const tool = (name) => TOOLS.find((item) => item.name === name);

function mockRegistry(t, mode = "missing") {
  t.mock.method(globalThis, "fetch", async () => {
    if (mode === "broken") return new Response("unavailable", { status: 500 });
    return Response.json({ detail: "Server not found" }, { status: 404 });
  });
}

test("tool descriptions explain how to find servers and continue", () => {
  assert.match(tool("search_servers").description, /nextCursor/);
  assert.match(tool("search_servers").inputSchema.properties.query.description, /list_servers/);
  for (const name of ["get_server", "list_server_versions"]) {
    assert.doesNotMatch(tool(name).description, /McpServerRelease/);
  }
  assert.match(tool("get_server").description, /search_servers/);
  assert.match(tool("list_server_versions").description, /If truncated is true/);
  for (const item of TOOLS) {
    assert.equal(item.annotations.readOnlyHint, true, item.name);
    assert.equal(item.annotations.destructiveHint, false, item.name);
    assert.equal(item.annotations.idempotentHint, true, item.name);
  }
});

test("failed lookups without suggestions say how to find the server", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/servers")) return Response.json({ servers: [], metadata: {} });
    return Response.json({ detail: "Server not found" }, { status: 404 });
  });
  for (const name of ["get_server", "list_server_versions", "check_server_health"]) {
    for (const value of ["ab", "com.example/absent"]) {
      const { result } = await executeToolCall(name, { name: value });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Server not found: .*Use search_servers or list_servers/);
    }
  }
});

test("invalid cursors, versions, and tool names give a next step", async (t) => {
  mockRegistry(t);
  for (const [name, args] of [
    ["search_servers", { query: "star kit", cursor: "ranked:bad" }],
    ["search_servers", { query: "star kit", cursor: "seen:bad" }],
    ["list_servers", { cursor: 12 }],
  ]) {
    const { result } = await executeToolCall(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /omit cursor to start over/);
  }
  const version = await executeToolCall("get_server", { name: "com.example/star-kit", version: " " });
  assert.equal(version.result.isError, true);
  assert.match(version.result.content[0].text, /Omit version/);
  const unknown = await executeToolCall("unknown", {});
  assert.equal(unknown.error.code, -32602);
  for (const item of TOOLS) assert.ok(unknown.error.message.includes(item.name));
});

async function http(body) {
  const response = await handleMcpHttp(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

test("upstream and transport errors explain how to recover", async (t) => {
  mockRegistry(t, "broken");
  const outage = await executeToolCall("list_servers", {});
  assert.equal(outage.result.isError, true);
  assert.match(outage.result.content[0].text, /HTTP 500.*Retry later/);

  const cases = [
    ["{", 400, /valid JSON/],
    [{ jsonrpc: "2.0", id: 1 }, 400, /JSON-RPC 2.0/],
    ["x".repeat(65537), 413, /smaller request/],
  ];
  for (const [body, status, pattern] of cases) {
    const response = await http(body);
    assert.equal(response.status, status);
    assert.match(response.body.error.message, pattern);
  }
  const unsupported = await handleMcpHttp(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-protocol-version": "1900-01-01" },
    body: "{}",
  }));
  assert.equal(unsupported.status, 400);
  assert.match((await unsupported.json()).error.message, /2025-06-18/);
});

test("declared oversized requests and timeouts explain how to recover", async (t) => {
  const oversized = await handleMcpHttp(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "65537" },
    body: "{}",
  }));
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error.message, /Request body is larger than 65536 bytes. Send a smaller request.$/);

  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  t.mock.method(globalThis, "fetch", async () => {
    await pending;
    return Response.json({ servers: [], metadata: {} });
  });
  let response;
  try {
    response = await handleMcpHttp(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_servers", arguments: {} } }),
    }), { deadlineMs: 20 });
  } finally {
    release();
  }
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.message, "Timed out after 20ms. Retry later, or use a smaller limit or a narrower query.");
});
