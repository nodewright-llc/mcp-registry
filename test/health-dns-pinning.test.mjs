// DNS rebinding: on Node, a health probe may connect only to the addresses that
// were checked. No request leaves this machine: sockets are intercepted before
// they connect, and answers come from a local HTTP server.

import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import test from "node:test";

import { createProbeCache, probeRemotes } from "../lib/health.mjs";
import { createNodeServer } from "../remote/node.mjs";

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:4700::1111";
const HOST = "rebind.example.com";
const REMOTES = [{ type: "streamable-http", url: `https://${HOST}/mcp?a=1` }];

// Every DNS lookup made while fn runs answers 127.0.0.1, like a rebinding
// attacker's second answer. Returns how many there were.
async function withRebindingDns(fn) {
  const original = dns.lookup;
  let lookups = 0;
  dns.lookup = (_hostname, options, callback) => {
    lookups++;
    const done = typeof options === "function" ? options : callback;
    if (options?.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
    else done(null, "127.0.0.1", 4);
  };
  try {
    await fn();
  } finally {
    dns.lookup = original;
  }
  return lookups;
}

// Resolves each socket's target the way Node does, records it, and refuses the
// connection, so nothing is contacted.
async function withInterceptedSockets(fn) {
  const original = net.Socket.prototype.connect;
  const targets = [];
  net.Socket.prototype.connect = function connect(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const lookup = options.lookup ?? dns.lookup;
    lookup(options.host, { all: true }, (err, records) => {
      targets.push({ host: options.host, servername: options.servername, error: err?.message, addresses: records?.map((r) => r.address) });
      process.nextTick(() => this.destroy(new Error("intercepted")));
    });
    return this;
  };
  try {
    await fn();
  } finally {
    net.Socket.prototype.connect = original;
  }
  return targets;
}

// Lets https.request run for real, but over a plain socket to a local server.
// Records the request options and the address the pinned lookup returned.
async function withLocalAnswer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const original = https.request;
  const seen = [];
  https.request = (url, options, callback) => {
    const record = { options };
    seen.push(record);
    return original(url, {
      ...options,
      // Without an agent, Node forgets that https defaults to port 443.
      agent: undefined,
      defaultPort: 443,
      createConnection: (connectOptions) => {
        connectOptions.lookup(connectOptions.host, {}, (err, address) => {
          record.error = err;
          record.address = address;
        });
        return net.connect(port, "127.0.0.1");
      },
    }, callback);
  };
  try {
    await fn(seen);
  } finally {
    https.request = original;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function probe(options = {}) {
  return probeRemotes(REMOTES, { cache: createProbeCache(), resolveHost: async () => [PUBLIC_V4], ...options });
}

test("rebinding: the connection uses the checked address, not a later 127.0.0.1 answer", async () => {
  let targets;
  let checks = 0;
  const lookups = await withRebindingDns(async () => {
    targets = await withInterceptedSockets(async () => {
      const { results } = await probe({ resolveHost: async () => { checks++; return [PUBLIC_V4, PUBLIC_V6]; } });
      assert.equal(results[0].authHint, "unreachable");
    });
  });
  assert.equal(checks, 1);
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0].addresses, [PUBLIC_V4, PUBLIC_V6]);
  assert.equal(targets[0].servername, HOST, "SNI and certificate checks keep the hostname");
  assert.equal(lookups, 0, "the hostname is never resolved a second time");
});

test("a private address is refused before any socket is opened", async () => {
  const targets = await withInterceptedSockets(async () => {
    for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "::ffff:127.0.0.1"]) {
      const { results } = await probe({ resolveHost: async () => [PUBLIC_V4, address] });
      assert.equal(results[0].authHint, "blocked", address);
    }
  });
  assert.equal(targets.length, 0);
});

test("the pinned lookup refuses a private address, honors family, and never asks DNS", async () => {
  await withLocalAnswer((_req, res) => res.end("{}"), async (seen) => {
    const addresses = [PUBLIC_V4, PUBLIC_V6];
    await probe({ resolveHost: async () => addresses });
    const { lookup } = seen[0].options;
    const ask = (options) => new Promise((resolve) => lookup(HOST, options, (err, address, family) => resolve({ err, address, family })));
    assert.deepEqual(await ask({ family: 6 }), { err: null, address: PUBLIC_V6, family: 6 });
    assert.deepEqual(await ask({ family: 4, all: true }), { err: null, address: [{ address: PUBLIC_V4, family: 4 }], family: undefined });
    // The checked list is copied, so changing the resolver's array has no effect.
    addresses[0] = "127.0.0.1";
    assert.equal((await ask({})).address, PUBLIC_V4);
  });
  // An address that turns private between the check and the connection.
  let reads = 0;
  const shifty = { toString: () => (reads++ === 0 ? PUBLIC_V4 : "127.0.0.1") };
  const targets = await withInterceptedSockets(async () => {
    const { results } = await probe({ resolveHost: async () => [shifty] });
    assert.equal(results[0].reachable, false);
  });
  assert.match(targets[0].error, /pinned address refused: ipv4 loopback/);
  assert.equal(targets[0].addresses, undefined);
});

test("a pinned probe sends the same request and reads status and headers", async () => {
  const requests = [];
  await withLocalAnswer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(401, { "www-authenticate": "Bearer", "content-type": "application/json" });
      res.end("{}");
    });
  }, async (seen) => {
    const { results } = await probe({ userAgent: "made-up-agent" });
    assert.equal(results[0].httpStatus, 401);
    assert.equal(results[0].authHint, "oauth");
    assert.equal(results[0].reachable, true);
    assert.equal(seen[0].address, PUBLIC_V4);
    assert.equal(seen[0].options.agent, false);
    assert.equal("rejectUnauthorized" in seen[0].options, false);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "/mcp?a=1");
  assert.equal(requests[0].headers.host, HOST);
  assert.equal(requests[0].headers["user-agent"], "made-up-agent");
  assert.equal(JSON.parse(requests[0].body).method, "initialize");
});

test("a pinned probe does not follow a redirect", async () => {
  let hits = 0;
  await withLocalAnswer((_req, res) => {
    hits++;
    res.writeHead(302, { location: "https://127.0.0.1/admin" });
    res.end();
  }, async () => {
    const { results } = await probe();
    assert.equal(results[0].authHint, "redirect");
    assert.equal(results[0].redirectHost, "127.0.0.1");
  });
  assert.equal(hits, 1);
});

test("a pinned probe times out, and does not wait for an endless body", async () => {
  await withLocalAnswer(() => {}, async () => {
    const { results } = await probe({ timeoutMs: 50 });
    assert.equal(results[0].authHint, "timeout");
  });
  await withLocalAnswer((_req, res) => { res.writeHead(200); res.write("x"); }, async () => {
    const { results } = await probe({ timeoutMs: 2000 });
    assert.equal(results[0].authHint, "open");
  });
});

test("an answer that closes without a response is unreachable, not a hang", async () => {
  await withLocalAnswer((req) => {
    req.socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: made-up\r\n\r\n");
  }, async () => {
    const { results } = await probe({ timeoutMs: 2000 });
    assert.equal(results[0].authHint, "unreachable");
  });
});

test("without node:https the probe fails closed instead of using fetch", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = process.getBuiltinModule;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response("{}"); };
  process.getBuiltinModule = undefined;
  try {
    const { results } = await probe();
    assert.equal(results[0].authHint, "unreachable");
    // With no resolver (the Workers) the probe still uses fetch.
    const worker = await probe({ resolveHost: undefined });
    assert.equal(worker.results[0].authHint, "open");
  } finally {
    globalThis.fetch = originalFetch;
    process.getBuiltinModule = originalGet;
  }
  assert.equal(fetched, 1);
});

test("the Node HTTP runner probes through the pinned connection", async () => {
  const originalFetch = globalThis.fetch;
  const server = createNodeServer({ resolveHost: async () => [PUBLIC_V4] });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(new URL(String(url)).hostname);
    return Response.json({
      server: { name: "io.github.someone/pinned", version: "1.0.0", description: "d", remotes: REMOTES },
      _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
    });
  };
  try {
    await withLocalAnswer((_req, res) => res.end("{}"), async (seen) => {
      const res = await originalFetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "check_server_health", arguments: { name: "io.github.someone/pinned" } },
        }),
      });
      assert.equal(res.status, 200);
      await res.text();
      assert.equal(seen.length, 1);
      assert.equal(seen[0].address, PUBLIC_V4);
    });
  } finally {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(fetched.includes(HOST), false);
});
