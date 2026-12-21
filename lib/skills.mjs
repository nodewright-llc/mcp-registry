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

const SERVER_CAPABILITIES = {
  tools: {},
  resources: {},
  extensions: {
    [SKILLS_EXTENSION_ID]: {},
  },
};

let cachedEntry = null;

function parseFrontmatter(markdown) {
  const text = markdown.replace(/^\uFEFF/, "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    throw new Error("SKILL.md must start with YAML frontmatter");
  }
  const newline = text.startsWith("---\r\n") ? "\r\n" : "\n";
  const open = 3 + newline.length;
  const close = text.indexOf(`${newline}---${newline}`, open);
  const closeAtEof = text.endsWith(`${newline}---`) ? text.length - (3 + newline.length) : -1;
  const end = close !== -1 ? close : closeAtEof;
  if (end < open) throw new Error("SKILL.md frontmatter is not closed");
  const block = text.slice(open, end);
  const frontmatter = {};
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error(`SKILL.md frontmatter line is not a key: ${line}`);
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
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
  cachedEntry = {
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
  };
  return cachedEntry;
}

function invalidParams(id, message) {
  return { error: { code: -32602, message } };
}

async function listSkills(params) {
  if (params?.cursor !== undefined && params.cursor !== null && params.cursor !== "") {
    return invalidParams(null, "Unknown skills/list cursor");
  }
  const entry = await skillEntry();
  return { result: { resultType: "complete", skills: [entry.skill] } };
}

async function getSkill(params) {
  const uri = params?.uri;
  if (typeof uri !== "string" || !uri) {
    return invalidParams(null, "skills/get requires params.uri");
  }
  const entry = await skillEntry();
  if (uri !== entry.uri) {
    return invalidParams(null, `Unknown skill: ${uri}`);
  }
  return { result: { resultType: "complete", skill: entry.skill } };
}

async function listResources(params) {
  if (params?.cursor !== undefined && params.cursor !== null && params.cursor !== "") {
    return invalidParams(null, "Unknown resources/list cursor");
  }
  const entry = await skillEntry();
  return { result: { resources: [entry.resource] } };
}

async function readResource(params) {
  const uri = params?.uri;
  if (typeof uri !== "string" || !uri) {
    return invalidParams(null, "resources/read requires params.uri");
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
    case "resources/read":
      return readResource(params);
    default:
      return null;
  }
}

export {
  SERVER_CAPABILITIES,
  SKILL_URI,
  SKILLS_EXTENSION_ID,
  handleSkillsMethod,
  parseFrontmatter,
  skillEntry,
};
