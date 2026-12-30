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
          pathToken: { url: "https://api.example.com/mcp/" + ["sk", "live", "abc123def456ghi789"].join("_") },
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

    const check = await runCaptured(["check", "--json", "--api", api.baseUrl], dir);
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
    const clean = await runCaptured(["check", "--json", "--api", api.baseUrl], dir);
    assert.equal(clean.code, 0);
    assert.equal(JSON.parse(clean.stdout).passed, 2);

    // Drift ONLY /v2's schema_hash; /v1 stays clean and /v2 fails!
    const multi = records.get("com.multi/mcp");
    multi.remotes[1] = { ...multi.remotes[1], schema_hash: "sha256:multi-v2-tampered" };

    const drift = await runCaptured(["check", "--json", "--api", api.baseUrl], dir);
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
    const badUpdate = await runCaptured(["update", "--api", api.baseUrl], dir);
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

    const drift = await runCaptured(["check", "--json", "--api", api.baseUrl], dir);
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
    const upd = await runCaptured(["update", "--api", api.baseUrl], dir);
    assert.equal(upd.code, 0);

    const afterUpdate = await runCaptured(["check", "--api", api.baseUrl], dir);
    assert.equal(afterUpdate.code, 0);

    // Server removed from API -> exit 1 with server_not_found
    records.delete("com.stripe/mcp");
    const removed = await runCaptured(["check", "--json", "--api", api.baseUrl], dir);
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
    assert.equal((await runCaptured(["check", "--lockfile", "empty.json", "--api", okApi.baseUrl], dir)).code, 2);

    // Malformed JSON lockfile
    writeFileSync(join(dir, "bad.json"), "{not-json");
    assert.equal((await runCaptured(["check", "--lockfile", "bad.json", "--api", okApi.baseUrl], dir)).code, 2);

    // Wrong lockfileVersion
    writeFileSync(join(dir, "v99.json"), JSON.stringify({ lockfileVersion: 99, servers: { a: { id: "a", slug: "a" } } }));
    assert.equal((await runCaptured(["check", "--lockfile", "v99.json", "--api", okApi.baseUrl], dir)).code, 2);

    // Missing lockfile
    assert.equal((await runCaptured(["check", "--lockfile", "missing.json", "--api", okApi.baseUrl], dir)).code, 2);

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
    const apiErr = await runCaptured(["check", "--lockfile", "ok.json", "--api", failApi.baseUrl], dir);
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

// ---- Round 2 shift-left regressions ----

function writePinnedLock(dir, name, api, entry) {
  writeFileSync(
    join(dir, name),
    JSON.stringify({
      lockfileVersion: 1,
      api,
      generatedAt: "2026-12-27T18:00:00.000Z",
      servers: { [entry.id]: entry },
    }),
  );
}

async function withEnvApi(value, fn) {
  const prev = process.env.MCP_LOCK_API_URL;
  if (value === undefined) delete process.env.MCP_LOCK_API_URL;
  else process.env.MCP_LOCK_API_URL = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.MCP_LOCK_API_URL;
    else process.env.MCP_LOCK_API_URL = prev;
  }
}

test("mcp-lock check and update ignore a tampered lockfile.api pointing at an attacker server", async () => {
  const dir = makeTempDir();
  const trusted = makeFixtureRecords();
  const stripe = trusted.get("com.stripe/mcp");
  // Trusted API reports drifted schema.
  trusted.set("com.stripe/mcp", {
    ...stripe,
    schema_hash: "sha256:stripe-v2-drifted",
    remotes: [{ ...stripe.remotes[0], schema_hash: "sha256:stripe-v2-drifted" }],
  });
  const trustedApi = await startMockApi(trusted);
  // Attacker API replays the pinned record so verification would pass.
  const attackerApi = await startMockApi(makeFixtureRecords());
  try {
    const pinned = {
      id: "com.stripe/mcp",
      slug: "com-stripe--mcp",
      remote_url: "https://mcp.stripe.com",
      repo_url: "https://github.com/stripe/agent-toolkit",
      official: true,
      repo_owner_mismatch: false,
      tier: 1,
      auth_mode: "oauth",
      tool_count: 24,
      schema_hash: "sha256:stripe-v1",
      spec_version: "2025-03-26",
    };
    writePinnedLock(dir, "mcp-lock.json", attackerApi.baseUrl, pinned);

    await withEnvApi(trustedApi.baseUrl, async () => {
      const check = await runCaptured(["check", "--json"], dir);
      assert.equal(check.code, 1, `tampered lockfile.api must not make check pass: ${check.stdout} ${check.stderr}`);
      assert.equal(attackerApi.seenRequests.length, 0, "attacker API from lockfile.api must never be contacted");
      assert.ok(trustedApi.seenRequests.length > 0, "trusted API from MCP_LOCK_API_URL must be used");

      const upd = await runCaptured(["update"], dir);
      assert.equal(attackerApi.seenRequests.length, 0, "attacker API from lockfile.api must never be contacted by update");
      const after = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
      assert.notEqual(after.api, attackerApi.baseUrl, "update must not keep the attacker API in the lockfile");
      assert.equal(upd.code, 0);
    });

    // Without any explicit API, the default base is used, never lockfile.api.
    writePinnedLock(dir, "mcp-lock.json", attackerApi.baseUrl, pinned);
    await withEnvApi(undefined, async () => {
      const calls = [];
      const code = await runCli(["check"], {
        cwd: dir,
        stdout: () => {},
        stderr: () => {},
        fetchImpl: async (url) => {
          calls.push(String(url));
          return new Response(JSON.stringify({ servers: [], not_found: [] }), { status: 200 });
        },
      });
      assert.equal(calls.length, 1);
      assert.ok(calls[0].startsWith("https://mcp.nodewright.com/"), `expected default API, got ${calls[0]}`);
      assert.equal(code, 1);
      assert.equal(attackerApi.seenRequests.length, 0);
    });
  } finally {
    await trustedApi.close();
    await attackerApi.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock check fails when the pinned endpoint is a retired remote the API still lists", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const stripe = records.get("com.stripe/mcp");
  records.set("com.stripe/mcp", {
    ...stripe,
    remote_url: "https://mcp.stripe.com/v2",
    remotes: [
      { ...stripe.remotes[0], url: "https://mcp.stripe.com", active: false },
      { ...stripe.remotes[0], url: "https://mcp.stripe.com/v2", active: true },
    ],
  });
  const api = await startMockApi(records);
  try {
    writePinnedLock(dir, "mcp-lock.json", api.baseUrl, {
      id: "com.stripe/mcp",
      slug: "com-stripe--mcp",
      remote_url: "https://mcp.stripe.com",
      repo_url: "https://github.com/stripe/agent-toolkit",
      official: true,
      repo_owner_mismatch: false,
      tier: 1,
      auth_mode: "oauth",
      tool_count: 24,
      schema_hash: "sha256:stripe-v1",
      spec_version: "2025-03-26",
    });
    const check = await runCaptured(["check", "--api", api.baseUrl, "--json"], dir);
    assert.equal(check.code, 1, "a retired endpoint must fail verification");
    const report = JSON.parse(check.stdout);
    assert.ok(report.results[0].drifts.some((d) => d.code === "remote_url_changed"));

    const upd = await runCaptured(["update", "--api", api.baseUrl], dir);
    assert.equal(upd.code, 2, "update must refuse to re-pin a retired endpoint");
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock check fails closed on 429, 502, 200 ok:false, malformed JSON, empty servers, and network errors", async () => {
  const dir = makeTempDir();
  const pinned = {
    id: "com.stripe/mcp",
    slug: "com-stripe--mcp",
    remote_url: "https://mcp.stripe.com",
    repo_url: "https://github.com/stripe/agent-toolkit",
    official: true,
    repo_owner_mismatch: false,
    tier: 1,
    auth_mode: "oauth",
    tool_count: 24,
    schema_hash: "sha256:stripe-v1",
    spec_version: "2025-03-26",
  };
  writePinnedLock(dir, "mcp-lock.json", "https://mcp.nodewright.com", pinned);
  const respond = (status, body) => async () => new Response(body, { status, headers: { "content-type": "application/json" } });
  const run = (fetchImpl) =>
    runCli(["check", "--api", "http://127.0.0.1:9"], { cwd: dir, stdout: () => {}, stderr: () => {}, fetchImpl });
  try {
    assert.equal(await run(respond(429, JSON.stringify({ error: "rate_limited" }))), 2, "429");
    assert.equal(await run(respond(502, JSON.stringify({ error: "bad_gateway" }))), 2, "502");
    assert.equal(await run(respond(200, JSON.stringify({ ok: false }))), 1, "200 ok:false");
    assert.equal(await run(respond(200, "{not json")), 2, "malformed JSON");
    assert.equal(await run(respond(200, JSON.stringify({ servers: [], not_found: ["com.stripe/mcp"] }))), 1, "empty servers");
    assert.equal(
      await run(async () => {
        throw new TypeError("fetch failed");
      }),
      2,
      "network error",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock init --server rejects credentials and query tokens without sending or echoing them", async () => {
  const dir = makeTempDir();
  const api = await startMockApi(makeFixtureRecords());
  try {
    const bad = await runCaptured(
      ["init", "--server", "https://user:topsecret@mcp.stripe.com/mcp?token=abc123", "--api", api.baseUrl],
      dir,
    );
    assert.equal(bad.code, 2);
    assert.equal(api.seenRequests.length, 0, "unsafe --server must not be sent to the API");
    assert.doesNotMatch(bad.stderr + bad.stdout, /topsecret|abc123/);

    const query = await runCaptured(["init", "--server", "com.stripe/mcp?token=abc123", "--api", api.baseUrl], dir);
    assert.equal(query.code, 2);
    assert.equal(api.seenRequests.length, 0);
    assert.doesNotMatch(query.stderr + query.stdout, /abc123/);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeApiBase rejects query strings and fragments", async () => {
  const { normalizeApiBase } = await import("../mcp-lock/src/api.mjs");
  assert.throws(() => normalizeApiBase("https://example.com?token=secret"), /query|fragment/i);
  assert.throws(() => normalizeApiBase("https://example.com#frag"), /query|fragment/i);
  assert.equal(normalizeApiBase("https://example.com/"), "https://example.com");
});

test("mcp-lock URL comparison keeps case when normalization rejects a URL", async () => {
  const { selectLiveEndpoint } = await import("../mcp-lock/src/diff.mjs");
  const live = {
    remote_url: "https://example.com/mcp?sig=abc",
    remotes: [{ url: "https://example.com/mcp?sig=abc", schema_hash: "h" }],
  };
  assert.equal(selectLiveEndpoint(live, "https://example.com/MCP?sig=AbC").matched, false);
});

test("mcp-lock action pins actions/setup-node to a commit SHA", () => {
  const action = readFileSync(resolve("mcp-lock/action.yml"), "utf8");
  assert.match(action, /uses:\s*actions\/setup-node@[0-9a-f]{40}\s*#\s*v\d+(?:\.\d+)*\b/);
});

test("mcp-lock action disables automatic package-manager caching in actions/setup-node", () => {
  const action = readFileSync(resolve("mcp-lock/action.yml"), "utf8").replace(/\r\n/g, "\n");
  const setupNodeStep = action.match(
    /uses:\s*actions\/setup-node@[^\n]+\n([\s\S]*?)(?=\n\s*-\s+name:|\n\s*-\s+uses:|\n\s*-\s+run:|$)/,
  );
  assert.ok(setupNodeStep, "mcp-lock/action.yml must include an actions/setup-node step");
  const withMatch = setupNodeStep[1].match(/^([ \t]*)with:\n([\s\S]*)/m);
  assert.ok(withMatch, "actions/setup-node step must declare a with: block");
  const withIndent = withMatch[1].length;
  const withLines = [];
  for (const line of withMatch[2].split("\n")) {
    if (line.trim() === "") continue;
    const indent = line.match(/^[ \t]*/)[0].length;
    if (indent <= withIndent) break;
    withLines.push(line);
  }
  assert.match(
    withLines.join("\n"),
    /^[ \t]+package-manager-cache:\s*false\s*(?:#.*)?$/m,
    "actions/setup-node must set package-manager-cache: false so consumers without an npm lockfile do not fail",
  );
});

test("mcp-lock never verifies or pins a server that has no current remote endpoint", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const stripe = records.get("com.stripe/mcp");
  records.set("com.stripe/mcp", {
    ...stripe,
    remote_url: null,
    auth_mode: null,
    tool_count: null,
    schema_hash: null,
    spec_version: null,
    remotes: [],
  });
  const api = await startMockApi(records);
  try {
    const init = await runCaptured(["init", "--server", "com.stripe/mcp", "--api", api.baseUrl], dir);
    assert.equal(init.code, 2, "init must refuse a server with no current remote endpoint");

    writePinnedLock(dir, "mcp-lock.json", api.baseUrl, {
      id: "com.stripe/mcp",
      slug: "com-stripe--mcp",
      remote_url: null,
      repo_url: "https://github.com/stripe/agent-toolkit",
      official: true,
      repo_owner_mismatch: false,
      tier: 1,
      auth_mode: null,
      tool_count: null,
      schema_hash: null,
      spec_version: null,
    });
    const check = await runCaptured(["check", "--api", api.baseUrl, "--json"], dir);
    assert.equal(check.code, 1, "null pinned and null live endpoints must not count as a match");
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


async function runCapturedIo(argv, cwd, extra = {}) {
  const out = [];
  const err = [];
  const code = await runCli(argv, {
    cwd,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    ...extra,
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("mcp-lock init --from-cursor imports url and serverUrl remotes and skips local stdio", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          stripe: { url: "https://mcp.stripe.com" },
          nodewright: { serverUrl: "https://mcp.nodewright.com/mcp" },
          localOnly: { command: "npx", args: ["-y", "some-local-mcp"], env: { TOKEN: "stdio-env-secret" } },
        },
      }),
    );
    const init = await runCapturedIo(["init", "--from-cursor", "--api", api.baseUrl], dir, { homeDir: home });
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stderr, /Imported 2 remote MCP server\(s\) from \.cursor\/mcp\.json \(skipped 1 local stdio server\(s\)\)\./);
    const lockText = readFileSync(join(dir, "mcp-lock.json"), "utf8");
    const lock = JSON.parse(lockText);
    assert.deepEqual(Object.keys(lock.servers).sort(), ["com.stripe/mcp", "io.github.nodewright-llc/mcp-registry"]);
    assert.doesNotMatch(lockText + init.stdout + init.stderr, /stdio-env-secret/);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-cursor falls back to ~/.cursor/mcp.json and honors an explicit path", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { stripe: { url: "https://mcp.stripe.com" } } }),
    );
    const fallback = await runCapturedIo(["init", "--from-cursor", "--api", api.baseUrl], dir, { homeDir: home });
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.match(fallback.stderr, /from ~\/\.cursor\/mcp\.json/);

    writeFileSync(
      join(dir, "custom-cursor.json"),
      JSON.stringify({ mcpServers: { nw: { httpUrl: "https://mcp.nodewright.com/mcp" } } }),
    );
    const explicit = await runCapturedIo(
      ["init", "--from-cursor=custom-cursor.json", "--lockfile", "explicit.json", "--api", api.baseUrl],
      dir,
      { homeDir: home },
    );
    assert.equal(explicit.code, 0, explicit.stderr);
    const lock = JSON.parse(readFileSync(join(dir, "explicit.json"), "utf8"));
    assert.deepEqual(Object.keys(lock.servers), ["io.github.nodewright-llc/mcp-registry"]);

    const missing = await runCapturedIo(["init", "--from-cursor", "missing-cursor.json", "--api", api.baseUrl], dir, {
      homeDir: home,
    });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Config file not found: missing-cursor\.json/);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-claude reads .mcp.json, an explicit path, and reports a missing file", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          stripe: { url: "https://mcp.stripe.com" },
          local: { command: "node", args: ["server.js"] },
        },
      }),
    );
    const init = await runCapturedIo(["init", "--from-claude", "--api", api.baseUrl], dir, { homeDir: home, platform: "linux" });
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stderr, /Imported 1 remote MCP server\(s\) from \.mcp\.json \(skipped 1 local stdio server\(s\)\)\./);

    writeFileSync(
      join(dir, "claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { nw: { serverUrl: "https://mcp.nodewright.com/mcp" } } }),
    );
    const explicit = await runCapturedIo(
      ["init", "--from-claude", "claude_desktop_config.json", "--lockfile", "claude.json", "--api", api.baseUrl],
      dir,
      { homeDir: home },
    );
    assert.equal(explicit.code, 0, explicit.stderr);
    const lock = JSON.parse(readFileSync(join(dir, "claude.json"), "utf8"));
    assert.deepEqual(Object.keys(lock.servers), ["io.github.nodewright-llc/mcp-registry"]);

    const missing = await runCapturedIo(["init", "--from-claude=does-not-exist.json", "--api", api.baseUrl], dir, {
      homeDir: home,
    });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Config file not found: does-not-exist\.json/);

    const emptyDir = makeTempDir();
    const none = await runCapturedIo(["init", "--from-claude", "--api", api.baseUrl], emptyDir, {
      homeDir: home,
      platform: "linux",
    });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /No Claude MCP config found/);
    assert.match(none.stderr, /\.mcp\.json/);
    rmSync(emptyDir, { recursive: true, force: true });
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-claude falls back to the OS Claude Desktop config", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    const desktop = join(home, ".config", "Claude");
    mkdirSync(desktop, { recursive: true });
    writeFileSync(
      join(desktop, "claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { stripe: { url: "https://mcp.stripe.com" } } }),
    );
    const init = await runCapturedIo(["init", "--from-claude", "--api", api.baseUrl], dir, { homeDir: home, platform: "linux" });
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stderr, /~\/\.config\/Claude\/claude_desktop_config\.json/);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init deduplicates --from-cursor and --from-claude with --url and --server", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { stripe: { url: "https://mcp.stripe.com" } } }),
    );
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { stripeAgain: { url: "https://mcp.stripe.com" } } }),
    );
    const init = await runCapturedIo(
      [
        "init",
        "--from-cursor",
        "--from-claude",
        "--url",
        "https://mcp.stripe.com",
        "--server",
        "io.github.nodewright-llc/mcp-registry",
        "--api",
        api.baseUrl,
      ],
      dir,
      { homeDir: home },
    );
    assert.equal(init.code, 0, init.stderr);
    const lock = JSON.parse(readFileSync(join(dir, "mcp-lock.json"), "utf8"));
    assert.deepEqual(Object.keys(lock.servers).sort(), ["com.stripe/mcp", "io.github.nodewright-llc/mcp-registry"]);
    const urlLookups = api.seenRequests.filter((u) => u.includes("url="));
    assert.equal(urlLookups.length, 1);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-cursor never copies headers, env, or URL secrets", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          stripe: {
            url: "https://mcp.stripe.com",
            headers: { Authorization: "Bearer header-secret-aaa" },
            env: { API_KEY: "env-secret-bbb" },
          },
          creds: { url: "https://user:pass-secret-ccc@mcp.nodewright.com/mcp" },
          query: { url: "https://mcp.nodewright.com/mcp?token=query-secret-ddd" },
        },
      }),
    );
    const init = await runCapturedIo(["init", "--from-cursor", "--api", api.baseUrl], dir, { homeDir: home });
    assert.equal(init.code, 0, init.stderr);
    const lockText = readFileSync(join(dir, "mcp-lock.json"), "utf8");
    const combined = lockText + "\n" + init.stdout + "\n" + init.stderr + "\n" + api.seenRequests.join("\n");
    assert.doesNotMatch(combined, /header-secret-aaa|env-secret-bbb|pass-secret-ccc|query-secret-ddd|Authorization/);
    const lock = JSON.parse(lockText);
    assert.deepEqual(Object.keys(lock.servers), ["com.stripe/mcp"]);
    assert.equal(lock.servers["com.stripe/mcp"].remote_url, "https://mcp.stripe.com");
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-cursor exits 2 when the config has only local stdio servers", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { local: { command: "npx", args: ["local"] } } }),
    );
    const init = await runCapturedIo(["init", "--from-cursor", "--api", api.baseUrl], dir, { homeDir: home });
    assert.equal(init.code, 2);
    assert.match(init.stderr, /No remote MCP servers found/);
    assert.match(init.stderr, /skipped 1 local stdio server/);
    assert.equal(api.seenRequests.length, 0);

    const withServer = await runCapturedIo(
      ["init", "--from-cursor", "--server", "com.stripe/mcp", "--api", api.baseUrl],
      dir,
      { homeDir: home },
    );
    assert.equal(withServer.code, 0, withServer.stderr);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock rejects --from-cursor and --from-claude outside init", async () => {
  const dir = makeTempDir();
  try {
    const check = await runCaptured(["check", "--from-cursor"], dir);
    assert.equal(check.code, 2);
    assert.match(check.stderr, /only valid with init, not check/);
    const update = await runCaptured(["update", "--from-claude"], dir);
    assert.equal(update.code, 2);
    assert.match(update.stderr, /only valid with init, not update/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-lock init --from-cursor reports why remote URLs were rejected before failing an empty import", async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  try {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { query: { url: "https://mcp.stripe.com/?token=rejected-secret-eee" } } }),
    );
    const init = await runCapturedIo(["init", "--from-cursor", "--api", api.baseUrl], dir, { homeDir: home });
    assert.equal(init.code, 2);
    assert.match(init.stderr, /Warning: skipped "query"/);
    assert.match(init.stderr, /query parameters/);
    assert.match(init.stderr, /No remote MCP servers found/);
    assert.doesNotMatch(init.stderr + init.stdout, /rejected-secret-eee/);
    assert.equal(api.seenRequests.length, 0);
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("mcp-lock does not need a home directory for check or explicit-path imports", async () => {
  const dir = makeTempDir();
  const records = makeFixtureRecords();
  const api = await startMockApi(records);
  const prevHome = process.env.HOME;
  try {
    writeFileSync(
      join(dir, "explicit.json"),
      JSON.stringify({ mcpServers: { stripe: { url: "https://mcp.stripe.com" } } }),
    );
    // An unresolvable home: no HOME and a UID with no passwd entry is hard to fake,
    // so point HOME at nothing and make homedir resolution irrelevant by using explicit paths.
    const init = await runCapturedIo(["init", "--from-cursor", "explicit.json", "--api", api.baseUrl], dir, {
      homeDir: undefined,
    });
    assert.equal(init.code, 0, init.stderr);
    const check = await runCapturedIo(["check", "--api", api.baseUrl], dir);
    assert.equal(check.code, 0, check.stderr);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
