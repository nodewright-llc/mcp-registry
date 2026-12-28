// Strip credentials, tokens, and other secrets from text that may be shown to
// a model in a tool error or JSON-RPC error. Ordinary host names and paths stay
// readable.

const REDACTED = "[redacted]";
const REDACTED_KEY = "[redacted private key]";

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi;
const ENCODED_URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*%3A%2F%2F(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9._~-])+/gi;
const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const SK_STRIPE = /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const GHP_TOKEN = /\bghp_[A-Za-z0-9]{20,}\b/g;
const GITHUB_PAT = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const PATH_QUERY_OR_HASH = /(^|[\s"'=(])(\/[^\s"'<>?#]*)(?:\?[^\s"'<>#]*)?(?:#[^\s"'<>]*)?/g;

function trimUrlMatch(raw) {
  return raw.replace(/[),.;:]+$/g, "");
}

function stripUrlSecrets(raw) {
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    let href = parsed.href;
    if (parsed.pathname === "/" && !raw.endsWith("/") && !raw.includes(`${parsed.host}/`)) {
      href = href.replace(/\/$/, "");
    }
    return href;
  } catch {
    return raw
      .replace(/\/\/([^/?#]*@)/, "//")
      .replace(/\?[^#]*/g, "")
      .replace(/#.*/g, "");
  }
}

function redactEncodedUrl(encoded) {
  try {
    return stripUrlSecrets(decodeURIComponent(encoded));
  } catch {
    return encoded
      .replace(/%3A%2F%2F[^%]*(?:%3A[^%]*)?%40/gi, "%3A%2F%2F")
      .replace(/%3F.*$/i, "")
      .replace(/%23.*$/i, "");
  }
}

function redactSecrets(text) {
  if (text == null) return "";
  let out = String(text);
  out = out.replace(PEM_BLOCK, REDACTED_KEY);
  out = out.replace(BEARER, "Bearer [redacted]");
  out = out.replace(SK_TOKEN, REDACTED);
  out = out.replace(SK_STRIPE, REDACTED);
  out = out.replace(GHP_TOKEN, REDACTED);
  out = out.replace(GITHUB_PAT, REDACTED);
  out = out.replace(AWS_KEY, REDACTED);
  out = out.replace(URL_IN_TEXT, (match) => {
    const trimmed = trimUrlMatch(match);
    const trailing = match.slice(trimmed.length);
    return `${stripUrlSecrets(trimmed)}${trailing}`;
  });
  out = out.replace(ENCODED_URL_IN_TEXT, (match) => redactEncodedUrl(trimUrlMatch(match)));
  out = out.replace(PATH_QUERY_OR_HASH, (match, prefix, path) => `${prefix}${path}`);
  return out;
}

function redactErrorData(data) {
  if (typeof data === "string") return redactSecrets(data);
  if (Array.isArray(data)) return data.map(redactErrorData);
  if (data && typeof data === "object") {
    const out = {};
    for (const [key, value] of Object.entries(data)) out[key] = redactErrorData(value);
    return out;
  }
  return data;
}

export { redactErrorData, redactSecrets };
