// Checks MCP tool schemas against Grok Remote MCP / xAI hard rejections.
// Hard failures are constructs xAI rejects with HTTP 400. Keywords xAI accepts
// but does not enforce are warnings only. No dependencies.

export const MAX_GROK_REMOTE_MCP_TOOLS = 1000;

const COMBINATORS = ["anyOf", "oneOf", "allOf"];
const NESTED_SCHEMA_KEYS = [
  "additionalProperties",
  "additionalItems",
  "contains",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "not",
  "if",
  "then",
  "else",
];
const NESTED_SCHEMA_MAPS = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"];
const NESTED_SCHEMA_LISTS = ["prefixItems", "anyOf", "oneOf", "allOf"];

function finding(path, rule, message) {
  return { path, rule, message };
}

function isSchemaObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typeList(schema) {
  if (!isSchemaObject(schema) || schema.type === undefined) return [];
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function allowsNull(schema) {
  if (schema === true) return true;
  if (!isSchemaObject(schema)) return false;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  if (typeList(schema).includes("null")) return true;
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key]) && schema[key].some((branch) => allowsNull(branch))) return true;
  }
  return false;
}

function isObjectBranch(schema) {
  if (!isSchemaObject(schema)) return false;
  const types = typeList(schema);
  return types.includes("object") && !types.includes("null");
}

// Scan a pattern source for constructs xAI rejects. An escaped backslash
// (`\\`) is a literal backslash, not the start of one of these escapes.
export function unsupportedPatternReason(pattern) {
  if (typeof pattern !== "string") return null;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== "\\") continue;
    const next = pattern[i + 1];
    if (next === undefined) break;
    if (next === "\\") {
      i += 1;
      continue;
    }
    if (next >= "1" && next <= "9") return "backreference";
    if (next === "k" && pattern[i + 2] === "<") return "named backreference";
    if ((next === "p" || next === "P") && pattern[i + 2] === "{") return "unicode property escape";
    if (next === "b" || next === "B") return "word boundary";
    i += 1;
  }
  return null;
}

function checkRootUnion(schema, path, errors) {
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    schema[key].forEach((branch, index) => {
      const branchPath = `${path}.${key}[${index}]`;
      if (!isObjectBranch(branch)) {
        errors.push(finding(branchPath, "root-union-non-object", `root ${key} branch must be an object`));
      }
      if (allowsNull(branch)) {
        errors.push(finding(branchPath, "root-union-null", `root ${key} branch must not allow null`));
      }
    });
  }
}

function checkSchema(schema, path, isRoot, errors, warnings) {
  if (schema === true || schema === false || schema == null) return;
  if (!isSchemaObject(schema)) return;

  if (isRoot) checkRootUnion(schema, path, errors);

  for (const key of COMBINATORS) {
    if (Array.isArray(schema[key]) && schema[key].length === 0) {
      errors.push(finding(`${path}.${key}`, "empty-combinator", `${key} must not be empty`));
    }
  }

  if (Array.isArray(schema.items)) {
    errors.push(finding(`${path}.items`, "tuple-items-array", "tuple-style items arrays are rejected; use prefixItems"));
    schema.items.forEach((item, index) => checkSchema(item, `${path}.items[${index}]`, false, errors, warnings));
  } else if (schema.items !== undefined) {
    checkSchema(schema.items, `${path}.items`, false, errors, warnings);
  }

  if (typeof schema.pattern === "string") {
    const reason = unsupportedPatternReason(schema.pattern);
    if (reason) {
      errors.push(finding(`${path}.pattern`, "unsupported-pattern", `pattern uses a rejected ${reason}`));
    }
  }

  if (Object.hasOwn(schema, "not")) {
    warnings.push(finding(`${path}.not`, "unenforced-keyword", "not is accepted but not enforced"));
  }
  for (const key of ["if", "then", "else"]) {
    if (Object.hasOwn(schema, key)) {
      warnings.push(finding(`${path}.${key}`, "unenforced-keyword", `${key} is accepted but not enforced`));
    }
  }
  if (Object.hasOwn(schema, "multipleOf")) {
    warnings.push(finding(`${path}.multipleOf`, "unenforced-keyword", "multipleOf is accepted but not enforced"));
  }
  if (Object.hasOwn(schema, "uniqueItems")) {
    warnings.push(finding(`${path}.uniqueItems`, "unenforced-keyword", "uniqueItems is accepted but not enforced"));
  }

  for (const key of NESTED_SCHEMA_MAPS) {
    const map = schema[key];
    if (!isSchemaObject(map)) continue;
    for (const [name, child] of Object.entries(map)) {
      const childPath = `${path}.${key}.${name}`;
      if ((key === "properties" || key === "patternProperties") && child === false) {
        errors.push(finding(childPath, "false-property-schema", "property schema must not be boolean false"));
        continue;
      }
      checkSchema(child, childPath, false, errors, warnings);
    }
  }

  for (const key of NESTED_SCHEMA_LISTS) {
    if (!Array.isArray(schema[key])) continue;
    schema[key].forEach((child, index) => checkSchema(child, `${path}.${key}[${index}]`, false, errors, warnings));
  }

  for (const key of NESTED_SCHEMA_KEYS) {
    if (schema[key] !== undefined) checkSchema(schema[key], `${path}.${key}`, false, errors, warnings);
  }
}

export function checkGrokRemoteMcpTools(tools) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(tools)) {
    errors.push(finding("tools", "tools-list", "tools/list result must be an array"));
    return { errors, warnings, toolNames: [] };
  }
  if (tools.length > MAX_GROK_REMOTE_MCP_TOOLS) {
    errors.push(finding(
      "tools",
      "too-many-tools",
      `${tools.length} tools exceeds the Grok Remote MCP limit of ${MAX_GROK_REMOTE_MCP_TOOLS}`,
    ));
  }
  const toolNames = [];
  for (const [index, tool] of tools.entries()) {
    const name = typeof tool?.name === "string" && tool.name ? tool.name : `tools[${index}]`;
    toolNames.push(name);
    if (tool?.inputSchema !== undefined) {
      checkSchema(tool.inputSchema, `${name}.inputSchema`, true, errors, warnings);
    }
    if (tool?.outputSchema !== undefined) {
      checkSchema(tool.outputSchema, `${name}.outputSchema`, true, errors, warnings);
    }
  }
  return { errors, warnings, toolNames };
}

export function formatGrokSchemaFindings(findings) {
  return findings.map((item) => `${item.path}: ${item.rule}: ${item.message}`).join("\n");
}
