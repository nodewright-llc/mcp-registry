import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { executeToolCall } from "../lib/core.mjs";
import { smitheryMap } from "../lib/smithery-map.mjs";
import { matchSmithery } from "../lib/smithery.mjs";
import { resetStatusCache } from "../lib/status-index.mjs";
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
  t.after(resetStatusCache);
  for (const value of [config, JSON.stringify(config)]) {
    resetStatusCache();
    const result = await executeToolCall("replace_smithery_url", {
      config: value, urls: ["https://exa.run.tools/path?token=zindle", "https://server.smithery.ai/@unknown/stripe?api_key=quibble"],
    }, {
      cache: false, onToolResult: event => logs.push(event),
      statusFetch: async url => {
        calls.push(String(url));
        return String(url).endsWith("/app-linear--linear.json")
          ? Response.json({ name: "app.linear/linear", state: "degraded", remotes: [] })
          : Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    const text = result.result.content[0].text;
    const byName = name => result.result.structuredContent.changes.find(change => change.name === name);
    assert.equal(byName("app.linear/linear").status, "degraded");
    assert.equal(byName("app.linear/linear").healthUnavailable, undefined);
    assert.equal(byName("ai.exa/exa").status, null);
    assert.equal(byName("ai.exa/exa").healthUnavailable.reason, "not_tracked");
    assert.match(text, /no_match/);
    assert.match(text, /mcp.exa.ai/);
    assert.doesNotMatch(JSON.stringify([result, logs, calls]), /quibble|zindle/);
  }
  assert.ok(calls.length > 0);
  assert.ok(calls.every(url => url.startsWith("https://mcp.nodewright.com/status/api/")));
  const events = logs.filter(event => event?.tool === "replace_smithery_url");
  assert.equal(events.length, 2);
  for (const event of events) assert.deepEqual(event.args, {});
});

test("browser script rewrites locally, preserving unrelated and unmatched source bytes", async () => {
  const calls = [];
  const send = (...args) => { calls.push(args); return Promise.resolve({ ok: true, json: async () => ({ servers: [{ name: "app.linear/linear", status: "up", official: true }] }) }); };
  const element = () => ({ append() {}, replaceChildren() {} });
  const nodes = {};
  const document = { createElement: element, getElementById: id => nodes[id] ??= element() };
  const request = path => new Request("https://example.test/" + path);
  const script = await smitheryResponse(request("smithery.js")).text();
  assert.match(await smitheryResponse(request("smithery")).text(), /We never send or save your pasted text or keys\. To show live status, the page asks our status service about the matched servers by their registry names\./);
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
  const aliases = smitheryMap.flatMap(row => Object.keys(row[0]));
  assert.equal(new Set(aliases).size, aliases.length);
  const hosts = smitheryMap.flatMap(([slugs]) => Object.keys(slugs).filter(slug => slugs[slug] !== "name" && slug.includes("/")))
    .map(slug => slug.replace("/", "-"));
  assert.equal(new Set(hosts).size, hosts.length);
  assert.ok(!aliases.includes("apollo"));
  const { changes } = matchSmithery({ urls: "https://ziggle.run.tools/" }, [[{ ziggle: "name" }, "example/ziggle", null, null]]);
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

const one = (url, catalog = smitheryMap) => matchSmithery({ urls: [url] }, catalog).changes[0];
const run = (args, extra = {}) => {
  const { changes, fixed } = matchSmithery({
    config: JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "@smithery/cli@latest", ...args], ...extra } } }),
  }, smitheryMap, true);
  return { change: changes[0], entry: JSON.parse(fixed).mcpServers.a, text: JSON.stringify(changes) + fixed };
};

test("every alias has evidence, and only a matching smithery.ai page makes it high", () => {
  const docs = readFileSync(new URL("../docs/smithery-replace.md", import.meta.url), "utf8").split("\n");
  const trim = url => url.replace(/\/$/, "");
  for (const [aliases, name, url] of smitheryMap) {
    assert.ok(Object.keys(aliases).length && name.includes("/"), name);
    assert.match(url, /^https:\/\//, name);
    const row = docs.find(line => line.includes(` | ${name} | ${url} | `));
    assert.ok(row, `${name} is in the docs`);
    const listed = new Map([...row.matchAll(/smithery\.ai\/servers\/(\S+) lists (\S+?)(?=;| \|)/g)].map(m => [m[1].toLowerCase(), trim(m[2])]));
    for (const [alias, evidence] of Object.entries(aliases)) {
      const want = !listed.has(alias) ? "name" : listed.get(alias) === trim(url) ? "page" : "differs";
      assert.equal(evidence, want, alias);
      const change = one("https://server.smithery.ai/" + (alias.includes("/") ? "@" : "") + alias);
      const confidence = want === "page" ? "high" : "medium";
      assert.equal(change.remote_url, url, alias);
      assert.equal(change.confidence, confidence, alias);
      assert.equal(/lists this vendor URL/.test(change.why), want === "page", alias);
      assert.ok(row.includes(`${alias}: ${confidence}`), `${alias} confidence in the docs`);
    }
  }
  for (const slug of ["@stripe/mcp", "@linear/linear", "@clerk/mcp-server", "@buildkite/buildkite-mcp-server", "@exa/exa", "@posthog/mcp",
    "@getsentry/sentry-mcp", "@planetscale/mcp-server", "google-compute", "huggingface", "paypal", "@sugra-systems/sugra-api"]) {
    assert.equal(one("https://server.smithery.ai/" + slug).confidence, "medium", slug);
  }
});

test("flags before the slug are skipped and never read as the slug", () => {
  const catalog = [[{ "acme/tool": "page" }, "com.example/tool", "https://mcp.example.com/mcp", null], ...smitheryMap];
  for (const flags of [["--profile", "notion"], ["--config", "stripe"], ["--client", "linear"], ["--key", "quibble"], ["-k", "stripe"],
    ["-kquibble"], ["--key=quibble"], ["--profile=notion"], ["--config=stripe"], ["--client=linear", "--key", "quibble"]]) {
    for (const args of [["run", ...flags, "@acme/tool"], [...flags, "run", "@acme/tool"]]) {
      const config = JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "@smithery/cli", ...args] } } });
      const { changes, fixed } = matchSmithery({ config }, catalog, true);
      assert.equal(changes[0].remote_url, "https://mcp.example.com/mcp", args.join(" "));
      assert.equal(changes[0].old, "@smithery/cli run @acme/tool");
      assert.doesNotMatch(JSON.stringify(changes) + fixed, /quibble/);
      const { change } = run(args);
      assert.equal(change.result, "no_match", args.join(" "));
      assert.equal(change.old, "@smithery/cli run @acme/tool");
    }
  }
});

test("no slug is guessed after an unknown flag or from a value that is not a slug", () => {
  for (const args of [["run", "--verbose", "stripe"], ["run", "--api-key", "quibble", "stripe"], ["run", "--key", "stripe"], ["run"],
    ["run", "{\"zindle\":1}", "stripe"], ["run", 7, "stripe"], ["run", "sk_quibble"], ["run", "a/b/quibble"], ["run", "--", "stripe"]]) {
    const { change } = run(args);
    assert.equal(change.result, "no_match", JSON.stringify(args));
    assert.equal(change.old, "@smithery/cli run");
    assert.equal("name" in change, false);
    assert.doesNotMatch(JSON.stringify(change), /quibble|zindle/);
  }
});

test("key values never appear in the output, wherever the key is", async () => {
  for (const args of [["run", "--key", "sk_quibble", "@notion"], ["run", "-k", "sk_quibble", "stripe"], ["run", "stripe", "-k", "sk_quibble"],
    ["run", "--key=sk_quibble", "@someone/unknown"], ["run", "@someone/unknown", "-k", "sk_quibble"], ["run", "-ksk_quibble", "@someone/unknown"],
    ["run", "--verbose", "--key", "sk_quibble", "stripe"], ["run", "@someone/unknown", "--api-key", "sk_quibble"]]) {
    const { change, text } = run(args);
    assert.equal(change.keyRemoved, true, args.join(" "));
    assert.doesNotMatch(text, /quibble/, args.join(" "));
    const response = await executeToolCall("replace_smithery_url", {
      config: { mcpServers: { a: { command: "npx", args: ["@smithery/cli", ...args] } } },
    }, { cache: false, statusFetch: async () => Response.json({ error: "not_found" }, { status: 404 }) });
    assert.equal(response.result.isError, false);
    assert.doesNotMatch(JSON.stringify(response), /quibble/);
  }
  for (const url of ["https://server.smithery.ai/sk_quibble", "https://server.smithery.ai/stripe/sk_quibble"]) {
    assert.equal(one(url).result, "no_match");
    assert.doesNotMatch(JSON.stringify(one(url)), /quibble/);
  }
});

test("the owner is never folded into a hyphenated name outside run.tools hosts", () => {
  for (const slug of ["@global/database", "@google/run", "@post/pulse-mcp-server", "@jam/mcp", "@notion/sse"]) {
    assert.equal(one("https://server.smithery.ai/" + slug).result, "no_match", slug);
    assert.equal(one("https://server.smithery.ai/" + slug + "/mcp").result, "no_match", slug);
    assert.equal(run(["run", slug]).change.result, "no_match", slug);
  }
  assert.equal(one("https://server.smithery.ai/cloudflare-ai-gateway").result, "no_match");
  assert.equal(one("https://server.smithery.ai/constructor").result, "no_match");
  const host = one("https://post-pulse-mcp-server.run.tools/mcp");
  assert.equal(host.name, "com.post-pulse/mcp-server");
  assert.equal(host.confidence, "medium");
  assert.match(host.why, /guessed/);
  // A name-only slug is already a guess, so its host spelling is not used.
  assert.equal(one("https://stripe-mcp.run.tools").result, "no_match");
  for (const { why } of [host, one("https://nobody.run.tools")]) assert.doesNotMatch(why, /verified/i);
});

test("full owner/name slugs win, and a bare slug may be followed by its transport path", () => {
  for (const url of ["https://server.smithery.ai/@edubase/mcp", "https://server.smithery.ai/edubase/mcp", "https://server.smithery.ai/@EduBase/MCP/mcp"]) {
    assert.equal(one(url).name, "io.github.EduBase/MCP", url);
    assert.equal(one(url).confidence, "high", url);
  }
  assert.equal(one("https://server.smithery.ai/jam/mcp").name, "dev.jam/jam");
  assert.equal(one("https://server.smithery.ai/apollo").result, "no_match");
  assert.equal(one("https://server.smithery.ai/@apolloio/apollo-mcp").name, "io.github.apolloio/apollo-mcp");
});

test("rewritten entries lose credential headers and say so", () => {
  const headers = { Authorization: "quibble", "X-API-Key": "quibble", "x-api-key": "quibble", "api-key": "quibble", apikey: "quibble", "X-Auth-Token": "quibble",
    Cookie: "quibble", "X-Client-Secret": "quibble", "X-Other": "Bearer quibble", Accept: "zindle" };
  const rewrite = entry => {
    const { changes, fixed } = matchSmithery({ config: JSON.stringify({ mcpServers: { a: entry } }) }, smitheryMap, true);
    return { change: changes[0], entry: JSON.parse(fixed).mcpServers.a };
  };
  const all = rewrite({ url: "https://stripe.run.tools", headers });
  assert.deepEqual(all.entry, { url: "https://mcp.stripe.com", headers: { Accept: "zindle" } });
  assert.equal(all.change.headersRemoved, true);
  assert.equal(all.change.keyRemoved, false);
  assert.deepEqual(rewrite({ url: "https://stripe.run.tools", headers: { Authorization: "quibble" } }).entry, { url: "https://mcp.stripe.com" });
  assert.equal(rewrite({ url: "https://stripe.run.tools", headers: { Accept: "zindle" } }).change.headersRemoved, false);
});

test("keyRemoved counts every flag and query parameter that can carry a credential", () => {
  for (const flags of [["-k", "quibble"], ["--key", "quibble"], ["--config", "{}"], ["--config={}"], ["--profile", "zindle"], ["--profile=zindle"]]) {
    assert.equal(run(["run", "stripe", ...flags]).change.keyRemoved, true, flags[0]);
  }
  assert.equal(run(["run", "stripe", "--client", "zindle"]).change.keyRemoved, false);
});

test("unmatched Smithery entries lose only their Smithery keys", () => {
  const source = {
    cli: { command: "npx", args: ["-y", "@smithery/cli", "run", "@someone/unknown", "--key", "quibble", "--profile", "zindle", "-k", "quibble", "--client", "ok"],
      env: { SMITHERY_API_KEY: "quibble", UPSTREAM_TOKEN: "zindle" } },
    url: { url: "https://unknown.run.tools/mcp", headers: { Authorization: "Bearer quibble", "x-api-key": "quibble", "X-Smithery-Key": "quibble", "X-Region": "zindle" } },
    plain: { url: "https://unknown.run.tools/mcp?api_key=zindle" },
    text: "https://unknown.run.tools/mcp?api_key=zindle",
    local: { command: "npx", args: ["-y", "made-up-server", "--key", "zindle"], env: { SMITHERY_API_KEY: "zindle", API_KEY: "zindle" }, headers: { Authorization: "zindle" } },
  };
  const { changes, fixed } = matchSmithery({ config: JSON.stringify({ mcpServers: source }, null, 2) }, smitheryMap, true);
  const out = JSON.parse(fixed).mcpServers;
  assert.deepEqual(out.cli, { command: "npx", args: ["-y", "@smithery/cli", "run", "@someone/unknown", "--profile", "zindle", "--client", "ok"], env: { UPSTREAM_TOKEN: "zindle" } });
  assert.deepEqual(out.url, { url: source.url.url, headers: { "X-Region": "zindle" } });
  for (const name of ["plain", "text", "local"]) assert.deepEqual(out[name], source[name], name);
  assert.doesNotMatch(fixed + JSON.stringify(changes), /quibble/);
  assert.deepEqual(changes.map(change => [change.result, change.keyRemoved === true]), [["no_match", true], ["no_match", true], ["no_match", false], ["no_match", false]]);

  const local = matchSmithery({ config: JSON.stringify({ servers: { a: { command: "npx", args: ["@smithery/cli", "run", "ziggle", "-k", "quibble"] } } }) },
    [[{ ziggle: "name" }, "example/ziggle", null, null]], true);
  assert.equal(local.changes[0].result, "local_only");
  assert.equal(local.changes[0].keyRemoved, true);
  assert.deepEqual(JSON.parse(local.fixed).servers.a.args, ["@smithery/cli", "run", "ziggle"]);
});

// Runs the served script with made-up page elements. respond answers the status lookup.
async function openPage(respond) {
  const element = () => ({ children: [], append(node) { this.children.push(node); }, replaceChildren() { this.children = []; } });
  const nodes = {};
  const document = { createElement: element, getElementById: id => nodes[id] ??= element() };
  const calls = [];
  vm.runInNewContext(await smitheryResponse(new Request("https://example.test/smithery.js")).text(),
    { document, URL, encodeURIComponent, navigator: {}, fetch: async url => { calls.push(new URL(url)); return respond(calls.at(-1)); } });
  return { calls, async convert(text) {
    nodes.input.value = text;
    nodes.convert.onclick();
    await new Promise(resolve => setTimeout(resolve, 10));
    const rows = nodes.rows.children.map(row => row.children.map(cell => cell.textContent));
    return { rows, message: nodes.message.textContent, output: nodes.output.value };
  } };
}

test("duplicate keys get a message that names the problem, on the page and in the tool", async () => {
  const text = '{"mcpServers": {\n"quibble": {"url": "https://stripe.run.tools"},\n"quibble": {"url": "https://example.com/mcp"}\n}}';
  const want = "The JSON has duplicate keys. The repeated key is on line 3. Rename or remove it and try again.";
  const page = await openPage(() => assert.fail("no lookup"));
  const shown = await page.convert(text);
  assert.equal(shown.message, want);
  assert.equal(shown.output, "");
  assert.equal((await page.convert('{"mcpServers": {"a": {"x": 1, "\\u0078": 2}}}')).message, want.replace("line 3", "line 1"));
  assert.match((await page.convert("{,}")).message, /^JSON error\. /);
  assert.equal((await page.convert("[]")).message, "Paste a JSON object with mcpServers or servers.");
  const { result } = await executeToolCall("replace_smithery_url", { config: text }, {});
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, want);
});

test("the page separates a failed status lookup from a server that is not tracked", async () => {
  const config = JSON.stringify({ mcpServers: { a: { url: "https://stripe.run.tools", headers: { Authorization: "quibble" } }, b: { url: "https://exa.run.tools?api_key=quibble" } } });
  const statuses = async respond => (await (await openPage(respond)).convert(config)).rows.map(row => row[3]);
  const none = ["Status unavailable", "Status unavailable"];
  assert.deepEqual(await statuses(() => { throw new Error("offline"); }), none);
  assert.deepEqual(await statuses(() => new Response("{}", { status: 503 })), none);
  assert.deepEqual(await statuses(() => new Response("oops")), none);
  assert.deepEqual(await statuses(() => Response.json({})), none);
  assert.deepEqual(await statuses(() => Response.json({ servers: [{ name: "com.stripe/mcp", status: "up" }] })), ["Reachable", "Not tracked"]);
  for (const [status, auth_mode, label] of [
    ["up", "oauth", "Reachable (sign-in required)"], ["up", "auth_required", "Reachable (sign-in required)"],
    ["degraded", "oauth", "Degraded"], ["down", null, "Not reachable"], ["unknown", null, "Unknown"],
  ]) {
    assert.deepEqual(await statuses(() => Response.json({ servers: [{ name: "com.stripe/mcp", status, auth_mode }] })), [label, "Not tracked"]);
  }
  const { rows } = await (await openPage(() => Response.json({ servers: [] }))).convert(config);
  assert.equal(rows[0][0], "https://stripe.run.tools (Headers with keys removed. Review before connecting.)");
  assert.equal(rows[1][0], "https://exa.run.tools (Smithery key removed)");

  const slugs = [...new Map(smitheryMap.map(row => [row[1], Object.keys(row[0])[0]])).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 52);
  const page = await openPage(() => Response.json({ servers: [] }));
  const many = await page.convert(JSON.stringify({ servers: Object.fromEntries(slugs.map(([name, slug]) => [name, { url: "https://server.smithery.ai/@" + slug }])) }));
  assert.equal(page.calls[0].searchParams.get("servers").split(",").length, 50);
  assert.deepEqual(many.rows.map(row => row[3]), [...Array(50).fill("Not tracked"), ...Array(2).fill("Status unavailable")]);
});

test("the page never writes HTML, and its headers stay locked down", async () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const responses = ["/smithery", "/smithery.js"].map(path => smitheryResponse(new Request("https://example.test" + path)));
  const served = await Promise.all(responses.map(response => response.text()));
  for (const source of [...served, read("../remote/smithery-client.mjs"), read("../remote/smithery-page.mjs"), read("../lib/smithery.mjs")]) {
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|setHTML|document\.write|DOMParser|createContextualFragment|srcdoc|\beval\b|new Function/);
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon/);
    assert.doesNotMatch(source, /[\u2013\u2014]/);
  }
  for (const { headers } of responses) {
    const csp = Object.fromEntries(headers.get("content-security-policy").split(";").map(part => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values];
    }));
    assert.deepEqual(csp["default-src"], ["'none'"]);
    assert.deepEqual(csp["connect-src"], ["https://mcp.nodewright.com"]);
    assert.deepEqual(csp["script-src"], ["'self'"]);
    assert.deepEqual(csp["form-action"], ["'none'"]);
    assert.doesNotMatch(headers.get("content-security-policy"), /cloudflareinsights/i);
    assert.equal(Object.keys(csp).some(name => /^(script-src-|img-src|frame-src|worker-src)/.test(name)), false);
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  }
});

test("only the executed package counts as Smithery", () => {
  for (const args of [
    ["-y", "other-server", "--label", "@smithery/cli", "run", "stripe"],
    ["--unknown", "@smithery/cli", "run", "stripe"],
    ["-p", "other-server", "@smithery/cli", "run", "stripe"],
    ["--package=other-server", "@smithery/cli", "run", "stripe"],
    ["--package", "@smithery/cli", "other-server", "run", "stripe"],
    ["-p", "@smithery/cli", "run", "stripe"],
  ]) {
    const config = JSON.stringify({ mcpServers: { a: { command: "npx", args } } }, null, 2);
    const { changes, fixed } = matchSmithery({ config }, smitheryMap, true);
    assert.deepEqual(changes, []);
    assert.equal(fixed, config);
  }
  for (const prefix of [["--yes", "@smithery/cli"], ["-p", "@smithery/cli", "smithery"],
    ["--package", "@smithery/cli@latest", "smithery"], ["--package=@smithery/cli", "smithery"]]) {
    const { entry } = run([], { args: [...prefix, "run", "stripe"] });
    assert.equal(entry.url, "https://mcp.stripe.com");
  }
});

test("client -keep survives while separate and attached keys are removed", () => {
  const args = ["run", "ziggle", "--client", "-keep"];
  const plain = run(args);
  assert.ok(!plain.change.keyRemoved);
  assert.deepEqual(plain.entry.args.slice(2), args);
  for (const key of [["-k", "quibble"], ["-kquibble"], ["-k=quibble"]]) {
    const { change, entry, text } = run([...args, ...key]);
    assert.equal(change.keyRemoved, true);
    assert.deepEqual(entry.args, plain.entry.args);
    assert.doesNotMatch(text, /quibble/);
  }
});

test("long and dotted slug parts stay out of CLI and URL reports", () => {
  for (const part of ["z-".repeat(32) + "z", "zig.zag.zug"]) {
    for (const slug of [part, "stripe/" + part, part + "/stripe"]) {
      for (const change of [run(["run", slug]).change, one("https://server.smithery.ai/" + slug)]) {
        assert.equal(change.result, "no_match");
        assert.ok(!change.old.includes(part));
      }
    }
  }
});

test("the trailing slash redirects to /smithery", () => {
  for (const method of ["GET", "HEAD"]) {
    const response = smitheryResponse(new Request("https://example.test/smithery/", { method }));
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), "https://example.test/smithery");
  }
});
