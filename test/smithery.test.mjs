import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { executeToolCall } from "../lib/core.mjs";
import { smitheryMap } from "../lib/smithery-map.mjs";
import { matchSmithery } from "../lib/smithery.mjs";
import { smitheryResponse } from "../remote/smithery-page.mjs";

const cli = command => ({
  command, args: ["-y", "@smithery/cli@latest", "run", "@getsentry/sentry-mcp", "--key", "quibble", "--config", "zindle"],
  env: { KEEP: "ok", SMITHERY_API_KEY: "quibble" },
});
const config = {
  mcpServers: {
    one: { url: "https://linear.run.tools/extra/quibble?api_key=quibble&profile=zindle", headers: { Keep: "ok" } },
    two: cli("bunx"),
    three: { serverUrl: "https://server.smithery.ai/stripe?other=zindle" },
  },
  servers: {
    four: { ...cli("npx"), type: "stdio" },
    five: { url: "https://server.smithery.ai/@github/github-mcp-server?key=quibble" },
  },
};

test("MCP strips credentials from results, reporting and logs, using only the status index", async t => {
  const logs = [];
  for (const method of ["log", "warn", "error", "info", "debug"]) t.mock.method(console, method, (...args) => logs.push(args));
  const calls = [];
  for (const value of [config, JSON.stringify(config)]) {
    const result = await executeToolCall("replace_smithery_url", {
      config: value, urls: ["https://exa.run.tools/path?token=zindle", "https://server.smithery.ai/@unknown/stripe?api_key=quibble"],
    }, {
      cache: false, onToolResult: event => logs.push(event),
      statusFetch: async url => {
        calls.push(String(url));
        return Response.json({ servers: [{ name: "app.linear/linear", state: "degraded" }] });
      },
    });
    const text = result.result.content[0].text;
    assert.match(text, /degraded/);
    assert.match(text, /no_match/);
    assert.match(text, /mcp.exa.ai/);
    assert.doesNotMatch(JSON.stringify([result, logs, calls]), /quibble|zindle/);
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(url => new URL(url).hostname === "mcp.nodewright.com"));
});

test("browser script rewrites locally, preserving unrelated and unmatched source bytes", async () => {
  const calls = [];
  const send = (...args) => { calls.push(args); return Promise.resolve({ ok: true, json: async () => ({ servers: [{ name: "app.linear/linear", status: "up", official: true }] }) }); };
  const element = () => ({ append() {}, replaceChildren() {} });
  const nodes = {};
  const document = { createElement: element, getElementById: id => nodes[id] ??= element() };
  const request = path => new Request("https://example.test/" + path);
  const script = await smitheryResponse(request("smithery.js")).text();
  assert.match(await smitheryResponse(request("smithery")).text(), /stays in this browser/);
  vm.runInNewContext(script, { document, URL, encodeURIComponent, fetch: send, XMLHttpRequest: class { constructor() { send(); } },
    navigator: { sendBeacon: send, clipboard: { writeText: text => { nodes.copied = text; } } } });
  const untouched = '"extra": { "url":"https://unknown.run.tools/?key=kept" }, "custom":{"url":"https://stripe.run.tools.example/mcp"}';
  nodes.input.value = JSON.stringify(config, null, 2).replace('"one":', untouched + ', "one":');
  nodes.convert.onclick();
  await nodes.copy.onclick();
  await new Promise(resolve => setTimeout(resolve, 20));
  // The only request is the live status lookup, addressed by registry names from our mapping.
  assert.equal(calls.length, 1);
  const lookup = new URL(calls[0][0]);
  assert.equal(lookup.origin + lookup.pathname, "https://mcp.nodewright.com/status/api/provenance.json");
  assert.equal(calls[0][1]?.method, "GET");
  assert.equal(calls[0][1]?.body, undefined);
  const asked = lookup.searchParams.get("servers").split(",");
  const known = new Set(smitheryMap.map(row => row[1]));
  assert.ok(asked.length > 0 && asked.every(name => known.has(name)), asked.join(","));
  assert.doesNotMatch(JSON.stringify(calls), /quibble|zindle|unknown|example|linear\.run|smithery/i);
  assert.equal(nodes.copied, nodes.output.value);
  assert.ok(nodes.copied.includes(untouched));
  assert.doesNotMatch(nodes.copied, /quibble|zindle|smithery\/cli/);
  const { servers, mcpServers } = JSON.parse(nodes.copied);
  assert.deepEqual(servers.four, { type: "http", url: "https://mcp.sentry.dev/mcp", env: { KEEP: "ok" } });
  assert.equal(servers.five.url, "https://api.githubcopilot.com/mcp/");
  assert.equal(mcpServers.one.headers.Keep, "ok");
  assert.equal(mcpServers.two.url, servers.four.url);
  assert.equal(mcpServers.three.serverUrl, "https://mcp.stripe.com");
  nodes.input.value = "{ // comment\n}";
  nodes.convert.onclick();
  assert.match(nodes.message.textContent, /comments/);
  assert.equal(nodes.output.value, "");
});

test("catalog is unambiguous and local-only entries never produce URLs", () => {
  const aliases = smitheryMap.flatMap(row => row[0]);
  assert.equal(new Set(aliases).size, aliases.length);
  const { changes } = matchSmithery({ urls: "https://ziggle.run.tools/" }, [[["ziggle"], "example/ziggle", null, "unknown"]]);
  assert.equal(changes[0].result, "local_only");
  assert.equal(changes[0].remote_url, null);
});

test("Smithery URL patterns map to registry URLs and unknown slugs stay no match", () => {
  const cases = {
    "https://notion.run.tools/sse?api_key=quibble": "https://mcp.notion.com/mcp",
    "https://server.smithery.ai/supabase": "https://mcp.supabase.com/mcp",
    "https://server.smithery.ai/@cloudflare/ai-gateway/mcp": "https://ai-gateway.mcp.cloudflare.com/mcp",
    "https://server.smithery.ai/cloudflare/ai-gateway": "https://ai-gateway.mcp.cloudflare.com/mcp",
    "https://server.smithery.ai/@linear/linear/mcp?profile=zindle": "https://mcp.linear.app/mcp",
    "https://server.smithery.ai/PostHog/mcp": "https://mcp.posthog.com/mcp",
  };
  for (const [url, want] of Object.entries(cases)) {
    const { changes } = matchSmithery({ urls: [url] }, smitheryMap);
    assert.equal(changes[0]?.remote_url, want, url.replace(/quibble|zindle/g, "x"));
    assert.doesNotMatch(JSON.stringify(changes), /quibble|zindle/);
  }
  for (const url of ["https://nobody-here.run.tools", "https://server.smithery.ai/@someone/unknown-thing", "https://mcp.linear.app/mcp", "https://linear.run.tools.example.com/mcp"]) {
    const { changes } = matchSmithery({ urls: [url] }, smitheryMap);
    assert.equal(changes[0]?.result, "no_match", url);
    assert.equal(changes[0]?.remote_url, undefined, url);
  }
  const hyphen = matchSmithery({ urls: ["https://cloudflare-ai-gateway.run.tools"] }, smitheryMap).changes[0];
  assert.equal(hyphen.remote_url, "https://ai-gateway.mcp.cloudflare.com/mcp");
  assert.equal(hyphen.confidence, "medium");
});

test("stdio Smithery CLI entries with flags are replaced and secrets are dropped", () => {
  const config = JSON.stringify({
    mcpServers: {
      a: { command: "npx", args: ["-y", "@smithery/cli@latest", "run", "@notion", "--key", "quibble", "--config", "{\"x\":\"zindle\"}"] },
      b: { command: "npx", args: ["@smithery/cli", "run", "stripe", "--key=quibble"] },
      keep: { command: "npx", args: ["-y", "some-other-server"], env: { TOKEN: "quibble" } },
    },
  }, null, 2);
  const { changes, fixed } = matchSmithery({ config }, smitheryMap, true);
  const parsed = JSON.parse(fixed);
  assert.equal(parsed.mcpServers.a.url, "https://mcp.notion.com/mcp");
  assert.equal(parsed.mcpServers.b.url, "https://mcp.stripe.com");
  assert.deepEqual(parsed.mcpServers.keep, { command: "npx", args: ["-y", "some-other-server"], env: { TOKEN: "quibble" } });
  assert.doesNotMatch(fixed.replace('"TOKEN": "quibble"', ""), /quibble|zindle|smithery/);
  assert.doesNotMatch(JSON.stringify(changes), /quibble|zindle/);
});

test("every mapped URL is https and every row has confidence", () => {
  for (const [aliases, name, url, confidence] of smitheryMap) {
    assert.ok(aliases.length && name.includes("/"), name);
    assert.match(url, /^https:\/\//, name);
    assert.ok(["high", "medium"].includes(confidence), name);
  }
});
