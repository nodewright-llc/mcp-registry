import test, { after } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTrial } from "../scripts/known-issues-trial.mjs";
import { executeToolCall } from "../server.mjs";
import { slugify } from "../status/src/slug.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import { AI_CATALOG_PATH } from "../remote/ai-catalog.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

import { buildReport, loadSeed, validateSeed } from "../trial/known-issues/known-issues.mjs";

const dir = mkdtempSync(join(tmpdir(), "ziggle-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const seedPath = join(dir, "seed.json");
const date = "2025-01-01";
function example(id, ecosystem, name, introduced, fixed_version, last_affected, repo) {
  return {
    id, title: "Example " + id, conditions: "Example conditions " + id,
    kind: id === "ziggle-c" ? "malicious" : "vulnerability",
    review_status: "unreviewed", visibility: "private", checked_at: date,
    packages: [{ ecosystem, name }],
    repositories: repo ? ["https://github.com/ziggle/" + repo] : [],
    affected: { introduced, fixed_version, last_affected },
    status: { code: "example", text: "Example status " + id, fixed_version, as_of: date },
    sources: [{ publisher: "Ziggle", url: "https://example.org/" + id, date }],
  };
}
writeFileSync(seedPath, JSON.stringify([
  {
    ...example("ziggle-a", "npm", "ziggle-mail-mcp", "1.1.10", null, "1.1.11", "ziggle-mail-mcp"),
    excluded_packages: [{ ecosystem: "npm", name: "ziggle-mail-fork" }],
    excluded_repositories: ["https://github.com/forker/ziggle-mail-mcp"],
  },
  example("ziggle-b", "PyPI", "ziggle_notebook_mcp", "0.22.1", "2.2.6", null, "ziggle-notebook-mcp"),
  example("ziggle-c", "npm", "ziggle-post-mcp", "1.0.16", null, null),
  example("ziggle-d", "npm", "@ziggle/infra-mcp", "0.1.6", "0.3.0", null, "infra-mcp"),
]));
const entries = loadSeed(seedPath);
const ids = ["ziggle-a", "ziggle-b", "ziggle-c", "ziggle-d"];

test("no trial data file is committed to the repository", () => {
  const blocked = [
    ...["161558", "160650", "82515"].map(n => "CVE-2026-" + n),
    "MAL-2025-" + "47604", "GHSA-" + "rvjm-7hvp-f868",
  ];
  function walk(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git"].includes(item.name)) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) {
        walk(path);
        continue;
      }
      assert.doesNotMatch(item.name, /^known-issues.*\.json$/i, path);
      const trial = path.startsWith("trial/");
      if (!trial && path !== "scripts/known-issues-trial.mjs" && path !== "test/known-issues-trial.test.mjs") continue;
      if (trial) assert.doesNotMatch(path, /\.json$/i, path);
      const content = readFileSync(path, "utf8");
      for (const id of blocked) assert.ok(!content.includes(id), path);
      if (trial) {
        let data;
        try { data = JSON.parse(content); } catch { continue; }
        assert.ok(!Array.isArray(data) || !data.some(row => Object.hasOwn(row ?? {}, "review_status")), path);
      }
    }
  }
  walk(".");
});

const markers = [
  ...entries.flatMap(e => [e.id, e.title, e.status.text, e.conditions, ...e.sources.map(s => s.url)]),
  "known-issues", "known_issues",
];

function checkMarkers(text, label) {
  const lower = text.toLowerCase();
  for (const marker of markers) assert.ok(!lower.includes(marker.toLowerCase()), label + " contains " + marker);
}

test("shipped modules and npm package exclude the trial", () => {
  const files = ["server.mjs", "mcp.json", "server.json", "plugin.json", "package.json",
    "README.md", "llms-install.md", "gemini-extension.json", "glama.json", "mcp_config.json",
    "wrangler.toml", "status/wrangler.toml"];
  for (const dir of ["remote", "status", "lib", "bin", "mcp-lock"]) {
    for (const path of readdirSync(dir, { recursive: true })) {
      if (path.endsWith(".mjs")) files.push(join(dir, path));
    }
  }
  for (const path of files) {
    const content = readFileSync(path, "utf8");
    assert.doesNotMatch(content, /known-issues|trial\//i, path);
    if (path.endsWith("wrangler.toml")) assert.doesNotMatch(content, /trial/i, path);
  }
  for (const path of JSON.parse(readFileSync("package.json")).files) {
    assert.doesNotMatch(path, /^(?:\.\/)?(?:trial\b|\*|\.$)|known-issues/);
  }
});

test("public responses contain no trial markers", async (t) => {
  const db = createFakeD1(await loadSqlite());
  const now = new Date().toISOString();
  const servers = [
    ...entries.map(e => [e.repositories[0] ?? "https://github.com/ziggle/ziggle-post-mcp",
      e.packages[0], e.affected.introduced]),
    [entries[0].excluded_repositories[0], entries[0].excluded_packages[0], "1.2.4"],
  ].map(([url, pkg, version], index) => {
    const name = "io.github." + new URL(url).pathname.slice(1);
    const host = "ziggle" + index + ".example.com";
    const remote = { url: "https://" + host + "/mcp", type: "streamable-http" };
    db.raw.prepare(`INSERT INTO servers (name, slug, title, description, publisher, official,
      vendor_keys, version, repository_url, tier, opted_out, added_at)
      VALUES (?, ?, ?, 'Ziggle', 'ziggle', 0, '', ?, ?, 3, 0, ?)`)
      .run(name, slugify(name), name, version, url, now);
    db.raw.prepare(`INSERT INTO remotes (server_name, url, transport, host, state, last_checked_at, next_check_at)
      VALUES (?, ?, ?, ?, 'up', ?, ?)`).run(name, remote.url, remote.type, host, now, now);
    return { server: { ...listing(pkg.name, version, pkg.ecosystem.toLowerCase()), name, version,
      repository: { url }, remotes: [remote] } };
  });
  const lookup = name => servers.find(row => row.server.name === name);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input.url ?? input);
    if (url.hostname !== "registry.modelcontextprotocol.io") return new Response(null, { status: 401 });
    const match = /servers\/(.+)\/versions/.exec(decodeURIComponent(url.pathname));
    const name = match?.[1] ?? url.searchParams.get("search");
    if (url.pathname.includes("/versions/")) return Response.json(lookup(name));
    return Response.json({ servers: name ? servers.filter(row => row.server.name.toLowerCase().includes(name.toLowerCase())) : servers });
  });
  const origin = "https://mcp.nodewright.com";
  async function inspect(res, label, expected = 200) {
    const body = await res.text();
    checkMarkers(body, label);
    checkMarkers(JSON.stringify([...res.headers]), label);
    assert.equal(res.status, expected, label);
    return body;
  }
  for (const path of ["/", "/llms.txt", "/health", AI_CATALOG_PATH]) {
    await inspect(await handleMcpHttp(new Request(origin + path)), path);
  }
  for (const path of ["/trial/known-issues/known-issues.json", "/known-issues.json"]) {
    await inspect(await handleMcpHttp(new Request(origin + path)), path, 404);
  }
  const names = servers.map(row => row.server.name);
  async function status(path, expected = 200) {
    await inspect(await handleStatusRequest(new Request(origin + path), { STATUS_DB: db }, null,
      { cache: null, registryLookup: lookup }), path, expected);
  }
  for (const path of ["/status", "/status/about", "/status/map", "/status/pricing", "/robots.txt",
    "/sitemap.xml", "/sitemap-status.xml", "/status/api/summary.json", "/status/api/map.json",
    "/status/feeds/changes.json", "/status/feeds/changes.rss", "/status/feeds/changes.atom",
    "/status/api/provenance.json?servers=" + names.join(",")]) await status(path);
  await status("/status/known-issues", 404);
  for (const name of names) {
    const slug = slugify(name);
    await status("/status/" + slug);
    await status("/status/api/" + slug + ".json");
    await status("/status/feeds/servers/" + slug + ".json");
    await status("/status/api/provenance.json?server=" + name);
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
    for (const name of names) {
      const args = tool.name === "search_servers" ? { query: name } : tool.name === "list_servers" ? {} : { name };
      const hosted = await rpc("tools/call", { name: tool.name, arguments: args });
      const stdio = await executeToolCall(tool.name, args);
      checkMarkers(JSON.stringify(stdio), tool.name);
      for (const result of [hosted, stdio.result]) {
        assert.ok(result && !result.isError, tool.name);
        assert.ok(JSON.stringify(result).includes(name), tool.name + " missing listing");
      }
    }
  }
});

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
  for (const field of ["packages", "affected", "status"]) {
    const entry = { ...entries[0] };
    delete entry[field];
    assert.throws(() => validateSeed([entry]), new RegExp(field));
  }
  const affected = { ...entries[0].affected, last_affected: "1.2" };
  assert.throws(() => validateSeed([{ ...entries[0], affected }]), /affected/);
  assert.throws(() => validateSeed([...entries, entries[0]]));
});

for (const [index, type, name, affected, outside] of [
  [0, "NPM", "Ziggle-Mail-MCP", "1.1.11", "1.1.12"],
  [1, "pypi", "Ziggle_.-Notebook_MCP", "0.22.1", "2.2.6"],
  [2, "npm", "ziggle-post-mcp", "1.0.16", "1.0.15"],
  [3, "npm", "@ziggle/infra-mcp", "0.1.6", "0.3.0"],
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
  const fork = { ...listing("ziggle-mail-fork", "1.2.4"), name: "io.github.forker/ziggle-mail-mcp",
    repository: { url: "https://github.com/forker/ziggle-mail-mcp" } };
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
    listing("better-ziggle-notebook-mcp", "1.0.0", "pypi"), listing("ziggle-post-mcp", "1.0.16", "pypi"),
    listing("@other/ziggle-post-mcp", "1.0.16"),
    { name: "ziggle-post-mcp", title: "ziggle-post-mcp", remotes: [{ url: original.repositories[0] }] }];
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
  const { matches, leads } = buildReport(entries, [{ repository: { url: "git+https://GitHub.com/ZIGGLE/Infra-mcp.git/" } }]);
  assert.equal(matches.length, 0);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].type, "repository_lead");
  assert.equal(leads[0].confidence, "low");
});

test("local CLI reads fixtures and rejects a public seed", t => {
  const cwd = mkdtempSync(join(tmpdir(), "issue-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "list.json");
  writeFileSync(file, JSON.stringify([listing("ziggle-post-mcp", "1.0.16")]));
  const seed = runTrial(["--seed", seedPath]);
  assert.equal(seed.code, 0);
  assert.deepEqual(JSON.parse(seed.stdout), entries);
  const report = runTrial(["--seed", seedPath, file]);
  assert.equal(report.code, 0);
  assert.equal(JSON.parse(report.stdout).matches[0].id, ids[2]);
  const seedFile = join(cwd, "bad.json");
  writeFileSync(seedFile, JSON.stringify([{ ...entries[0], visibility: "public" }]));
  const failed = runTrial([], { seedFile });
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /private unreviewed/);
});

test("non-ASCII package names and ecosystems are rejected before case folding", () => {
  const name = "ziggle_noteboo\u212A_mcp";
  assert.deepEqual(buildReport(entries, [listing(name, "1.0.0", "pypi")]).matches, []);
  for (const pkg of [{ ecosystem: "PyPI", name }, { ecosystem: "np\u212A", name: "ziggle" }]) {
    assert.throws(() => validateSeed([{ ...entries[0], packages: [pkg] }]), /packages/);
  }
});

test("CLI requires an external seed and accepts an environment path", t => {
  const env = { ...process.env };
  delete env.KNOWN_ISSUES_SEED_FILE;
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = env;
  for (const args of [[], ["--seed"]]) {
    const result = runTrial(args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /private seed path is required/);
  }
  env.KNOWN_ISSUES_SEED_FILE = seedPath;
  assert.equal(runTrial([]).code, 0);
  const link = join(dir, "link");
  symlinkSync(import.meta.filename, link);
  for (const path of ["trial/missing.json", "package.json", link]) {
    const result = runTrial(["--seed", path]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /outside the repository/);
  }
});
