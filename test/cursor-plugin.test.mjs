// Marketplace manifest for the Grok Build plugin format.
// Rules follow the Plugins reference submission checklist:
// https://cursor.com/docs/reference/plugins

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST_PATH = join(ROOT, ".cursor-plugin", "plugin.json");
const HOSTED_MCP_URL = "https://mcp.nodewright.com/mcp";
const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

const PATH_FIELDS = ["rules", "agents", "skills", "commands", "hooks", "logo"];

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isAbsolutePath(value) {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function assertRelativeRepoPath(value, label) {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.equal(value.includes(".."), false, `${label} must not contain ..`);
  assert.equal(isAbsolutePath(value), false, `${label} must not be absolute`);
  assert.equal(value.startsWith("http://") || value.startsWith("https://"), false, `${label} must be a repo path`);
  const full = join(ROOT, value);
  assert.equal(existsSync(full), true, `${label} does not exist: ${value}`);
}

function skillFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...skillFiles(path));
    else if (entry.isFile() && entry.name === "SKILL.md") found.push(path);
  }
  return found;
}

function frontmatter(text) {
  assert.match(text, /^---\n/);
  const end = text.indexOf("\n---\n", 4);
  assert.equal(end > 4, true, "skill frontmatter must close");
  const block = text.slice(4, end);
  const fields = {};
  for (const line of block.split("\n")) {
    const match = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

test("Grok Marketplace plugin manifest matches the submission checklist", () => {
  const pkg = readJson(join(ROOT, "package.json"));
  const manifest = readJson(MANIFEST_PATH);
  const raw = readFileSync(MANIFEST_PATH, "utf8");

  assert.equal(manifest.name, "nodewright-mcp-registry");
  assert.match(manifest.name, NAME_PATTERN);

  assert.equal(typeof manifest.description, "string");
  assert.equal(manifest.description.length > 40, true);

  assert.match(manifest.version, SEMVER);
  assert.equal(manifest.version, pkg.version);

  assert.deepEqual(manifest.author, {
    name: "NodeWright LLC",
    email: "support@nodewright.com",
  });
  assert.equal(manifest.homepage, "https://mcp.nodewright.com");
  assert.equal(manifest.repository, "https://github.com/nodewright-llc/mcp-registry");
  assert.equal(manifest.license, "MIT");
  assert.equal(pkg.license, "MIT");

  assert.ok(Array.isArray(manifest.keywords));
  assert.equal(manifest.keywords.length > 0, true);
  for (const keyword of manifest.keywords) {
    assert.equal(typeof keyword, "string");
    assert.equal(keyword.length > 0, true);
  }
  assert.ok(manifest.keywords.includes("mcp"));
  assert.ok(manifest.keywords.includes("mcp-registry"));

  assert.equal(Object.hasOwn(manifest, "logo"), false);
  assert.equal(Object.hasOwn(manifest, "variables"), false);
  assert.equal(raw.includes("${"), false, "manifest must not contain undeclared ${VAR} placeholders");

  assertRelativeRepoPath(manifest.skills, "skills");
  assert.equal(statSync(join(ROOT, manifest.skills)).isDirectory(), true);

  const skills = skillFiles(join(ROOT, manifest.skills));
  assert.equal(skills.length > 0, true);
  for (const skillPath of skills) {
    const fields = frontmatter(readFileSync(skillPath, "utf8"));
    assert.match(fields.name, NAME_PATTERN);
    assert.equal(typeof fields.description, "string");
    assert.equal(fields.description.length > 20, true);
  }

  assert.equal(typeof manifest.mcpServers, "object");
  assert.equal(Array.isArray(manifest.mcpServers), false);
  const servers = Object.entries(manifest.mcpServers);
  assert.deepEqual(servers.map(([name]) => name), ["nodewright-mcp-registry"]);
  const server = servers[0][1];
  assert.deepEqual(Object.keys(server).sort(), ["url"]);
  assert.equal(server.url, HOSTED_MCP_URL);
  assert.equal(server.url.startsWith("https://"), true);

  for (const field of PATH_FIELDS) {
    if (field === "logo" || manifest[field] === undefined) continue;
    const values = Array.isArray(manifest[field]) ? manifest[field] : [manifest[field]];
    for (const value of values) {
      if (typeof value === "string") assertRelativeRepoPath(value, field);
    }
  }
});
