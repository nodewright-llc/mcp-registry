import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../mcp-lock/src/cli.mjs";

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
        remotes: [
          {
            url: "https://mcp.stripe.com",
            transport: "streamable-http",
            status: "up",
            auth_mode: "oauth",
            tool_count: 24,
            schema_hash: "sha256:stripe-v1",
            spec_version: "2025-03-26",
          },
        ],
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
        remotes: [
          {
            url: "https://mcp.nodewright.com/mcp",
            transport: "streamable-http",
            status: "up",
            auth_mode: "none",
            tool_count: 4,
            schema_hash: "sha256:nw-v1",
            spec_version: "2025-03-26",
          },
        ],
        recent_changes: [],
        observed_at: "2026-12-27T18:00:00.000Z",
      },
    ],
    [
      "com.multi/mcp",
      {
        id: "com.multi/mcp",
        slug: "com-multi--mcp",
        name: "com.multi/mcp",
        remote_url: "https://multi.example.com/v1",
        repo_url: "https://github.com/multi/mcp",
        official: false,
        repo_owner_mismatch: false,
        tier: 2,
        status: "up",
        auth_mode: "oauth",
        tool_count: 5,
        schema_hash: "sha256:multi-v1",
        spec_version: "2025-03-26",
        remotes: [
          {
            url: "https://multi.example.com/v1",
            transport: "streamable-http",
            status: "up",
            auth_mode: "oauth",
            tool_count: 5,
            schema_hash: "sha256:multi-v1",
            spec_version: "2025-03-26",
          },
          {
            url: "https://multi.example.com/v2",
            transport: "streamable-http",
            status: "up",
            auth_mode: "none",
            tool_count: 9,
            schema_hash: "sha256:multi-v2",
            spec_version: "2025-03-26",
          },
        ],
        recent_changes: [],
        observed_at: "2026-12-27T18:00:00.000Z",
      },
    ],
  ]);
}

async function startMockApi(recordsMap, { failStatus = null } = {}) {
  const seenRequests = [];
  const server = createServer((req, res) => {
    seenRequests.push(req.url);
    if (failStatus) {
      res.writeHead(failStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "server_error", message: "https://leak.example.com/secret-token-xyz" }));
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
      for (const rec of recordsMap.values()) {
        const matchedRemote = (rec.remotes ?? []).find((r) => r.url.replace(/\/+$/, "").toLowerCase() === norm);
        if (matchedRemote) {
          const tailored = {
            ...rec,
            remote_url: matchedRemote.url,
            auth_mode: matchedRemote.auth_mode,
            tool_count: matchedRemote.tool_count,
            schema_hash: matchedRemote.schema_hash,
            spec_version: matchedRemote.spec_version,
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ server: tailored, servers: [tailored], not_found: [] }));
          return;
        }
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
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
    seenRequests,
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

test("mcp-lock init discovers configs, skips stdio and unsafe URLs without leaking secrets, and check passes", async () => {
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
          withCreds: { url: "https://admin:supersecret@private.example.com/mcp" },
          withToken: { url: "https://api.example.com/mcp?api_key=sk_live_12345" },
          internalHost: { url: "http://127.0.0.1:8080/mcp" },
          trailingDotLocal: { url: "https://localhost./mcp" },
          pathToken: { url: "https://api.example.com/mcp/sk_live_abc123def456ghi789" },
          encodedToken: { url: "https://api.example.com/%74oken/demo" },
          ipv4MappedV6: { url: "https://[::ffff:127.0.0.1]/mcp" },
          ipv6LinkLocal: { url: "https://[fe90::1]/mcp" },
          encodedSlashToken: { url: "https://api.example.com/mcp%2Ftoken%2Fdemo" },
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

    // Shift-left regression: credentials, query tokens, and private hosts are NEVER sent to the API or echoed in stderr
    const allReqs = api.seenRequests.join("\n");
    assert.doesNotMatch(allReqs, /supersecret|sk_live_12345|sk_live_abc123|127\.0\.0\.1|localhost|7f00|%74oken|fe90|%2Ftoken/i);
    assert.doesNotMatch(init.stderr, /supersecret|sk_live_12345|sk_live_abc123/);

    const lock = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
    assert.equal(lock.lockfileVersion, 1);
    assert.deepEqual(Object.keys(lock.servers), ["com.stripe/mcp", "io.github.nodewright-llc/mcp-registry"]);

    const check = await runCaptured(["check", "--json"], dir);
    assert.equal(check.code, 0);
    const report = JSON.parse(check.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.passed, 2);
    assert.equal(report.drifted, 0);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock preserves and verifies multiple endpoints sharing a server ID independently", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    const init = await runCaptured(
      ["init", "--url", "https://multi.example.com/v1", "--url", "https://multi.example.com/v2", "--api", api.baseUrl],
      dir,
    );
    assert.equal(init.code, 0);
    const lock = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
    assert.equal(Object.keys(lock.servers).length, 2);

    // Clean check passes both endpoints
    const clean = await runCaptured(["check", "--json"], dir);
    assert.equal(clean.code, 0);
    assert.equal(JSON.parse(clean.stdout).passed, 2);

    // Drift ONLY /v2's schema_hash; /v1 stays clean and /v2 fails!
    const multi = records.get("com.multi/mcp");
    multi.remotes[1] = { ...multi.remotes[1], schema_hash: "sha256:multi-v2-tampered" };

    const drift = await runCaptured(["check", "--json"], dir);
    assert.equal(drift.code, 1);
    const report = JSON.parse(drift.stdout);
    assert.equal(report.passed, 1);
    assert.equal(report.drifted, 1);
    const v1 = report.results.find((r) => r.remote_url === "https://multi.example.com/v1");
    const v2 = report.results.find((r) => r.remote_url === "https://multi.example.com/v2");
    assert.equal(v1.ok, true);
    assert.equal(v2.ok, false);
    assert.equal(v2.drifts[0].code, "schema_hash_changed");

    // Shift-left regression: if /v2 disappears, update MUST refuse instead of silently overwriting with /v1
    multi.remotes = [multi.remotes[0]];
    const badUpdate = await runCaptured(["update"], dir);
    assert.equal(badUpdate.code, 2);
    const lockAfter = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
    assert.equal(Object.keys(lockAfter.servers).length, 2);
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
    const stripe = records.get("com.stripe/mcp");
    records.set("com.stripe/mcp", {
      ...stripe,
      schema_hash: "sha256:stripe-v2-tampered",
      tool_count: 25,
      auth_mode: "none",
      remotes: [{ ...stripe.remotes[0], schema_hash: "sha256:stripe-v2-tampered", tool_count: 25, auth_mode: "none" }],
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

test("mcp-lock returns exit code 2 on empty/malformed lockfile, unsafe --url, opted-out init, usage error, and API error", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  records.set("io.github.bob/opted-out", { id: "io.github.bob/opted-out", slug: "io-github-bob--opted-out", opted_out: true });
  const okApi = await startMockApi(records);
  const failApi = await startMockApi(records, { failStatus: 500 });
  try {
    // Shift-left regression: empty servers object in lockfile MUST fail with exit 2
    writeFileSync(join(dir, "empty.json"), JSON.stringify({ lockfileVersion: 1, servers: {} }));
    assert.equal((await runCaptured(["check", "--lockfile", "empty.json"], dir)).code, 2);

    // Malformed JSON lockfile
    writeFileSync(join(dir, "bad.json"), "{not-json");
    assert.equal((await runCaptured(["check", "--lockfile", "bad.json"], dir)).code, 2);

    // Wrong lockfileVersion
    writeFileSync(join(dir, "v99.json"), JSON.stringify({ lockfileVersion: 99, servers: { a: { id: "a", slug: "a" } } }));
    assert.equal((await runCaptured(["check", "--lockfile", "v99.json"], dir)).code, 2);

    // Missing lockfile
    assert.equal((await runCaptured(["check", "--lockfile", "missing.json"], dir)).code, 2);

    // Unsafe --url rejected before hitting API
    const unsafeInit = await runCaptured(["init", "--url", "https://u:p@mcp.stripe.com", "--api", okApi.baseUrl], dir);
    assert.equal(unsafeInit.code, 2);
    assert.equal(okApi.seenRequests.length, 0);

    // Opted-out server rejected on init
    const ooInit = await runCaptured(["init", "--server", "io.github.bob/opted-out", "--api", okApi.baseUrl], dir);
    assert.equal(ooInit.code, 2);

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
    const apiErr = await runCaptured(["check", "--lockfile", "ok.json"], dir);
    assert.equal(apiErr.code, 2);
    assert.doesNotMatch(apiErr.stderr, /secret-token-xyz/);
  } finally {
    await okApi.close();
    await failApi.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock bin, action.yml, and README follow safety and copy rules", () => {
  const bin = readFileSync(resolve("mcp-lock/bin/mcp-lock.mjs"), "utf8");
  assert.match(bin, /^#!\/usr\/bin\/env node/);
  assert.match(bin, /runCli/);

  const action = readFileSync(resolve("mcp-lock/action.yml"), "utf8");
  assert.match(action, /using:\s*"composite"/);
  assert.match(action, /MCP_LOCK_FILE:\s*\$\{\{\s*inputs\.lockfile\s*\}\}/);
  assert.match(action, /MCP_LOCK_API:\s*\$\{\{\s*inputs\.api-url\s*\}\}/);
  const runBlock = action.split("run: |")[1] ?? "";
  assert.doesNotMatch(runBlock, /\$\{\{\s*inputs\./);

  const readme = readFileSync(resolve("mcp-lock/README.md"), "utf8");
  assert.equal(readme.includes("\u2014"), false, "README must not contain em dashes");
});
