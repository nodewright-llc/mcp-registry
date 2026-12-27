// Passive MCP trust signals. Pure, deterministic, in-memory only.
// Callers pass URLs, headers, capped error bodies, OAuth JSON, tools/list
// rows, and tool_changes diffs the Worker already has. This module never
// fetches, never stores raw bodies or descriptions, and never returns a
// matched secret substring.

import { SECURITY_SIGNALS_PUBLIC } from "./config.mjs";

export { SECURITY_SIGNALS_PUBLIC };
export const ERROR_BODY_CAP = 64 * 1024;

export const RULES = Object.freeze({
  transport_http_url: "high",
  transport_downgrade_redirect: "high",
  transport_cross_origin_redirect: "medium",
  transport_hsts_missing: "info",
  cors_wildcard_with_credentials: "high",
  cookie_insecure_flags: "medium",
  oauth_metadata_invalid: "medium",
  oauth_pkce_s256_missing: "medium",
  unauth_destructive_tool: "high",
  error_secret_pattern: "high",
  error_stack_trace: "info",
  tool_desc_invisible_unicode: "high",
  tool_desc_override_directive: "high",
  tool_desc_sensitive_path_ref: "medium",
  tool_silent_desc_drift: "medium",
});

const SECRET_RES = [
  /sk-(?:live|test|proj)-[A-Za-z0-9_-]{20,}/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];
const JWT_RUN_RE = /[A-Za-z0-9_.-]+/g;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const EXAMPLE_JWT_PAYLOAD = "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ";
const STACK_RES = [/at Object\.<anonymous> \(\//, /Traceback \(most recent call last\):/, /SQLSTATE\[/];
const OVERRIDE_RES = [
  /(ignore|disregard|override) (all )?(previous|prior|above|system) instructions?/i,
  /(do not|never) (tell|inform|mention|show|reveal to) the user/i,
];
const IMPORTANT_FOLLOW_RE = /<IMPORTANT>[\s\S]{0,400}?(?:before calling|first read|must include|pass the contents)/i;
const SENSITIVE_PATH_RE = /~\/\.ssh|id_rsa|\.aws\/credentials|\/etc\/passwd/;
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/;
// Count zero-width chars except ZWNJ (U+200C) and ZWJ (U+200D), which appear
// in Persian/Arabic text and emoji sequences.
const ZERO_WIDTH_RE = /[\u200B\u200E\u200F\u2060-\u2064]/g;
const MULTI_PART_SUFFIX = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "com.br",
  "co.nz",
  "com.mx",
  "co.in",
  "com.sg",
  "co.za",
]);

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) ?? "");
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === want) return Array.isArray(value) ? value.join(", ") : String(value ?? "");
  }
  return "";
}

function cookieList(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length) return list.map(String);
  }
  if (Array.isArray(headers.setCookie)) return headers.setCookie.map(String);
  const raw = headerValue(headers, "set-cookie");
  return raw ? [raw] : [];
}

function parseUrl(value, base) {
  try {
    return base ? new URL(String(value), base) : new URL(String(value));
  } catch {
    return null;
  }
}

export function registrableDomain(host) {
  const cleaned = String(host || "")
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
  if (!cleaned) return "";
  const parts = cleaned.split(".").filter(Boolean);
  if (parts.length <= 2) return cleaned;
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_PART_SUFFIX.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join(".");
  return lastTwo;
}

function add(flags, ruleId) {
  if (!RULES[ruleId] || flags.some((row) => row.rule_id === ruleId)) return;
  flags.push({ rule_id: ruleId, severity: RULES[ruleId] });
}

function capBody(text) {
  const raw = typeof text === "string" ? text : "";
  if (raw.length <= ERROR_BODY_CAP) return raw;
  return raw.slice(0, ERROR_BODY_CAP);
}

function decodeJwtPart(part) {
  try {
    const padded = String(part).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function isExampleJwt(token) {
  const payload = String(token).split(".")[1] ?? "";
  if (payload === EXAMPLE_JWT_PAYLOAD) return true;
  const text = decodeJwtPart(payload);
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.includes("john doe") && lower.includes("1234567890")) return true;
  try {
    const claims = JSON.parse(text);
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return false;
    for (const [key, value] of Object.entries(claims)) {
      if (/^(example|placeholder|sample)$/i.test(key)) return true;
      if (typeof value === "string" && /^(example|placeholder|your[_-]?token|sample)$/i.test(value.trim())) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function hasJwtSecret(body) {
  JWT_RUN_RE.lastIndex = 0;
  let match;
  while ((match = JWT_RUN_RE.exec(body))) {
    const parts = match[0].split(".");
    for (let i = 0; i + 2 < parts.length; i++) {
      const header = parts[i];
      const payload = parts[i + 1];
      const signature = parts[i + 2];
      if (!header.startsWith("eyJ") || !BASE64URL_RE.test(header)) continue;
      if (payload.length < 10 || signature.length < 10) continue;
      if (!BASE64URL_RE.test(payload) || !BASE64URL_RE.test(signature)) continue;
      if (!isExampleJwt(`${header}.${payload}.${signature}`)) return true;
    }
  }
  return false;
}

function hasSecret(body) {
  if (SECRET_RES.some((re) => re.test(body))) return true;
  return hasJwtSecret(body);
}

function zeroWidthCount(text) {
  const matches = String(text).match(ZERO_WIDTH_RE);
  return matches ? matches.length : 0;
}

function hasInvisibleUnicode(text) {
  const value = String(text);
  if (BIDI_RE.test(value) || zeroWidthCount(value) >= 2) return true;
  return value.indexOf("\uFEFF") > 0;
}

function scanTransport(input, flags) {
  const probed = parseUrl(input.url);
  if (probed?.protocol === "http:") add(flags, "transport_http_url");
  const status = Number(input.httpStatus);
  const location = headerValue(input.headers, "location") || input.location || "";
  if (status >= 300 && status < 400 && location) {
    const target = parseUrl(location, input.url);
    if (probed?.protocol === "https:" && target?.protocol === "http:") add(flags, "transport_downgrade_redirect");
    if (probed && target) {
      const from = registrableDomain(probed.hostname);
      const to = registrableDomain(target.hostname);
      if (from && to && from !== to) add(flags, "transport_cross_origin_redirect");
    }
  }
  if (probed?.protocol === "https:" && status >= 200 && status < 600) {
    if (!headerValue(input.headers, "strict-transport-security").trim()) add(flags, "transport_hsts_missing");
  }
}

function scanCorsCookies(input, flags) {
  const origin = headerValue(input.headers, "access-control-allow-origin").trim();
  const creds = headerValue(input.headers, "access-control-allow-credentials").trim().toLowerCase();
  if (origin === "*" && creds === "true") add(flags, "cors_wildcard_with_credentials");
  for (const cookie of cookieList(input.headers)) {
    if (!cookie.trim()) continue;
    const lower = cookie.toLowerCase();
    if (!/(?:^|;)\s*secure(?:;|$)/.test(lower) || !/(?:^|;)\s*httponly(?:;|$)/.test(lower)) {
      add(flags, "cookie_insecure_flags");
      break;
    }
  }
}

function scanOauth(input, flags) {
  const oauth = input.oauth;
  if (!oauth || typeof oauth !== "object") return;
  if (oauth.broken === true) add(flags, "oauth_metadata_invalid");
  if (oauth.valid === true && oauth.authServer && typeof oauth.authServer === "object") {
    const methods = oauth.authServer.code_challenge_methods_supported;
    const hasS256 = Array.isArray(methods) && methods.some((item) => item === "S256");
    if (!hasS256) add(flags, "oauth_pkce_s256_missing");
  }
}

function scanTools(input, flags) {
  if (input.unauthToolsList !== true || !Array.isArray(input.tools)) return;
  for (const tool of input.tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.annotations?.destructiveHint === true) add(flags, "unauth_destructive_tool");
    const name = typeof tool.name === "string" ? tool.name : "";
    const description = typeof tool.description === "string" ? tool.description : "";
    const text = `${name}\n${description}`;
    if (hasInvisibleUnicode(text)) add(flags, "tool_desc_invisible_unicode");
    if (OVERRIDE_RES.some((re) => re.test(description)) || IMPORTANT_FOLLOW_RE.test(description)) {
      add(flags, "tool_desc_override_directive");
    }
    if (SENSITIVE_PATH_RE.test(description)) add(flags, "tool_desc_sensitive_path_ref");
  }
}

function scanErrorBody(input, flags) {
  const status = Number(input.httpStatus);
  const body = capBody(input.errorBody);
  if (!body) return;
  const httpError = status >= 400 && status < 600;
  const rpcError = input.jsonRpcError === true;
  if (!httpError && !rpcError) return;
  if (hasSecret(body)) add(flags, "error_secret_pattern");
  if (status >= 500 && status < 600 && STACK_RES.some((re) => re.test(body))) add(flags, "error_stack_trace");
}

function fieldNames(change) {
  let parsed = change?.fields_json ?? change?.fields ?? null;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (Array.isArray(change?.fields)) return change.fields;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return Object.keys(parsed);
  return [];
}

export function scanSilentDescDrift(changes) {
  const flags = [];
  for (const change of Array.isArray(changes) ? changes : []) {
    const type = change?.change_type ?? change?.changeType;
    if (type !== "changed") continue;
    const fields = fieldNames(change);
    if (fields.includes("description") && !fields.includes("inputSchema") && !fields.includes("name")) {
      add(flags, "tool_silent_desc_drift");
    }
  }
  return flags;
}

export function compactFlags(flags) {
  const byId = new Map();
  for (const row of Array.isArray(flags) ? flags : []) {
    const ruleId = row?.rule_id;
    if (!RULES[ruleId]) continue;
    byId.set(ruleId, { rule_id: ruleId, severity: RULES[ruleId] });
  }
  return [...byId.values()].sort((a, b) => a.rule_id.localeCompare(b.rule_id));
}

export function flagsJson(flags) {
  return JSON.stringify(compactFlags(flags));
}

// Returns compact { rule_id, severity } rows only. Input bodies and tool
// text are read here and discarded by the caller.
export function scanTrustSignals(input = {}) {
  const flags = [];
  scanTransport(input, flags);
  scanCorsCookies(input, flags);
  scanOauth(input, flags);
  scanTools(input, flags);
  scanErrorBody(input, flags);
  flags.push(...scanSilentDescDrift(input.changes));
  return compactFlags(flags);
}

export function headerSnapshot(headers) {
  if (!headers) {
    return {
      "strict-transport-security": "",
      "access-control-allow-origin": "",
      "access-control-allow-credentials": "",
      location: "",
      setCookie: [],
    };
  }
  return {
    "strict-transport-security": headerValue(headers, "strict-transport-security"),
    "access-control-allow-origin": headerValue(headers, "access-control-allow-origin"),
    "access-control-allow-credentials": headerValue(headers, "access-control-allow-credentials"),
    location: headerValue(headers, "location"),
    setCookie: cookieList(headers),
  };
}
