// Read-only MCP Skills extension: skills/list, skills/get, skill:// resources,
// digest verification, and clients that never negotiate the extension.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { handleRequest } from "../lib/core.mjs";
import SKILL_MARKDOWN from "../lib/skill-markdown.mjs";
import { SKILL_URI, parseFrontmatter, skillEntry } from "../lib/skills.mjs";
import { TOOLS } from "../server.mjs";
import { handleMcpHttp } from "../remote/http.mjs";

const SKILL_FILE = readFileSync(new URL("../skills/mcp-registry/SKILL.md", import.meta.url), "utf8");
const ACCEPT_BOTH = "application/json, text/event-stream";
const TOOL_NAMES = [
  "search_servers",
  "get_server",
  "list_server_versions",
  "list_servers",
  "check_server_health",
];

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function post(body) {
  return handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT_BOTH },
      body: JSON.stringify(body),
    }),
  );
}

async function rpc(method, params, id = 1) {
  return handleRequest({ jsonrpc: "2.0", id, method, params });
}

test("bundled skill markdown matches skills/mcp-registry/SKILL.md", () => {
  assert.equal(SKILL_MARKDOWN, SKILL_FILE);
});

test("initialize advertises tools, resources, and the Skills extension", async () => {
  const response = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "skills-test", version: "0" },
  });
  assert.deepEqual(response.result.capabilities, {
    tools: {},
    resources: {},
    extensions: { "io.modelcontextprotocol/skills": {} },
  });
  assert.deepEqual(response.result.capabilities.tools, {});
});

test("skills/list returns the mcp-registry skill with a matching digest and size", async () => {
  const listed = await rpc("skills/list", {});
  assert.equal(listed.result.resultType, "complete");
  assert.equal(listed.result.skills.length, 1);
  const skill = listed.result.skills[0];
  assert.equal(skill.uri, SKILL_URI);
  assert.equal(skill.uri, "skill://mcp-registry/SKILL.md");
  assert.deepEqual(skill.frontmatter, parseFrontmatter(SKILL_FILE));
  assert.equal(skill.frontmatter.name, "mcp-registry");
  assert.equal(typeof skill.frontmatter.description, "string");
  assert.equal(skill.resources.length, 1);
  assert.equal(skill.resources[0].uri, SKILL_URI);
  assert.equal(skill.resources[0].digest, sha256Digest(SKILL_FILE));
  assert.equal(skill.resources[0].size, Buffer.byteLength(SKILL_FILE, "utf8"));
  assert.match(skill.resources[0].digest, /^sha256:[0-9a-f]{64}$/);
});

test("skills/get returns the same entry as skills/list", async () => {
  const listed = await rpc("skills/list", {});
  const got = await rpc("skills/get", { uri: SKILL_URI });
  assert.equal(got.result.resultType, "complete");
  assert.deepEqual(got.result.skill, listed.result.skills[0]);
});

test("skills/get rejects a URI this server does not serve", async () => {
  const missing = await rpc("skills/get", { uri: "skill://other-skill/SKILL.md" });
  assert.equal(missing.error.code, -32602);
  const absent = await rpc("skills/get", {});
  assert.equal(absent.error.code, -32602);
});

test("skill:// resource reading returns SKILL.md and the digest verifies", async () => {
  const listed = await rpc("resources/list", {});
  assert.equal(listed.result.resources.length, 1);
  assert.equal(listed.result.resources[0].uri, SKILL_URI);
  assert.equal(listed.result.resources[0].mimeType, "text/markdown");
  assert.equal(listed.result.resources[0].name, "mcp-registry");

  const read = await rpc("resources/read", { uri: SKILL_URI });
  assert.equal(read.result.contents.length, 1);
  assert.equal(read.result.contents[0].uri, SKILL_URI);
  assert.equal(read.result.contents[0].mimeType, "text/markdown");
  assert.equal(read.result.contents[0].text, SKILL_FILE);

  const entry = await skillEntry();
  const text = read.result.contents[0].text;
  assert.equal(sha256Digest(text), entry.digest);
  assert.equal(Buffer.byteLength(text, "utf8"), entry.size);
  assert.deepEqual(parseFrontmatter(text), entry.frontmatter);
});

test("resources/read of an unknown URI is a not-found error", async () => {
  const missing = await rpc("resources/read", { uri: "skill://mcp-registry/missing.md" });
  assert.equal(missing.error.code, -32002);
});

test("clients that do not support Skills still initialize, list tools, and call ping", async () => {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "legacy-client", version: "0" },
  });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities.tools, {});
  assert.equal(init.result.serverInfo.name, "mcp-registry");

  const tools = await rpc("tools/list", {});
  assert.deepEqual(
    tools.result.tools.map((tool) => tool.name),
    TOOL_NAMES,
  );
  assert.deepEqual(tools.result.tools, JSON.parse(JSON.stringify(TOOLS)));

  const ping = await rpc("ping", {});
  assert.deepEqual(ping.result, {});

  const unknown = await rpc("prompts/list", {});
  assert.equal(unknown.error.code, -32601);
});

test("hosted HTTP answers skills/list, skills/get, and skill:// reads", async () => {
  const listed = await (await post({ jsonrpc: "2.0", id: "list", method: "skills/list", params: {} })).json();
  assert.equal(listed.result.skills[0].uri, SKILL_URI);
  assert.equal(listed.result.skills[0].resources[0].digest, sha256Digest(SKILL_FILE));

  const got = await (
    await post({ jsonrpc: "2.0", id: "get", method: "skills/get", params: { uri: SKILL_URI } })
  ).json();
  assert.deepEqual(got.result.skill, listed.result.skills[0]);

  const read = await (
    await post({ jsonrpc: "2.0", id: "read", method: "resources/read", params: { uri: SKILL_URI } })
  ).json();
  assert.equal(read.result.contents[0].text, SKILL_FILE);
  assert.equal(sha256Digest(read.result.contents[0].text), listed.result.skills[0].resources[0].digest);
});

test("stdio server answers skills/list, skills/get, and skill:// reads", async () => {
  const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
  const child = spawn(process.execPath, [server], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buf = "";
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "stdio-skills", version: "0" },
      },
    },
    { jsonrpc: "2.0", id: 2, method: "skills/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "skills/get", params: { uri: SKILL_URI } },
    { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: SKILL_URI } },
    { jsonrpc: "2.0", id: 5, method: "tools/list" },
  ];
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`stdio timeout stderr=${stderr.join("")}`));
    }, 8000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  const lines = buf
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(exitCode, 0, stderr.join(""));
  assert.equal(lines.length, 5);
  assert.deepEqual(lines[0].result.capabilities.extensions, {
    "io.modelcontextprotocol/skills": {},
  });
  assert.equal(lines[1].result.skills[0].uri, SKILL_URI);
  assert.equal(lines[1].result.skills[0].resources[0].digest, sha256Digest(SKILL_FILE));
  assert.deepEqual(lines[2].result.skill, lines[1].result.skills[0]);
  assert.equal(lines[3].result.contents[0].text, SKILL_FILE);
  assert.deepEqual(
    lines[4].result.tools.map((tool) => tool.name),
    TOOL_NAMES,
  );
});
