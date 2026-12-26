// CLI flags and stdio stdout hygiene for the local MCP server.
// --help / --version are for a person running the binary by hand.
// A normal MCP session must write only JSON-RPC to stdout.

import assert from "node:assert/strict";
import { spawn } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/nodewright-mcp-registry.mjs", import.meta.url));
const README_URL = "https://github.com/nodewright-llc/mcp-registry#readme";

function runCli(entry, args, { stdin = "ignore", timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      stdio: [stdin, "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cli timeout args=${args.join(" ")} stderr=${stderr}`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function assertHelp(result, label) {
  assert.equal(result.code, 0, `${label} exit code`);
  assert.ok(result.stdout.trim().length > 0, `${label} prints help text`);
  assert.match(result.stdout, /stdio/i, `${label} mentions stdio`);
  assert.match(result.stdout, /MCP/i, `${label} says it is an MCP server`);
  assert.ok(result.stdout.includes(README_URL), `${label} links the README`);
  assert.equal(result.stderr, "", `${label} help stays off stderr`);
}

for (const [label, entry] of [
  ["server.mjs", SERVER],
  ["npm bin", BIN],
]) {
  test(`${label} --help prints usage and exits 0`, async () => {
    assertHelp(await runCli(entry, ["--help"]), `${label} --help`);
  });

  test(`${label} -h prints usage and exits 0`, async () => {
    assertHelp(await runCli(entry, ["-h"]), `${label} -h`);
  });

  test(`${label} --version prints the package version and exits 0`, async () => {
    const result = await runCli(entry, ["--version"]);
    assert.equal(result.code, 0, `${label} --version exit code`);
    assert.equal(result.stdout.trim(), pkg.version);
    assert.equal(result.stderr, "");
  });
}

test("a normal stdio session writes only JSON-RPC to stdout", async () => {
  const child = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cli-stdio-check", version: "0" },
    },
  })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  child.stdin.end();

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`stdio timeout stderr=${stderr}`));
    }, 8000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0);
  const lines = stdout.split("\n").filter((line) => line.trim());
  assert.ok(lines.length >= 2, "initialize and tools/list each get a reply");
  for (const line of lines) {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, "2.0");
    assert.ok(message.id === 1 || message.id === 2);
    assert.ok(message.result);
  }
  assert.equal(JSON.parse(lines[0]).result.serverInfo.version, pkg.version);
});
