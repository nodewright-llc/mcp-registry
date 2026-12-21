// Read-only MCP Skills extension (io.modelcontextprotocol/skills, SEP-2640).
// Serves the existing skills/mcp-registry/SKILL.md as a skill:// resource with
// a SHA-256 content digest. Shared by the stdio server and the hosted Worker
// through lib/core.mjs. Uses web-standard globals plus node:crypto, so it runs
// on Node 18+ (including node:test, which does not expose global crypto) and on
// Cloudflare Workers with nodejs_compat.

import { webcrypto } from "node:crypto";

import SKILL_MARKDOWN from "./skill-markdown.mjs";

const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
const SKILL_URI = "skill://mcp-registry/SKILL.md";
const SKILL_MIME = "text/markdown";
// SEP-2640 list/get results carry the same freshness hint and cache scope as
// other cacheable MCP list methods. Integrity still comes from the digest.
const SKILL_TTL_MS = 300_000;
const SKILL_CACHE_SCOPE = "public";

const SERVER_CAPABILITIES = {
  tools: {},
  resources: {},
  extensions: {
    [SKILLS_EXTENSION_ID]: {},
  },
};

let cachedEntry = null;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function unsupportedYaml(detail) {
  throw new Error(`SKILL.md frontmatter uses unsupported YAML: ${detail}`);
}

function parseFrontmatter(markdown) {
  const text = markdown.replace(/^\uFEFF/, "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    throw new Error("SKILL.md must start with YAML frontmatter");
  }
  const newline = text.startsWith("---\r\n") ? "\r\n" : "\n";
  const open = 3 + newline.length;
  // Search from the newline that ends the opening --- so an empty block
  // (`---\n---`) is closed, not reported as unclosed.
  const close = text.indexOf(`${newline}---${newline}`, 3);
  const closeAtEof = text.endsWith(`${newline}---`) ? text.length - (3 + newline.length) : -1;
  const end = close !== -1 ? close : closeAtEof;
  if (end < 3) throw new Error("SKILL.md frontmatter is not closed");
  const block = end <= open ? "" : text.slice(open, end);
  const frontmatter = Object.create(null);
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue;
    const line = rawLine.trimEnd();
    const trimmed = line.trimStart();
    if (trimmed.startsWith("- ") || trimmed === "-") unsupportedYaml("lists");
    const colon = trimmed.indexOf(":");
    if (colon < 0) throw new Error(`SKILL.md frontmatter line is not a key: ${line}`);
    const key = trimmed.slice(0, colon).trim();
    if (!key) throw new Error("SKILL.md frontmatter has a whitespace-only key");
    if (/^\s/.test(rawLine)) unsupportedYaml("nested or indented lines");
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error(`SKILL.md frontmatter key is not allowed: ${key}`);
    }
    let value = trimmed.slice(colon + 1).trim();
    if (!value) unsupportedYaml(`empty value for ${key}`);
    if (/^[|>]/.test(value) || value.startsWith("{") || value.startsWith("[") || value.startsWith("&") || value.startsWith("*") || value.startsWith("!")) {
      unsupportedYaml(`value for ${key}`);
    }
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    frontmatter[key] = value;
  }
  if (typeof frontmatter.name !== "string" || !frontmatter.name.trim()) {
    throw new Error("SKILL.md frontmatter is missing name");
  }
  if (typeof frontmatter.description !== "string" || !frontmatter.description.trim()) {
    throw new Error("SKILL.md frontmatter is missing description");
  }
  return frontmatter;
}

async function sha256Digest(markdown) {
  const bytes = new TextEncoder().encode(markdown);
  const hash = await webcrypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { digest: `sha256:${hex}`, size: bytes.byteLength };
}

async function skillEntry() {
  if (cachedEntry) return cachedEntry;
  const markdown = SKILL_MARKDOWN;
  const frontmatter = parseFrontmatter(markdown);
  if (frontmatter.name !== "mcp-registry") {
    throw new Error("SKILL.md name must match the skill path mcp-registry");
  }
  const { digest, size } = await sha256Digest(markdown);
  cachedEntry = deepFreeze({
    markdown,
    frontmatter,
    digest,
    size,
    uri: SKILL_URI,
    resource: {
      uri: SKILL_URI,
      name: frontmatter.name,
      description: frontmatter.description,
      mimeType: SKILL_MIME,
      size,
    },
    skill: {
      uri: SKILL_URI,
      frontmatter,
      resources: [{ uri: SKILL_URI, digest, size }],
    },
  });
  return cachedEntry;
}

function invalidParams(message) {
  return { error: { code: -32602, message } };
}

function objectParams(params, method) {
  if (params === undefined) return { params: {} };
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return invalidParams(`${method} params must be an object`);
  }
  return { params };
}

function rejectDefinedCursor(params, method) {
  if (Object.prototype.hasOwnProperty.call(params, "cursor")) {
    return invalidParams(`Unknown ${method} cursor`);
  }
  return null;
}

function cacheableSkillResult(fields) {
  return {
    resultType: "complete",
    ttlMs: SKILL_TTL_MS,
    cacheScope: SKILL_CACHE_SCOPE,
    ...fields,
  };
}

async function listSkills(rawParams) {
  const checked = objectParams(rawParams, "skills/list");
  if (checked.error) return checked;
  const cursorError = rejectDefinedCursor(checked.params, "skills/list");
  if (cursorError) return cursorError;
  const entry = await skillEntry();
  return { result: cacheableSkillResult({ skills: [entry.skill] }) };
}

async function getSkill(rawParams) {
  const checked = objectParams(rawParams, "skills/get");
  if (checked.error) return checked;
  const uri = checked.params.uri;
  if (typeof uri !== "string" || !uri) {
    return invalidParams("skills/get requires params.uri");
  }
  const entry = await skillEntry();
  if (uri !== entry.uri) {
    return invalidParams(`Unknown skill: ${uri}`);
  }
  return { result: cacheableSkillResult({ skill: entry.skill }) };
}

async function listResources(rawParams) {
  const checked = objectParams(rawParams, "resources/list");
  if (checked.error) return checked;
  const cursorError = rejectDefinedCursor(checked.params, "resources/list");
  if (cursorError) return cursorError;
  const entry = await skillEntry();
  return { result: { resources: [entry.resource] } };
}

async function listResourceTemplates(rawParams) {
  const checked = objectParams(rawParams, "resources/templates/list");
  if (checked.error) return checked;
  const cursorError = rejectDefinedCursor(checked.params, "resources/templates/list");
  if (cursorError) return cursorError;
  return { result: { resourceTemplates: [] } };
}

async function readResource(rawParams) {
  const checked = objectParams(rawParams, "resources/read");
  if (checked.error) return checked;
  const uri = checked.params.uri;
  if (typeof uri !== "string" || !uri) {
    return invalidParams("resources/read requires params.uri");
  }
  const entry = await skillEntry();
  if (uri !== entry.uri) {
    return { error: { code: -32002, message: "Resource not found", data: { uri } } };
  }
  return {
    result: {
      contents: [{ uri: entry.uri, mimeType: SKILL_MIME, text: entry.markdown }],
    },
  };
}

async function handleSkillsMethod(method, params) {
  switch (method) {
    case "skills/list":
      return listSkills(params);
    case "skills/get":
      return getSkill(params);
    case "resources/list":
      return listResources(params);
    case "resources/templates/list":
      return listResourceTemplates(params);
    case "resources/read":
      return readResource(params);
    default:
      return null;
  }
}

export {
  SERVER_CAPABILITIES,
  SKILL_CACHE_SCOPE,
  SKILL_TTL_MS,
  SKILL_URI,
  SKILLS_EXTENSION_ID,
  handleSkillsMethod,
  parseFrontmatter,
  skillEntry,
};
