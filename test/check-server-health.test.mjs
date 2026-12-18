// check_server_health: looks up one registry entry and probes only the remote
// URLs it lists. No network: fetch is mocked for both the registry and the
// remotes, and every SSRF rule is checked without a request being made.

import assert from "node:assert/strict";
import test from "node:test";

import { TOOLS, UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall, officialVendorsOf } from "../server.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import {
  MAX_PROBED_REMOTES,
  PROBE_TIMEOUT_MS,
  blockedAddressReason,
  blockedReason,
  createProbeCache,
  isOwnHostedEndpoint,
  parseIpv6,
  probeRemotes,
} from "../lib/health.mjs";

const OWN_ENDPOINT = "https://mcp.nodewright.com/mcp";
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";

function entry(name, remotes, { packages = [] } = {}) {
  return {
    server: { name, version: "1.0.0", title: name, description: "d", packages, remotes },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

let fetchQueue = Promise.resolve();
function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = original;
    }
  });
  fetchQueue = run.then(() => {}, () => {});
  return run;
}

// A registry that serves `record` for any server lookup, plus a remote handler.
// Records every remote probe (url and init) separately from registry calls.
function world(record, remoteHandler) {
  const probes = [];
  const registryCalls = [];
  const mock = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith(`${REGISTRY_ORIGIN}/`)) {
      registryCalls.push(href);
      if (record === null) return json({ detail: "not found" }, 404);
      return json(record);
    }
    probes.push({ url: href, init });
    return remoteHandler(href, init);
  };
  return { mock, probes, registryCalls };
}

function payloadOf(outcome) {
  assert.equal(outcome.error, undefined);
  const text = outcome.result.content[0].text;
  assert.equal(outcome.result.isError, false, text);
  assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`));
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

function check(args, options = {}) {
  return executeToolCall("check_server_health", args, { probeCache: createProbeCache(), ...options });
}

// ------------------------------------------------------------------ tool list

test("tools/list has check_server_health with read-only annotations and a required name", async () => {
  const tool = TOOLS.find((t) => t.name === "check_server_health");
  assert.ok(tool);
  assert.deepEqual(tool.annotations, {
    title: "Check MCP server health",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(tool.inputSchema.required, ["name"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["name", "version"]);
  assert.match(tool.description, /never takes a URL from you/);
  assert.ok(tool.description.length < 1200);
  const res = await handleMcpHttp(
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  const listed = (await res.json()).result.tools.find((t) => t.name === "check_server_health");
  assert.deepEqual(listed.annotations, {
    title: "Check MCP server health",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
});

// ------------------------------------------------------------------- SSRF

const BLOCKED_URLS = [
  ["http://mcp.example.com/mcp", /https only/],
  ["ftp://mcp.example.com/mcp", /https only/],
  ["https://user:pass@mcp.example.com/mcp", /credentials/],
  ["https://mcp.example.com:8080/mcp", /port 8080/],
  ["https://localhost/mcp", /internal or metadata/],
  ["https://LOCALHOST./mcp", /internal or metadata/],
  ["https://api.localhost/mcp", /internal hostname/],
  ["https://printer.local/mcp", /internal hostname/],
  ["https://svc.cluster.internal/mcp", /internal hostname/],
  ["https://metadata.google.internal/computeMetadata/v1/", /metadata|internal/],
  ["https://metadata.goog/", /metadata/],
  ["https://router.home.arpa/", /internal hostname/],
  ["https://intranet/mcp", /single-label/],
  ["https://127.0.0.1/mcp", /ipv4 loopback/],
  ["https://127.1/mcp", /ipv4 loopback/],
  ["https://0x7f000001/mcp", /ipv4 loopback/],
  ["https://2130706433/mcp", /ipv4 loopback/],
  ["https://10.1.2.3/mcp", /ipv4 private/],
  ["https://172.16.0.1/mcp", /ipv4 private/],
  ["https://172.31.255.255/mcp", /ipv4 private/],
  ["https://192.168.1.1/mcp", /ipv4 private/],
  ["https://100.64.0.1/mcp", /ipv4 cgnat/],
  ["https://100.100.100.200/mcp", /ipv4 cgnat/],
  ["https://169.254.169.254/latest/meta-data/", /ipv4 link-local/],
  ["https://0.0.0.0/mcp", /ipv4 this-network/],
  ["https://224.0.0.1/mcp", /ipv4 multicast/],
  ["https://240.0.0.1/mcp", /ipv4 reserved/],
  ["https://255.255.255.255/mcp", /ipv4 reserved/],
  ["https://192.0.2.10/mcp", /ipv4 documentation/],
  ["https://[::1]/mcp", /ipv6 loopback/],
  ["https://[0:0:0:0:0:0:0:1]/mcp", /ipv6 loopback/],
  ["https://[::]/mcp", /ipv6 unspecified/],
  ["https://[::ffff:127.0.0.1]/mcp", /ipv6 ipv4-mapped/],
  ["https://[::ffff:169.254.169.254]/mcp", /ipv6 ipv4-mapped/],
  ["https://[::ffff:8.8.8.8]/mcp", /ipv6 ipv4-mapped/],
  ["https://[fc00::1]/mcp", /ipv6 unique-local/],
  ["https://[fd12:3456::1]/mcp", /ipv6 unique-local/],
  ["https://[fe80::1]/mcp", /ipv6 link-local/],
  ["https://[ff02::1]/mcp", /ipv6 multicast/],
  ["https://[64:ff9b::a00:1]/mcp", /ipv6 nat64/],
  ["https://[2002:a00:1::1]/mcp", /ipv6 6to4/],
  ["https://[2001:db8::1]/mcp", /ipv6 documentation/],
  ["https://{tenant}.example.com/mcp", /template/],
  ["not a url", /invalid URL/],
  ["", /missing URL/],
];

test("blockedReason rejects every private, loopback, metadata, and non-https target", () => {
  for (const [url, reason] of BLOCKED_URLS) {
    const why = blockedReason(url);
    assert.ok(why, `${url} should be blocked`);
    assert.match(why, reason, url);
  }
});

test("blockedReason allows public https hosts and public IP literals", () => {
  for (const url of [
    "https://mcp.example.com/mcp",
    "https://mcp.example.com:443/mcp",
    "https://mcp.example.com:8443/mcp",
    "https://8.8.8.8/mcp",
    "https://172.32.0.1/mcp",
    "https://100.128.0.1/mcp",
    "https://[2606:4700:4700::1111]/mcp",
  ]) {
    assert.equal(blockedReason(url), null, url);
  }
});

test("IPv6 parsing expands :: and dotted tails", () => {
  assert.deepEqual(parseIpv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(parseIpv6("[::ffff:127.0.0.1]"), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
  assert.deepEqual(parseIpv6("::ffff:7f00:1"), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
  assert.deepEqual(parseIpv6("fe80::1%eth0"), [0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(parseIpv6("1:2:3"), null);
  assert.equal(parseIpv6("1::2::3"), null);
  assert.equal(parseIpv6("example.com"), null);
  assert.equal(blockedAddressReason("93.184.216.34"), null);
  assert.match(blockedAddressReason("fd00::5"), /unique-local/);
});

test("blocked remotes are never fetched; only registry-listed URLs are probed", async () => {
  const remotes = [
    { type: "streamable-http", url: "https://169.254.169.254/latest" },
    { type: "streamable-http", url: "http://mcp.example.com/mcp" },
    { type: "streamable-http", url: "https://[::1]/mcp" },
    { type: "streamable-http", url: "https://mcp.example.com/mcp" },
  ];
  const w = world(entry("io.github.someone/demo", remotes), async () => json({ jsonrpc: "2.0", id: 1, result: {} }));
  await withMockFetch(w.mock, async () => {
    // A url argument is ignored: only the registry entry's remotes are used.
    const body = payloadOf(await check({ name: "io.github.someone/demo", url: "https://10.0.0.1/" }));
    assert.deepEqual(w.probes.map((p) => p.url), ["https://mcp.example.com/mcp"]);
    assert.deepEqual(body.remotes.map((r) => r.authHint), ["blocked", "blocked", "blocked", "open"]);
    for (const r of body.remotes.slice(0, 3)) {
      assert.equal(r.reachable, false);
      assert.equal(r.httpStatus, null);
      assert.equal(typeof r.blockedReason, "string");
    }
    assert.deepEqual(body.summary, { listed: 4, probed: 1, reachable: 1, skipped: 0 });
  });
});

// ------------------------------------------------------------------- probes

test("a 200 answer is open and reachable; the probe is an unauthenticated MCP initialize POST", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }]),
    async () => json({ jsonrpc: "2.0", id: 1, result: {} }),
  );
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/demo" }));
    const [remote] = body.remotes;
    assert.equal(remote.url, "https://mcp.example.com/mcp");
    assert.equal(remote.transport, "streamable-http");
    assert.equal(remote.reachable, true);
    assert.equal(remote.httpStatus, 200);
    assert.equal(remote.authHint, "open");
    assert.equal(remote.cached, false);
    assert.ok(Number.isInteger(remote.latencyMs) && remote.latencyMs >= 0);
    assert.ok(!Number.isNaN(Date.parse(remote.checkedAt)));
    assert.equal(new Date(remote.checkedAt).toISOString(), remote.checkedAt);

    const { init } = w.probes[0];
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("accept"), "application/json, text/event-stream");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(JSON.parse(init.body).method, "initialize");
  });
});

test("an sse remote is probed with GET and Accept text/event-stream", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "sse", url: "https://mcp.example.com/sse" }]),
    async () => new Response("event: endpoint\ndata: /messages\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/demo" }));
    assert.equal(body.remotes[0].transport, "sse");
    assert.equal(body.remotes[0].authHint, "open");
    assert.equal(w.probes[0].init.method, "GET");
    assert.equal(new Headers(w.probes[0].init.headers).get("accept"), "text/event-stream");
    assert.equal(w.probes[0].init.body, undefined);
  });
});

test("401 with WWW-Authenticate Bearer is oauth; plain 401 and 403 are auth_required; 500 is http_error", async () => {
  const cases = [
    [401, { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"' }, "oauth"],
    [401, { "www-authenticate": "Bearer realm=\"mcp\"" }, "oauth"],
    [401, {}, "auth_required"],
    [401, { "www-authenticate": "Basic realm=\"x\"" }, "auth_required"],
    [403, {}, "auth_required"],
    [500, {}, "http_error"],
  ];
  for (const [status, headers, hint] of cases) {
    const w = world(
      entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }]),
      async () => new Response("nope", { status, headers }),
    );
    await withMockFetch(w.mock, async () => {
      const [remote] = payloadOf(await check({ name: "io.github.someone/demo" })).remotes;
      assert.equal(remote.authHint, hint, `${status} ${JSON.stringify(headers)}`);
      assert.equal(remote.reachable, status < 500, String(status));
      assert.equal(remote.httpStatus, status);
    });
  }
});

test("HTTP 5xx is not reachable; 2xx, 3xx, and 4xx are", async () => {
  const cases = [
    [200, true, "open"],
    [204, true, "open"],
    [302, true, "redirect"],
    [401, true, "auth_required"],
    [403, true, "auth_required"],
    [405, true, "http_error"],
    [429, true, "http_error"],
    [500, false, "http_error"],
    [503, false, "http_error"],
    [522, false, "http_error"],
  ];
  for (const [status, reachable, hint] of cases) {
    const w = world(
      entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }]),
      async () => new Response(null, { status, headers: status === 302 ? { location: "https://other.example/mcp" } : {} }),
    );
    await withMockFetch(w.mock, async () => {
      const body = payloadOf(await check({ name: "io.github.someone/demo" }));
      const [remote] = body.remotes;
      assert.equal(remote.httpStatus, status, String(status));
      assert.equal(remote.authHint, hint, String(status));
      assert.equal(remote.reachable, reachable, String(status));
      assert.equal(body.summary.reachable, reachable ? 1 : 0, String(status));
      assert.equal(body.summary.probed, 1, String(status));
    });
  }
});

test("a redirect is reported with the Location host only and is not followed", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }]),
    async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/?token=secret" } }),
  );
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/demo" }));
    const [remote] = body.remotes;
    assert.equal(remote.authHint, "redirect");
    assert.equal(remote.httpStatus, 302);
    assert.equal(remote.redirectHost, "169.254.169.254");
    assert.equal(w.probes.length, 1, "the redirect target is never requested");
    assert.equal(JSON.stringify(body).includes("token=secret"), false);
  });
});

test("a network failure is unreachable", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://down.example.com/mcp" }]),
    async () => {
      throw new TypeError("fetch failed");
    },
  );
  await withMockFetch(w.mock, async () => {
    const [remote] = payloadOf(await check({ name: "io.github.someone/demo" })).remotes;
    assert.equal(remote.authHint, "unreachable");
    assert.equal(remote.reachable, false);
    assert.equal(remote.httpStatus, null);
  });
});

test("a probe that outlasts the timeout reports authHint timeout", async () => {
  assert.equal(PROBE_TIMEOUT_MS, 4000);
  await withMockFetch(
    (url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
      }),
    async () => {
      const { results } = await probeRemotes([{ type: "streamable-http", url: "https://slow.example.com/mcp" }], {
        timeoutMs: 30,
        cache: createProbeCache(),
      });
      assert.equal(results[0].authHint, "timeout");
      assert.equal(results[0].reachable, false);
      assert.ok(results[0].latencyMs >= 0);
    },
  );
});

test("a second call within 5 minutes is served from the probe cache", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }]),
    async () => json({}),
  );
  let clock = 1_000_000;
  const probeCache = createProbeCache({ now: () => clock });
  await withMockFetch(w.mock, async () => {
    const first = payloadOf(await executeToolCall("check_server_health", { name: "io.github.someone/demo" }, { probeCache }));
    const second = payloadOf(await executeToolCall("check_server_health", { name: "io.github.someone/demo" }, { probeCache }));
    assert.equal(w.probes.length, 1);
    assert.equal(first.remotes[0].cached, false);
    assert.equal(second.remotes[0].cached, true);
    assert.equal(second.remotes[0].checkedAt, first.remotes[0].checkedAt);
    assert.equal(second.remotes[0].authHint, "open");
    clock += 300_001;
    const third = payloadOf(await executeToolCall("check_server_health", { name: "io.github.someone/demo" }, { probeCache }));
    assert.equal(third.remotes[0].cached, false);
    assert.equal(w.probes.length, 2, "expired after 5 minutes");
  });
});

test("the probe cache is bounded", () => {
  const cache = createProbeCache({ maxEntries: 3 });
  for (let i = 0; i < 10; i++) cache.set(`k${i}`, { i });
  assert.equal(cache.size, 3);
  assert.equal(cache.get("k0"), undefined);
  assert.deepEqual(cache.get("k9"), { i: 9 });
});

test("at most 5 distinct remotes are probed, at most 3 at a time", async () => {
  assert.equal(MAX_PROBED_REMOTES, 5);
  const remotes = Array.from({ length: 8 }, (_, i) => ({ type: "streamable-http", url: `https://r${i}.example.com/mcp` }));
  remotes.push({ type: "streamable-http", url: "https://r0.example.com/mcp" }); // duplicate
  let active = 0;
  let peak = 0;
  const w = world(entry("io.github.someone/many", remotes), async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    return json({});
  });
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/many" }));
    assert.equal(w.probes.length, 5);
    assert.equal(body.remotes.length, 5);
    assert.equal(body.summary.skipped, 3);
    assert.equal(body.summary.listed, 9);
    assert.match(body.note, /first 5 distinct remotes/);
    assert.ok(peak <= 3, `peak concurrency ${peak}`);
  });
});

test("a hostname that resolves to a private address is blocked when a resolver is given", async () => {
  const w = world(
    entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://rebind.example.com/mcp" }]),
    async () => json({}),
  );
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/demo" }, { resolveHost: async () => ["93.184.216.34", "10.0.0.5"] }));
    assert.equal(body.remotes[0].authHint, "blocked");
    assert.match(body.remotes[0].blockedReason, /resolves to ipv4 private/);
    assert.equal(w.probes.length, 0);
  });
});

test("a resolver error, an empty answer, or no answer blocks the probe (fail closed)", async () => {
  const cases = [
    [async () => { throw new Error("ENOTFOUND"); }, /hostname lookup failed/],
    [async () => [], /hostname lookup returned no addresses/],
    [async () => undefined, /hostname lookup returned no addresses/],
    [async () => null, /hostname lookup returned no addresses/],
  ];
  for (const [resolveHost, expected] of cases) {
    const w = world(
      entry("io.github.someone/demo", [{ type: "streamable-http", url: "https://dns.example.com/mcp" }]),
      async () => json({}),
    );
    await withMockFetch(w.mock, async () => {
      const body = payloadOf(await check({ name: "io.github.someone/demo" }, { resolveHost }));
      assert.equal(body.remotes[0].authHint, "blocked", String(expected));
      assert.match(body.remotes[0].blockedReason, expected);
      assert.equal(w.probes.length, 0);
    });
  }
});

// --------------------------------------------------------- server-level fields

test("a server with no remotes returns a clear note, not an error", async () => {
  const pkg = [{ registryType: "npm", identifier: "demo", version: "1.0.0", transport: { type: "stdio" } }];
  const w = world(entry("io.github.someone/local-only", [], { packages: pkg }), async () => json({}));
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/local-only" }));
    assert.deepEqual(body.remotes, []);
    assert.match(body.note, /local package only/);
    assert.equal(body.summary.listed, 0);
    assert.equal(w.probes.length, 0);
  });
});

test("isOwnHostedEndpoint matches only the configured https /mcp URL", () => {
  assert.equal(isOwnHostedEndpoint(OWN_ENDPOINT, OWN_ENDPOINT), true);
  assert.equal(isOwnHostedEndpoint("https://mcp.nodewright.com/mcp/", OWN_ENDPOINT), true);
  assert.equal(isOwnHostedEndpoint("https://MCP.Nodewright.com/mcp?x=1", OWN_ENDPOINT), true);
  assert.equal(isOwnHostedEndpoint("https://mcp.nodewright.com./mcp", OWN_ENDPOINT), true);
  assert.equal(isOwnHostedEndpoint(OWN_ENDPOINT, undefined), false);
  assert.equal(isOwnHostedEndpoint("https://mcp.example.com/mcp", OWN_ENDPOINT), false);
  assert.equal(isOwnHostedEndpoint("https://mcp.nodewright.com/health", OWN_ENDPOINT), false);
  assert.equal(isOwnHostedEndpoint("https://mcp.nodewright.com:8443/mcp", OWN_ENDPOINT), false);
  assert.equal(isOwnHostedEndpoint("http://mcp.nodewright.com/mcp", OWN_ENDPOINT), false);
  assert.equal(isOwnHostedEndpoint("https://127.0.0.1/mcp", "https://127.0.0.1/mcp"), true);
});

test("the hosted worker answers a probe of its own endpoint in process", async () => {
  const remotes = [{ type: "streamable-http", url: OWN_ENDPOINT }];
  const w = world(entry("io.github.nodewright-llc/mcp-registry", remotes), async () => {
    throw new Error("self fetch");
  });
  const cache = createProbeCache();
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(
      await check({ name: "io.github.nodewright-llc/mcp-registry" }, { ownEndpoint: OWN_ENDPOINT, probeCache: cache }),
    );
    assert.equal(w.probes.length, 0);
    assert.equal(body.official, true);
    assert.deepEqual(body.officialVendors, ["nodewright"]);
    assert.equal(body.publisher, "github.com/nodewright-llc");
    const remote = body.remotes[0];
    assert.equal(remote.url, OWN_ENDPOINT);
    assert.equal(remote.reachable, true);
    assert.equal(remote.httpStatus, 200);
    assert.equal(remote.authHint, "open");
    assert.equal(remote.redirectHost, null);
    assert.equal(remote.cached, false);
    assert.equal(typeof remote.latencyMs, "number");
    assert.ok(remote.latencyMs >= 0 && remote.latencyMs < 1000);
    assert.equal(body.summary.reachable, 1);
    assert.equal(body.summary.probed, 1);

    const again = payloadOf(
      await check({ name: "io.github.nodewright-llc/mcp-registry" }, { ownEndpoint: OWN_ENDPOINT, probeCache: cache }),
    );
    assert.equal(again.remotes[0].cached, true);
    assert.equal(again.remotes[0].httpStatus, 200);
    assert.equal(w.probes.length, 0);
  });
});

test("without ownEndpoint the hosted URL is fetched, and other URLs still are", async () => {
  const external = "https://mcp.example.com/mcp";
  const fetched = world(
    entry("io.github.nodewright-llc/mcp-registry", [{ type: "streamable-http", url: OWN_ENDPOINT }]),
    async () => json({ jsonrpc: "2.0", id: 1, result: {} }),
  );
  await withMockFetch(fetched.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.nodewright-llc/mcp-registry" }));
    assert.deepEqual(fetched.probes.map((probe) => probe.url), [OWN_ENDPOINT]);
    assert.equal(body.official, true);
    assert.equal(body.remotes[0].authHint, "open");
  });

  const other = world(
    entry("io.github.someone/demo", [
      { type: "streamable-http", url: external },
      { type: "streamable-http", url: "https://mcp.nodewright.com/health" },
    ]),
    async () => json({ jsonrpc: "2.0", id: 1, result: {} }),
  );
  await withMockFetch(other.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.someone/demo" }, { ownEndpoint: OWN_ENDPOINT }));
    assert.deepEqual(other.probes.map((probe) => probe.url), [external, "https://mcp.nodewright.com/health"]);
    assert.equal(body.remotes.every((remote) => remote.authHint === "open"), true);
  });
});

test("the own-endpoint short-circuit never skips the SSRF guard", async () => {
  const remotes = [{ type: "streamable-http", url: "https://127.0.0.1/mcp" }];
  const w = world(entry("io.github.someone/demo", remotes), async () => json({}));
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(
      await check({ name: "io.github.someone/demo" }, { ownEndpoint: "https://127.0.0.1/mcp" }),
    );
    assert.equal(body.remotes[0].authHint, "blocked");
    assert.match(body.remotes[0].blockedReason, /loopback/);
    assert.equal(w.probes.length, 0);
  });
});

test("nodewright is official for its exact namespace and a look-alike is not", () => {
  assert.deepEqual(officialVendorsOf("io.github.nodewright-llc/mcp-registry"), ["nodewright"]);
  assert.deepEqual(officialVendorsOf("io.github.nodewright/mcp-registry"), []);
  assert.deepEqual(officialVendorsOf("io.github.nodewright-llc/mcp-registry-test"), []);
});

test("official and officialVendors follow the exact allowlisted namespace rule", async () => {
  assert.deepEqual(officialVendorsOf("io.github.PagerDuty/pagerduty-mcp"), ["pagerduty"]);
  assert.deepEqual(officialVendorsOf("io.github.pagerdutyhq/pagerduty-mcp"), []);
  assert.deepEqual(officialVendorsOf("com.microsoft/esrp-oss-mcp-test"), []);
  assert.deepEqual(officialVendorsOf("com.atlassian/atlassian-mcp-server"), ["atlassian", "jira"]);
  const w = world(
    entry("io.github.PagerDuty/pagerduty-mcp", [{ type: "streamable-http", url: "https://mcp.pagerduty.example/mcp" }]),
    async () => new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } }),
  );
  await withMockFetch(w.mock, async () => {
    const body = payloadOf(await check({ name: "io.github.PagerDuty/pagerduty-mcp" }));
    assert.equal(body.name, "io.github.PagerDuty/pagerduty-mcp");
    assert.equal(body.publisher, "github.com/PagerDuty");
    assert.equal(body.official, true);
    assert.deepEqual(body.officialVendors, ["pagerduty"]);
    assert.equal(body.status, "active");
    assert.equal(body.remotes[0].authHint, "oauth");
    assert.ok(w.registryCalls[0].endsWith("/v0.1/servers/io.github.PagerDuty%2Fpagerduty-mcp/versions/latest"));
  });
});

test("a version argument is used for the lookup; an unknown server is an error", async () => {
  const w = world(entry("io.github.someone/demo", []), async () => json({}));
  await withMockFetch(w.mock, async () => {
    payloadOf(await check({ name: "io.github.someone/demo", version: "1.0.0" }));
    assert.ok(w.registryCalls[0].endsWith("/versions/1.0.0"));
  });
  const missing = world(null, async () => json({}));
  await withMockFetch(missing.mock, async () => {
    const outcome = await check({ name: "io.github.someone/missing" });
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.content[0].text, /Server not found/);
    const noName = await check({});
    assert.equal(noName.result.isError, true);
    assert.match(noName.result.content[0].text, /"name" is required/);
  });
});
