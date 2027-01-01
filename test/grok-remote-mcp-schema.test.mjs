// Grok Remote MCP rejects some JSON Schema that other MCP clients accept.
// Example tool names are made up.

import assert from "node:assert/strict";
import test from "node:test";

import { handleRequest } from "../lib/core.mjs";
import {
  MAX_GROK_REMOTE_MCP_TOOLS,
  checkGrokRemoteMcpTools,
  formatGrokSchemaFindings,
} from "../scripts/check-grok-remote-mcp-schema.mjs";

async function listedTools() {
  const response = await handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(response.error, undefined);
  assert.ok(Array.isArray(response.result?.tools), "tools/list returns tools");
  return response.result.tools;
}

function rulesOf(findings) {
  return [...new Set(findings.map((item) => item.rule))].sort();
}

// Planted schemas that Grok Remote MCP rejects. Kept inside the test so a
// later tools/list change cannot hide a checker regression.
const BAD_FIXTURE_TOOLS = [
  {
    name: "lantern_root_union",
    inputSchema: {
      anyOf: [
        { type: "string" },
        { type: ["object", "null"], properties: { q: { type: "string" } } },
      ],
    },
  },
  {
    name: "lantern_tuple_and_false",
    inputSchema: {
      type: "object",
      properties: {
        pair: { type: "array", items: [{ type: "string" }, { type: "integer" }] },
        banned: false,
      },
    },
  },
  {
    name: "lantern_empty_and_pattern",
    inputSchema: {
      type: "object",
      properties: {
        empty: { anyOf: [] },
        token: { type: "string", pattern: "^(foo)\\1$" },
        named: { type: "string", pattern: "^(?<word>a)\\k<word>$" },
        letter: { type: "string", pattern: "^\\p{L}+$" },
        not_letter: { type: "string", pattern: "^\\P{L}+$" },
        boundary: { type: "string", pattern: "\\bword\\b" },
        non_boundary: { type: "string", pattern: "\\Bword" },
      },
    },
    outputSchema: {
      oneOf: [],
      allOf: [],
    },
  },
];

test("planted bad schemas fail the Grok Remote MCP checker", () => {
  const { errors, warnings } = checkGrokRemoteMcpTools(BAD_FIXTURE_TOOLS);
  const report = formatGrokSchemaFindings(errors);
  assert.ok(errors.length > 0, "planted fixture must fail");
  assert.deepEqual(rulesOf(errors), [
    "empty-combinator",
    "false-property-schema",
    "input-root-null",
    "root-union-non-object",
    "root-union-null",
    "tuple-items-array",
    "unsupported-pattern",
  ]);
  assert.match(report, /lantern_root_union\.inputSchema\.anyOf\[0\]: root-union-non-object/);
  assert.match(report, /lantern_root_union\.inputSchema\.anyOf\[1\]: root-union-null/);
  assert.match(report, /lantern_tuple_and_false\.inputSchema\.properties\.pair\.items: tuple-items-array/);
  assert.match(report, /lantern_tuple_and_false\.inputSchema\.properties\.banned: false-property-schema/);
  assert.match(report, /lantern_empty_and_pattern\.inputSchema\.properties\.empty\.anyOf: empty-combinator/);
  assert.match(report, /lantern_empty_and_pattern\.outputSchema\.oneOf: empty-combinator/);
  assert.match(report, /lantern_empty_and_pattern\.outputSchema\.allOf: empty-combinator/);
  assert.match(report, /unsupported-pattern: pattern uses a rejected backreference/);
  assert.match(report, /unsupported-pattern: pattern uses a rejected named backreference/);
  assert.match(report, /unsupported-pattern: pattern uses a rejected unicode property escape/);
  assert.match(report, /unsupported-pattern: pattern uses a rejected word boundary/);
  assert.equal(warnings.length, 0);
});

test("more than 1,000 tools fails the Grok Remote MCP checker", () => {
  const tools = Array.from({ length: MAX_GROK_REMOTE_MCP_TOOLS + 1 }, (_, i) => ({
    name: `lantern_${i}`,
    inputSchema: { type: "object" },
  }));
  const { errors } = checkGrokRemoteMcpTools(tools);
  assert.deepEqual(rulesOf(errors), ["too-many-tools"]);
});

test("unenforced keywords warn and do not fail the Grok Remote MCP checker", () => {
  const { errors, warnings } = checkGrokRemoteMcpTools([
    {
      name: "lantern_unenforced",
      inputSchema: {
        type: "object",
        properties: {
          count: { type: "integer", multipleOf: 2 },
          tags: { type: "array", items: { type: "string" }, uniqueItems: true },
          value: {
            if: { type: "string" },
            then: { minLength: 1 },
            else: { type: "null" },
            not: { type: "boolean" },
          },
        },
      },
    },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(rulesOf(warnings), ["unenforced-keyword"]);
  const report = formatGrokSchemaFindings(warnings);
  assert.match(report, /multipleOf is accepted but not enforced/);
  assert.match(report, /uniqueItems is accepted but not enforced/);
  assert.match(report, /\bif is accepted but not enforced/);
  assert.match(report, /\bthen is accepted but not enforced/);
  assert.match(report, /\belse is accepted but not enforced/);
  assert.match(report, /\bnot is accepted but not enforced/);
});

test("root object unions and nested anyOf stay allowed", () => {
  const { errors, warnings } = checkGrokRemoteMcpTools([
    {
      name: "lantern_object_union",
      inputSchema: {
        oneOf: [
          { type: "object", properties: { kind: { const: "email" } }, required: ["kind"] },
          { type: "object", properties: { kind: { const: "sms" } }, required: ["kind"] },
        ],
      },
    },
    {
      name: "lantern_nested_union",
      inputSchema: {
        type: "object",
        properties: {
          urls: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        },
      },
    },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("nullable or non-object input roots fail the Grok Remote MCP checker", () => {
  const cases = [
    { name: "lantern_null_root", inputSchema: { type: ["object", "null"] } },
    { name: "lantern_mixed_type_root", inputSchema: { type: ["object", "string"] } },
    { name: "lantern_string_root", inputSchema: { type: "string" } },
    { name: "lantern_null_type_root", inputSchema: { type: "null" } },
  ];
  for (const tool of cases) {
    const { errors } = checkGrokRemoteMcpTools([tool]);
    const report = formatGrokSchemaFindings(errors);
    assert.ok(errors.length > 0, `${tool.name} must fail`);
    assert.match(report, new RegExp(`${tool.name}\\.inputSchema: input-root-`));
  }
  const nullable = checkGrokRemoteMcpTools([cases[0]]);
  assert.match(formatGrokSchemaFindings(nullable.errors), /input-root-null/);
  const mixed = checkGrokRemoteMcpTools([cases[1]]);
  assert.match(formatGrokSchemaFindings(mixed.errors), /input-root-non-object/);
});

test("mixed root-union branches fail the Grok Remote MCP checker", () => {
  const { errors } = checkGrokRemoteMcpTools([
    {
      name: "lantern_mixed_union",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        anyOf: [
          { type: "object", required: ["q"] },
          { type: "string" },
        ],
      },
    },
    {
      name: "lantern_mixed_branch_types",
      inputSchema: {
        oneOf: [
          { type: "object", properties: { kind: { const: "email" } } },
          { type: ["object", "string"], properties: { kind: { const: "sms" } } },
        ],
      },
    },
  ]);
  const report = formatGrokSchemaFindings(errors);
  assert.match(report, /lantern_mixed_union\.inputSchema\.anyOf\[1\]: root-union-non-object/);
  assert.match(report, /lantern_mixed_branch_types\.inputSchema\.oneOf\[1\]: root-union-non-object/);
});

test("an empty enum array fails the Grok Remote MCP checker", () => {
  const { errors } = checkGrokRemoteMcpTools([
    {
      name: "lantern_empty_enum",
      inputSchema: {
        type: "object",
        properties: { color: { type: "string", enum: [] } },
      },
    },
  ]);
  assert.deepEqual(rulesOf(errors), ["empty-enum"]);
  assert.match(formatGrokSchemaFindings(errors), /lantern_empty_enum\.inputSchema\.properties\.color\.enum: empty-enum/);
});

test("an invalid regex pattern fails the Grok Remote MCP checker", () => {
  const { errors } = checkGrokRemoteMcpTools([
    {
      name: "lantern_bad_regex",
      inputSchema: {
        type: "object",
        properties: { token: { type: "string", pattern: "(" } },
      },
    },
  ]);
  assert.deepEqual(rulesOf(errors), ["invalid-pattern"]);
  assert.match(formatGrokSchemaFindings(errors), /lantern_bad_regex\.inputSchema\.properties\.token\.pattern: invalid-pattern/);
});

test("a missing inputSchema fails the Grok Remote MCP checker", () => {
  const { errors } = checkGrokRemoteMcpTools([{ name: "lantern_no_schema" }]);
  assert.deepEqual(rulesOf(errors), ["missing-input-schema"]);
  assert.match(formatGrokSchemaFindings(errors), /lantern_no_schema\.inputSchema: missing-input-schema/);
});

test("the root-union rule applies to inputSchema and not outputSchema", () => {
  const { errors, warnings } = checkGrokRemoteMcpTools([
    {
      name: "lantern_output_union",
      inputSchema: { type: "object" },
      outputSchema: {
        anyOf: [{ type: "string" }, { type: "object", properties: { ok: { type: "boolean" } } }],
      },
    },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("registered tools/list schemas pass Grok Remote MCP checks", async (t) => {
  const tools = await listedTools();
  assert.ok(tools.length > 0);
  assert.ok(tools.length <= MAX_GROK_REMOTE_MCP_TOOLS);
  const { errors, warnings, toolNames } = checkGrokRemoteMcpTools(tools);
  assert.deepEqual(toolNames, tools.map((tool) => tool.name));
  for (const tool of tools) {
    assert.ok(tool.inputSchema, `${tool.name} has inputSchema`);
  }
  if (warnings.length) t.diagnostic(formatGrokSchemaFindings(warnings));
  assert.equal(errors.length, 0, formatGrokSchemaFindings(errors));
});
