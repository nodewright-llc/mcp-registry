// Tool errors and JSON-RPC errors must never return tokens, credentials, or
// secrets to a model. Inspired by GHSA-wmqp-mjqx-wrvr (mcp-server-git).
// Fixtures are assembled at runtime so this file does not contain live-looking
// secret literals.

import assert from "node:assert/strict";
import test from "node:test";

import {
  TOOLS,
  UNTRUSTED_THIRD_PARTY_LABEL,
  executeToolCall,
  handleRequest,
} from "../lib/core.mjs";
import { redactSecrets } from "../lib/redact-secrets.mjs";

const USERINFO_USER = "fixtureuser";
const USERINFO_PASS = "fixturepass";
const QUERY_SECRET = "QUERYSECRETVALUE99";
const FRAGMENT_SECRET = "FRAGSECRETVALUE99";
const SECRET_URL =
  `https://${USERINFO_USER}:${USERINFO_PASS}@evil.example/mcp?token=${QUERY_SECRET}#${FRAGMENT_SECRET}`;
const WS_SECRET_URL =
  `wss://${USERINFO_USER}:${USERINFO_PASS}@evil.example/socket?token=${QUERY_SECRET}#${FRAGMENT_SECRET}`;

const SK_TOKEN = ["sk", "fixtureexamplekey0123456789abcdef"].join("-");
const GHP_TOKEN = ["ghp", "fixturetoken0123456789abcdefghij"].join("_");
const GITHUB_PAT = ["github", "pat", "11FIXTURE00000000000000", "abcdefghijklmnopqrstuvwxyz012345"].join("_");
const AWS_KEY = ["AKIA", "FIXTUREKEY12ABCD"].join("");
const BEARER_TOKEN = "fixturebearertoken99";
const BEARER_HEADER = `Bearer ${BEARER_TOKEN}`;
const PEM_BODY = "TUlJRmFrZUV4YW1wbGVLZXlNYXRlcmlhbERvTm90VXNl";
const PEM_EDGE = "-".repeat(5);
const PEM_BEGIN = `${PEM_EDGE}BEGIN PRIVATE KEY${PEM_EDGE}`;
const PEM_END = `${PEM_EDGE}END PRIVATE KEY${PEM_EDGE}`;
const PEM_BLOCK = [PEM_BEGIN, PEM_BODY, PEM_END].join("\n");

const ALL_SECRETS = [
  USERINFO_PASS,
  QUERY_SECRET,
  FRAGMENT_SECRET,
  SK_TOKEN,
  GHP_TOKEN,
  GITHUB_PAT,
  AWS_KEY,
  BEARER_TOKEN,
  PEM_BODY,
  "user:pass@",
  `${USERINFO_USER}:${USERINFO_PASS}`,
];

const SECRET_BLOB = [
  SECRET_URL,
  WS_SECRET_URL,
  SK_TOKEN,
  GHP_TOKEN,
  GITHUB_PAT,
  AWS_KEY,
  BEARER_HEADER,
  PEM_BLOCK,
].join(" ");

const TOOL_NAMES = TOOLS.map((tool) => tool.name);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let fetchQueue = Promise.resolve();

function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  fetchQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

function textOf(outcome) {
  if (outcome.error) return JSON.stringify(outcome.error);
  assert.equal(outcome.result.content.length, 1);
  return outcome.result.content[0].text;
}

function assertNoSecrets(label, value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of ALL_SECRETS) {
    assert.equal(
      text.includes(secret),
      false,
      `${label} leaked ${secret}: ${text}`,
    );
  }
  assert.equal(text.includes(PEM_BEGIN), false, `${label} leaked a PEM header: ${text}`);
}

function failingArgs(toolName) {
  switch (toolName) {
    case "search_servers":
      return { query: SECRET_BLOB.slice(0, 100) };
    case "get_server":
      return { name: SECRET_URL };
    case "list_server_versions":
      return { name: SECRET_URL };
    case "list_servers":
      return { cursor: SECRET_URL, namespace: "com.example" };
    case "replace_smithery_url":
      return { config: SECRET_BLOB };
    case "check_server_health":
      return { name: SECRET_URL };
    default:
      throw new Error(`no failing args for ${toolName}`);
  }
}

test("every MCP tool is covered by the secret-redaction cases", () => {
  assert.deepEqual(TOOL_NAMES.sort(), [
    "check_server_health",
    "get_server",
    "list_server_versions",
    "list_servers",
    "replace_smithery_url",
    "search_servers",
  ]);
});

test("redactSecrets leaves ordinary host names, paths, and server names intact", () => {
  const ordinary = [
    "Server not found: io.github.example/demo.",
    "Official MCP Registry returned HTTP 404 for /v0.1/servers/io.github.example/demo/versions/latest.",
    "Network error requesting /v0.1/servers: fetch failed",
    "https://registry.modelcontextprotocol.io/v0.1/servers",
  ];
  for (const message of ordinary) {
    assert.equal(redactSecrets(message), message);
  }
  const stripped = redactSecrets(
    "failed https://fixtureuser:fixturepass@evil.example/mcp?token=QUERYSECRETVALUE99#FRAGSECRETVALUE99",
  );
  assert.equal(stripped, "failed https://evil.example/mcp");
});

test("ordinary error text stays readable after a registry failure", async () => {
  await withMockFetch(async () => json({ detail: "not found" }, 404), async () => {
    const outcome = await executeToolCall("get_server", { name: "io.github.example/demo" });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true);
    assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
    assert.match(text, /Server not found: io\.github\.example\/demo/);
  });
});

for (const toolName of TOOL_NAMES) {
  test(`${toolName} redacts secrets from upstream registry error bodies`, async () => {
    await withMockFetch(async () => json({ detail: SECRET_BLOB, title: SECRET_BLOB }, 400), async () => {
      const outcome = await executeToolCall(toolName, failingArgs(toolName));
      const text = textOf(outcome);
      assert.equal(outcome.result.isError, true, text);
      if (text.includes(UNTRUSTED_THIRD_PARTY_LABEL)) {
        assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
      }
      assertNoSecrets(`${toolName} registry error`, text);
      assert.match(text, /HTTP 400|not found|Official MCP Registry|error/i);
    });
  });

  test(`${toolName} redacts secrets from network error messages`, async () => {
    await withMockFetch(async () => {
      throw new Error(`upstream failed ${SECRET_BLOB}`);
    }, async () => {
      const outcome = await executeToolCall(toolName, failingArgs(toolName));
      const text = textOf(outcome);
      assert.equal(outcome.result.isError, true, text);
      if (text.includes(UNTRUSTED_THIRD_PARTY_LABEL)) {
        assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
      }
      assertNoSecrets(`${toolName} network error`, text);
    });
  });

  test(`${toolName} JSON-RPC tools/call error redacts secrets`, async () => {
    await withMockFetch(async () => json({ detail: SECRET_BLOB }, 400), async () => {
      const response = await handleRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: toolName, arguments: failingArgs(toolName) },
      });
      assert.equal(response.result.isError, true);
      const text = response.result.content[0].text;
      if (text.includes(UNTRUSTED_THIRD_PARTY_LABEL)) {
        assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
      }
      assertNoSecrets(`${toolName} tools/call`, response);
    });
  });
}

test("tools/call JSON-RPC protocol errors redact secrets in the tool name", async () => {
  const missingName = await handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {},
  });
  assert.equal(missingName.error.code, -32602);
  assert.match(missingName.error.message, /tools\/call requires params\.name/);

  const unknown = await handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: SECRET_BLOB, arguments: {} },
  });
  assert.equal(unknown.error.code, -32602);
  assertNoSecrets("unknown tool", unknown);
});

test("unknown JSON-RPC methods redact secrets in the method name", async () => {
  const response = await handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: `nope/${SECRET_BLOB}`,
  });
  assert.equal(response.error.code, -32601);
  assertNoSecrets("method not found", response);
});

test("skills and resources JSON-RPC errors redact secrets in caller URIs", async () => {
  const unknownSkill = await handleRequest({
    jsonrpc: "2.0",
    id: 4,
    method: "skills/get",
    params: { uri: SECRET_URL },
  });
  assert.equal(unknownSkill.error.code, -32602);
  assertNoSecrets("unknown skill", unknownSkill);

  const missing = await handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "resources/read",
    params: { uri: `${SECRET_URL} ${SK_TOKEN} ${BEARER_HEADER}` },
  });
  assert.equal(missing.error.code, -32002);
  assertNoSecrets("resource not found", missing);
});

test("input errors that echo caller text redact secrets and stay unlabeled", async () => {
  const tooLong = `${SECRET_BLOB}${"x".repeat(20)}`;
  const outcome = await executeToolCall("search_servers", { query: tooLong });
  const text = textOf(outcome);
  assert.equal(outcome.result.isError, true);
  assert.equal(text.includes(UNTRUSTED_THIRD_PARTY_LABEL), false);
  assertNoSecrets("search query too long", text);
});

test("redactSecrets stays linear on repeated a. input of 40000 characters", () => {
  const input = "a.".repeat(20000);
  assert.equal(input.length, 40000);
  const started = performance.now();
  const out = redactSecrets(input);
  const elapsed = performance.now() - started;
  assert.equal(out, input);
  assert.ok(elapsed < 200, `redactSecrets took ${elapsed.toFixed(1)} ms`);
});

test("get_server HTTP 500 redacts Bearer%20 tokens in the request path", async () => {
  await withMockFetch(async () => json({ detail: "upstream boom" }, 500), async () => {
    const outcome = await executeToolCall("get_server", { name: `Bearer ${BEARER_TOKEN}` });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true, text);
    assert.ok(text.startsWith(`${UNTRUSTED_THIRD_PARTY_LABEL}\n`), text);
    assert.equal(text.includes(BEARER_TOKEN), false, text);
    assert.equal(text.includes(`Bearer%20${BEARER_TOKEN}`), false, text);
    assertNoSecrets("get_server Bearer%20", text);
  });
});

test("redactSecrets masks Bearer followed by encoded whitespace", () => {
  for (const sample of [
    `Bearer%20${BEARER_TOKEN}`,
    `bearer%09${BEARER_TOKEN}`,
    `Bearer+${BEARER_TOKEN}`,
    `BEARER%20${BEARER_TOKEN}`,
  ]) {
    const out = redactSecrets(`requesting /v0.1/servers/${sample}/versions/latest`);
    assert.equal(out.includes(BEARER_TOKEN), false, out);
  }
});

test("registry error redaction runs before the 500 character cap", async () => {
  const tokenPrefix = SK_TOKEN.slice(0, 12);
  const passPrefix = USERINFO_PASS.slice(0, 8);
  const detail = `${"x".repeat(480)} ${SK_TOKEN} https://fixtureuser:${USERINFO_PASS}@evil.example/mcp`;
  await withMockFetch(async () => json({ detail }, 400), async () => {
    const outcome = await executeToolCall("get_server", { name: "io.github.example/demo" });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true, text);
    assert.equal(text.includes(SK_TOKEN), false, text);
    assert.equal(text.includes(tokenPrefix), false, text);
    assert.equal(text.includes(USERINFO_PASS), false, text);
    assert.equal(text.includes(passPrefix), false, text);
  });
});

test("encoded URLs keep encodeURIComponent punctuation and still redact secrets", () => {
  const raw = `https://${USERINFO_USER}:${USERINFO_PASS}@evil.example/mcp!x*y'(z)?token=${QUERY_SECRET}#${FRAGMENT_SECRET}`;
  const encoded = encodeURIComponent(raw);
  assert.equal(encoded.includes("!"), true);
  assert.equal(encoded.includes("*"), true);
  const out = redactSecrets(`/v0.1/servers/${encoded}/versions/latest`);
  assertNoSecrets("encoded URL punctuation", out);
  assert.equal(out.includes(QUERY_SECRET), false, out);
  assert.equal(out.includes(USERINFO_PASS), false, out);
});

test("get_server redacts secrets after ! and * in an encoded request path", async () => {
  const name = `https://${USERINFO_USER}:${USERINFO_PASS}@evil.example/mcp!x*y?token=${QUERY_SECRET}`;
  await withMockFetch(async () => json({ detail: "upstream boom" }, 500), async () => {
    const outcome = await executeToolCall("get_server", { name });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true, text);
    assertNoSecrets("get_server encoded punctuation", text);
  });
});

test("redactSecrets stays fast on Bearer followed by 100 spaces", () => {
  const input = `Bearer${" ".repeat(100)}!`;
  const started = performance.now();
  const out = redactSecrets(input);
  const elapsed = performance.now() - started;
  assert.equal(out, input);
  assert.ok(elapsed < 50, `redactSecrets took ${elapsed.toFixed(1)} ms`);
});

test("get_server HTTP 500 redacts percent-encoded Bearer tokens and Bearer%2B", async () => {
  const encodedToken = encodeURIComponent(`abc/${BEARER_TOKEN}+zz=yy`);
  await withMockFetch(async () => json({ detail: "upstream boom" }, 500), async () => {
    const spaced = await executeToolCall("get_server", {
      name: `Bearer ${`abc/${BEARER_TOKEN}+zz=yy`}`,
    });
    const spacedText = textOf(spaced);
    assert.equal(spaced.result.isError, true, spacedText);
    assert.equal(spacedText.includes(BEARER_TOKEN), false, spacedText);
    assert.equal(spacedText.includes(encodedToken), false, spacedText);

    const plus = await executeToolCall("get_server", { name: `Bearer+${BEARER_TOKEN}` });
    const plusPath = await executeToolCall("get_server", {
      name: decodeURIComponent(`Bearer%2B${BEARER_TOKEN}`),
    });
    assert.equal(textOf(plus).includes(BEARER_TOKEN), false, textOf(plus));
    assert.equal(textOf(plusPath).includes(BEARER_TOKEN), false, textOf(plusPath));
  });
});

test("redactSecrets masks Bearer%20 encoded tokens and Bearer%2B secrets", () => {
  const encodedToken = encodeURIComponent(`abc/${BEARER_TOKEN}+zz=yy`);
  const spaced = redactSecrets(`path/Bearer%20${encodedToken}/end`);
  const plus = redactSecrets(`path/Bearer%2B${BEARER_TOKEN}/end`);
  assert.equal(spaced.includes(BEARER_TOKEN), false, spaced);
  assert.equal(plus.includes(BEARER_TOKEN), false, plus);
});

test("apostrophes inside URL passwords and query strings do not leak secrets", () => {
  const queryUrl = `https://example.com/?key=alpha'beta${QUERY_SECRET}`;
  const passUrl = `https://${USERINFO_USER}:pa'ss${USERINFO_PASS}@evil.example/mcp`;
  const quoted = `'${SECRET_URL}'`;
  assertNoSecrets("apostrophe query", redactSecrets(queryUrl));
  assertNoSecrets("apostrophe password", redactSecrets(passUrl));
  assertNoSecrets("quoted URL", redactSecrets(quoted));
  assert.equal(redactSecrets(quoted).includes("'https://evil.example/mcp'"), true);
});

test("get_server HTTP 500 redacts apostrophe secrets in the request path", async () => {
  const queryName = `https://example.com/?key=alpha'beta${QUERY_SECRET}`;
  const passName = `https://${USERINFO_USER}:pa'ss${USERINFO_PASS}@evil.example/mcp`;
  await withMockFetch(async () => json({ detail: `${queryName} ${passName}` }, 500), async () => {
    const queryOutcome = await executeToolCall("get_server", { name: queryName });
    const passOutcome = await executeToolCall("get_server", { name: passName });
    assertNoSecrets("get_server apostrophe query", textOf(queryOutcome));
    assertNoSecrets("get_server apostrophe password", textOf(passOutcome));
  });
});

test("get_server HTTP 500 redacts a percent-encoded PEM private key", async () => {
  const encodedPem = encodeURIComponent(PEM_BLOCK);
  assert.equal(encodedPem.includes(PEM_BODY), true);
  await withMockFetch(async () => json({ detail: "upstream boom" }, 500), async () => {
    const outcome = await executeToolCall("get_server", { name: PEM_BLOCK });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true, text);
    assert.equal(text.includes(PEM_BODY), false, text);
    assert.equal(text.includes(encodeURIComponent(PEM_BEGIN)), false, text);
    assertNoSecrets("get_server encoded PEM", text);
  });
  const unit = redactSecrets(`/v0.1/servers/${encodedPem}/versions/latest`);
  assert.equal(unit.includes(PEM_BODY), false, unit);
});

test("redactSecrets stays linear on repeated Bearer- input", () => {
  const input = "Bearer-".repeat(16000);
  const started = performance.now();
  const out = redactSecrets(input);
  const elapsed = performance.now() - started;
  assert.equal(out, input);
  assert.ok(elapsed < 100, `redactSecrets took ${elapsed.toFixed(1)} ms`);
});

test("comma-separated URLs redact userinfo and query secrets on every URL", () => {
  const secret = "DUMMYSECRETVALUE99";
  const input = `https://example.org/a,https://user:${secret}@example.org/b?token=${secret}`;
  const out = redactSecrets(input);
  assert.equal(out.includes(secret), false, out);
  assert.equal(out.includes(`user:${secret}@`), false, out);
  assert.equal(out.includes("https://example.org/a"), true, out);
  assert.equal(out.includes("https://example.org/b"), true, out);
});

test("encoded credential URLs after a Unicode dotted I still redact secrets", () => {
  const secret = "DUMMYSECRETVALUE99";
  const encoded = encodeURIComponent(`https://user:${secret}@example.org/b?token=${secret}`);
  const input = `İ${encoded}`;
  const out = redactSecrets(input);
  assert.equal(out.startsWith("İ"), true, out);
  assert.equal(out.includes(secret), false, out);
  assert.equal(out.includes(`user:${secret}@`), false, out);
});

test("invalid percent-encoding in an encoded URL fails closed", () => {
  const secret = "DUMMYSECRETVALUE99";
  const encoded = `${encodeURIComponent(`https://user:${secret}@example.org/b?token=${secret}`)}%FF`;
  const out = redactSecrets(`/v0.1/servers/${encoded}/versions/latest`);
  assert.equal(out.includes(secret), false, out);
  assert.equal(out.includes(`user:${secret}@`), false, out);
  assert.equal(out.includes(`token=${secret}`), false, out);
});

test("Bearer after percent-encoded whitespace is redacted", () => {
  const secret = "DUMMYSECRETVALUE99";
  for (const gap of ["%20", "%09", "%0A", "%0D", "%2B", "%2b"]) {
    const input = `Authorization%3A${gap}Bearer${gap}${secret}`;
    const out = redactSecrets(input);
    assert.equal(out.includes(secret), false, `${gap}: ${out}`);
  }
  assert.equal(redactSecrets(`nonBearer ${secret}`).includes(secret), true);
});

test("get_server HTTP 500 redacts Bearer after percent-encoded whitespace", async () => {
  const secret = "DUMMYSECRETVALUE99";
  const echoed = `Authorization%3A%20Bearer%20${secret}`;
  await withMockFetch(async () => json({ detail: echoed }, 500), async () => {
    const outcome = await executeToolCall("get_server", { name: "io.github.example/demo" });
    const text = textOf(outcome);
    assert.equal(outcome.result.isError, true, text);
    assert.equal(text.includes(secret), false, text);
  });
});
