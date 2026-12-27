import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { runCli } from "../mcp-lock/src/cli.mjs";

const BIN_PATH = resolve("mcp-lock/bin/mcp-lock.mjs");

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "mcp-lock-test-"));
}

function makeFixtureRecords() {
  return new Map([
    [
      "com.stripe/mcp",
      {
        id: "com.stripe/mcp",
        slug: "com-stripe--mcp",
        name: "com.stripe/mcp",
        remote_url: "https://mcp.stripe.com",
        repo_url: "https://github.com/stripe/agent-toolkit",
        official: true,
        repo_owner_mismatch: false,
        tier: 1,
        status: "up",
        auth_mode: "oauth",
        tool_count: 24,
        schema_hash: "sha256:stripe-v1",
        spec_version: "2025-03-26",
        recent_changes: [],
        observed_at: "2026-12-27T18:00:00.000Z",
      },
    ],
    [
      "io.github.nodewright-llc/mcp-registry",
      {
        id: "io.github.nodewright-llc/mcp-registry",
        slug: "io-github-nodewright-llc--mcp-registry",
        name: "io.github.nodewright-llc/mcp-registry",
        remote_url: "https://mcp.nodewright.com/mcp",
        repo_url: "https://github.com/nodewright-llc/mcp-registry",
        official: true,
        repo_owner_mismatch: false,
        tier: 1,
        status: "up",
        auth_mode: "none",
        tool_count: 4,
        schema_hash: "sha256:nw-v1",
        spec_version: "2025-03-26",
        recent_changes: [],
        observed_at: "2026-12-27T18:00:00.000Z",
      },
    ],
  ]);
}

async function startMockApi(recordsMap, { failStatus = null } = {}) {
  const server = createServer((req, res) => {
    if (failStatus) {
      res.writeHead(failStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "server_error" }));
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/status/api/provenance.json") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const serverParam = u.searchParams.get("server");
    const urlParam = u.searchParams.get("url");
    const serversParam = u.searchParams.get("servers");

    if (serverParam) {
      const hit = [...recordsMap.values()].find(
        (r) => r.id.toLowerCase() === serverParam.toLowerCase() || r.slug.toLowerCase() === serverParam.toLowerCase(),
      );
      if (!hit) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ server: hit, servers: [hit], not_found: [] }));
      return;
    }

    if (urlParam) {
      const norm = urlParam.trim().replace(/\/+$/, "").toLowerCase();
      const hit = [...recordsMap.values()].find(
        (r) => r.remote_url && r.remote_url.replace(/\/+$/, "").toLowerCase() === norm,
      );
      if (!hit) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ server: hit, servers: [hit], not_found: [] }));
      return;
    }

    if (serversParam) {
      const queries = serversParam.split(",").map((s) => s.trim()).filter(Boolean);
      const servers = [];
      const not_found = [];
      for (const q of queries) {
        const hit = [...recordsMap.values()].find(
          (r) => r.id.toLowerCase() === q.toLowerCase() || r.slug.toLowerCase() === q.toLowerCase(),
        );
        if (hit) servers.push(hit);
        else not_found.push(q);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ servers, not_found }));
      return;
    }

    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "missing_query" }));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function runCaptured(argv, cwd) {
  const out = [];
  const err = [];
  const code = await runCli(argv, {
    cwd,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("mcp-lock init discovers configs, skips stdio entries, and check passes cleanly", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          stripe: { url: "https://mcp.stripe.com/" },
          localOnly: { command: "npx", args: ["-y", "some-local-mcp"] },
        },
      }),
    );
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        servers: {
          nodewright: { url: "https://mcp.nodewright.com/mcp" },
        },
      }),
    );

    const init = await runCaptured(["init", "--api", api.baseUrl], dir);
    assert.equal(init.code, 0);
    assert.match(init.stdout, /2 pinned remote MCP server/);

    const lock = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
    assert.equal(lock.lockfileVersion, 1);
    assert.deepEqual(Object.keys(lock.servers), ["com.stripe/mcp", "io.github.nodewright-llc/mcp-registry"]);

    const check = await runCaptured(["check", "--json"], dir);
    assert.equal(check.code, 0);
    const report = JSON.parse(check.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.passed, 2);
    assert.equal(report.drifted, 0);

    // Real subprocess check via bin/mcp-lock.mjs
    const { stdout: cliOut } = await execFileAsync(process.execPath, [BIN_PATH, "check", "--lockfile", join(dir, "mcp-lock.json")], {
      encoding: "utf8",
    });
    assert.match(cliOut, /mcp-lock check passed: 2\/2/);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock check catches schema drift, auth drift, repo-owner mismatch, unknown server, and update recovers", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    const init = await runCaptured(
      ["init", "--server", "com.stripe/mcp", "--server", "io.github.nodewright-llc/mcp-registry", "--api", api.baseUrl],
      dir,
    );
    assert.equal(init.code, 0);

    // Simulate silent tool schema drift + tool count + auth mode change on Stripe
    records.set("com.stripe/mcp", {
      ...records.get("com.stripe/mcp"),
      schema_hash: "sha256:stripe-v2-tampered",
      tool_count: 25,
      auth_mode: "none",
    });
    // Simulate repo-owner hijack on NodeWright
    records.set("io.github.nodewright-llc/mcp-registry", {
      ...records.get("io.github.nodewright-llc/mcp-registry"),
      repo_url: "https://github.com/evil-actor/mcp-registry",
      repo_owner_mismatch: true,
      official: false,
    });

    const drift = await runCaptured(["check", "--json"], dir);
    assert.equal(drift.code, 1);
    const report = JSON.parse(drift.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.drifted, 2);

    const stripeCodes = report.results.find((r) => r.id === "com.stripe/mcp").drifts.map((d) => d.code);
    assert.ok(stripeCodes.includes("schema_hash_changed"));
    assert.ok(stripeCodes.includes("tool_count_changed"));
    assert.ok(stripeCodes.includes("auth_mode_changed"));

    const nwCodes = report.results.find((r) => r.id === "io.github.nodewright-llc/mcp-registry").drifts.map((d) => d.code);
    assert.ok(nwCodes.includes("repo_owner_mismatch"));
    assert.ok(nwCodes.includes("official_downgraded"));
    assert.ok(nwCodes.includes("repo_url_changed"));

    // Restore safe state on NodeWright, keep Stripe's reviewed schema v2, then run update
    records.set("io.github.nodewright-llc/mcp-registry", {
      ...makeFixtureRecords().get("io.github.nodewright-llc/mcp-registry"),
    });
    const upd = await runCaptured(["update"], dir);
    assert.equal(upd.code, 0);

    const afterUpdate = await runCaptured(["check"], dir);
    assert.equal(afterUpdate.code, 0);

    // Server removed from API -> exit 1 with server_not_found
    records.delete("com.stripe/mcp");
    const removed = await runCaptured(["check", "--json"], dir);
    assert.equal(removed.code, 1);
    assert.equal(JSON.parse(removed.stdout).results[0].drifts[0].code, "server_not_found");
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock returns exit code 2 on malformed lockfile, usage error, and API error", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const failApi = await startMockApi(records, { failStatus: 500 });
  try {
    // Malformed JSON lockfile
    writeFileSync(join(dir, "bad.json"), "{not-json");
    assert.equal((await runCaptured(["check", "--lockfile", "bad.json"], dir)).code, 2);

    // Wrong lockfileVersion
    writeFileSync(join(dir, "v99.json"), JSON.stringify({ lockfileVersion: 99, servers: {} }));
    assert.equal((await runCaptured(["check", "--lockfile", "v99.json"], dir)).code, 2);

    // Missing lockfile
    assert.equal((await runCaptured(["check", "--lockfile", "missing.json"], dir)).code, 2);

    // Unknown command / flag
    assert.equal((await runCaptured(["bogus"], dir)).code, 2);
    assert.equal((await runCaptured(["check", "--unknown-flag"], dir)).code, 2);

    // API 500 error
    writeFileSync(
      join(dir, "ok.json"),
      JSON.stringify({
        lockfileVersion: 1,
        api: failApi.baseUrl,
        servers: { "com.stripe/mcp": { id: "com.stripe/mcp", slug: "com-stripe--mcp" } },
      }),
    );
    assert.equal((await runCaptured(["check", "--lockfile", "ok.json"], dir)).code, 2);
  } finally {
    await failApi.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock action.yml and README follow safety and copy rules", () => {
  const action = readFileSync(resolve("mcp-lock/action.yml"), "utf8");
  assert.match(action, /using:\s*"composite"/);
  assert.match(action, /MCP_LOCK_FILE:\s*\$\{\{\s*inputs\.lockfile\s*\}\}/);
  assert.match(action, /MCP_LOCK_API:\s*\$\{\{\s*inputs\.api-url\s*\}\}/);
  // Ensure no direct unsanitized inputs interpolation inside bash run block
  const runBlock = action.split("run: |")[1] ?? "";
  assert.doesNotMatch(runBlock, /\$\{\{\s*inputs\./);

  const readme = readFileSync(resolve("mcp-lock/README.md"), "utf8");
  assert.equal(readme.includes("\u2014"), false, "README must not contain em dashes");
});
