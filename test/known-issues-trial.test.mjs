import test from "node:test";
import assert from "node:assert/strict";
import { openSync, closeSync, readFileSync, readdirSync, mkdtempSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { handleMcpHttp } from "../remote/http.mjs";
import { AI_CATALOG_PATH } from "../remote/ai-catalog.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const ids = ["gmail-mcp-attachment-path-traversal", "jupyter-mcp-connect-to-jupyter-authz",
  "postmark-mcp-hidden-bcc", "pulumi-mcp-http-no-auth"];
const markers = [...ids, "CVE-2026-161558", "CVE-2026-160650", "CVE-2026-82515",
  "MAL-2025-47604", "GHSA-rvjm-7hvp-f868", "known-issues", "known_issues"];

test("shipped modules and npm package exclude the trial", () => {
  const files = ["server.mjs"];
  for (const dir of ["remote", "status", "lib", "bin", "mcp-lock"]) {
    for (const path of readdirSync(dir, { recursive: true })) {
      if (path.endsWith(".mjs")) files.push(join(dir, path));
    }
  }
  for (const path of files) assert.doesNotMatch(readFileSync(path, "utf8"), /known-issues|trial\//, path);
  for (const path of JSON.parse(readFileSync("package.json")).files) {
    assert.doesNotMatch(path, /^(?:\.\/)?(?:trial\b|\*|\.$)|known-issues/);
  }
});

test("public responses contain no trial markers", async (t) => {
  const name = "io.example/ziggle";
  t.mock.method(globalThis, "fetch", async () => Response.json({ servers: [{ server: { name, version: "1.0.0" } }] }));
  const db = createFakeD1(await loadSqlite());
  const origin = "https://mcp.nodewright.com";
  async function inspect(res, label) {
    const body = await res.text();
    for (const marker of markers) assert.ok(!body.includes(marker), label + " contains " + marker);
    assert.ok(res.status < 500, label + " " + res.status);
    return body;
  }
  for (const path of ["/", "/llms.txt", "/health", AI_CATALOG_PATH,
    "/trial/known-issues/known-issues.json", "/known-issues.json"]) {
    await inspect(await handleMcpHttp(new Request(origin + path)), path);
  }
  for (const path of ["/status", "/status/about", "/status/map", "/status/pricing", "/robots.txt",
    "/sitemap.xml", "/sitemap-status.xml", "/status/api/summary.json", "/status/feeds/changes.json",
    "/status/api/provenance.json?server=" + name, "/status/known-issues"]) {
    await inspect(await handleStatusRequest(new Request(origin + path), { STATUS_DB: db }, null,
      { cache: null, registryLookup: async () => ({ server: { name, remotes: [] } }) }), path);
  }
  async function rpc(method, params) {
    const res = await handleMcpHttp(new Request(origin + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }));
    const msg = JSON.parse(await inspect(res, method));
    assert.ok(msg.result, method);
    return msg.result;
  }
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ziggle", version: "1" } });
  const { tools } = await rpc("tools/list", {});
  assert.ok(tools.length);
  for (const tool of tools) {
    const args = tool.name === "search_servers" ? { query: "ziggle" } : tool.name === "list_servers" ? {} : { name };
    await rpc("tools/call", { name: tool.name, arguments: args });
  }
});

import { buildReport, loadSeed, validateSeed } from "../trial/known-issues/known-issues.mjs";

const entries = loadSeed();
const listing = (identifier, version, registryType = "npm") => ({
  name: "io.example/ziggle", version: "9.0.0", packages: [{ registryType, identifier, version }],
});

test("four private unreviewed records and strict seed validation", () => {
  assert.deepEqual(entries.map(e => e.id), ids);
  for (const e of entries) {
    assert.equal(e.review_status, "unreviewed");
    assert.equal(e.visibility, "private");
  }
  for (const change of [{ visibility: "public" }, { review_status: "reviewed" }, { sources: [{}] }]) {
    assert.throws(() => validateSeed([{ ...entries[0], ...change }]));
  }
  assert.throws(() => validateSeed([...entries, entries[0]]));
});

for (const [index, type, name, affected, outside] of [
  [0, "NPM", "@GongRzhe/server-gmail-autoauth-mcp", "1.1.11", "1.1.12"],
  [1, "pypi", "Jupyter_.-MCP_Server", "0.22.1", "2.2.6"],
  [2, "npm", "postmark-mcp", "1.0.16", "1.0.15"],
  [3, "npm", "@pulumi/mcp-server", "0.1.6", "0.3.0"],
]) {
  test(ids[index] + " uses package versions", () => {
    function state(version) {
      const { matches } = buildReport(entries, { servers: [{ server: listing(name, version, type) }] });
      assert.equal(matches.length, 1);
      assert.equal(matches[0].id, ids[index]);
      return matches[0].version_state;
    }
    assert.equal(state(affected), "in_affected_range");
    assert.equal(state(outside), "outside_affected_range");
    if (index === 2) assert.equal(state("2.0.0"), "in_affected_range");
    for (const version of [undefined, "latest", "^1.0.0", "1.0.0-beta"]) assert.equal(state(version), "unknown");
  });
}

test("only the original package matches at the fork repository", () => {
  const fork = { ...listing("@artymclabin/gmail-mcp", "1.2.4"), name: "io.github.ArtyMcLabin/Gmail-MCP-Server",
    repository: { url: "https://github.com/ArtyMcLabin/Gmail-MCP-Server" } };
  const original = entries[0];
  const packages = listing(original.packages[0].name, "1.1.11").packages;
  const { matches, leads } = buildReport(entries, [{ ...fork, packages }]);
  assert.deepEqual(matches.map(match => match.id), [original.id]);
  assert.deepEqual(leads, []);
  // A listing that declares the fork package and the original package still matches on the original package.
  const both = buildReport(entries, [{ ...fork, packages: [...fork.packages, ...packages] }]);
  assert.deepEqual(both.matches.map(match => match.package), [original.packages[0].name]);
  const servers = [fork,
    { ...fork, repository: { url: original.repositories[0] } },
    listing("better-jupyter-mcp-server", "1.0.0", "pypi"), listing("postmark-mcp", "1.0.16", "pypi"),
    ...["@mrfentmen/postmark-mcp", "@pipeworx/mcp-postmark", "mcparmory-postmark"].map(n => listing(n, "1.0.16")),
    { name: "postmark-mcp", title: "postmark-mcp", remotes: [{ url: original.repositories[0] }] }];
  assert.deepEqual(buildReport(entries, servers), { matches: [], leads: [] });
});

test("malformed listing fields preserve valid packages and repository leads", () => {
  const valid = listing(entries[0].packages[0].name, "1.1.11");
  const { matches, leads } = buildReport(entries, [
    null,
    { packages: {}, repository: entries[0].repositories[0] },
    { packages: [null, false, "invalid", ...valid.packages], repository: 123 },
  ]);
  assert.deepEqual(matches.map(row => row.id), [entries[0].id]);
  assert.deepEqual(leads.map(row => row.id), [entries[0].id]);
});

test("every match and lead is private and unreviewed", () => {
  const { matches, leads } = buildReport(entries, [
    listing(entries[0].packages[0].name, "1.1.11"),
    { repository: entries[3].repositories[0] },
  ]);
  assert.equal(matches.length, 1);
  assert.equal(leads.length, 1);
  for (const row of [...matches, ...leads]) {
    assert.equal(row.review_status, "unreviewed");
    assert.equal(row.visibility, "private");
  }
});

test("normalized repository alone gives only a low confidence lead", () => {
  const { matches, leads } = buildReport(entries, [{ repository: { url: "git+https://GitHub.com/PULUMI/MCP-server.git/" } }]);
  assert.equal(matches.length, 0);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].type, "repository_lead");
  assert.equal(leads[0].confidence, "low");
});

test("local CLI reads fixtures and rejects a public seed", t => {
  const cwd = mkdtempSync(join(tmpdir(), "issue-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = "scripts/known-issues-trial.mjs";
  cpSync(script, join(cwd, script));
  cpSync("trial", join(cwd, "trial"), { recursive: true });
  writeFileSync(join(cwd, "list.json"), JSON.stringify([listing("postmark-mcp", "1.0.16")]));
  function run(args, expectedStatus = 0) {
    const output = join(cwd, "stdout.json");
    const fd = openSync(output, "w");
    try {
      const result = spawnSync(process.execPath, [script, ...args], { cwd, stdio: ["ignore", fd, "ignore"] });
      assert.ifError(result.error);
      assert.equal(result.status, expectedStatus);
    } finally {
      closeSync(fd);
    }
    return readFileSync(output, "utf8");
  }
  assert.deepEqual(JSON.parse(run([])), entries);
  assert.equal(JSON.parse(run(["list.json"])).matches[0].id, ids[2]);
  writeFileSync(join(cwd, "trial/known-issues/known-issues.json"), JSON.stringify([{ ...entries[0], visibility: "public" }]));
  assert.equal(run([], 1), "");
});
