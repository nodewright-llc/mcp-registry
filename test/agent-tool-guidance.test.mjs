import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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

test("Claude Code Stop hook blocks finishing only when tests fail", () => {
  const root = new URL("../", import.meta.url);
  const settings = JSON.parse(readFileSync(new URL(".claude/settings.json", root), "utf8"));
  const hooks = settings.hooks.Stop.flatMap((group) => group.hooks);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].type, "command");
  const dir = mkdtempSync(join(tmpdir(), "stop-tests-"));
  try {
    mkdirSync(join(dir, ".claude"));
    const script = /\.claude\/[\w.-]+\.mjs/.exec(hooks[0].command);
    assert.ok(script, hooks[0].command);
    copyFileSync(new URL(script[0], root), join(dir, script[0]));
    for (const [exitCode, expected] of [[1, 2], [0, 0]]) {
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: "stop-test",
        scripts: { test: `node -e "console.log('made up test output'); process.exit(${exitCode})"` },
      }));
      const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
      const run = spawnSync("sh", ["-c", hooks[0].command], {
        cwd: dir,
        env,
        input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true }),
        encoding: "utf8",
      });
      assert.equal(run.status, expected, run.stderr + run.stdout);
      if (expected === 2) assert.match(run.stderr, /Tests failed/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
