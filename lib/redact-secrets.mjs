// Strip credentials, tokens, and other secrets from text that may be shown to
// a model in a tool error or JSON-RPC error. Ordinary host names and paths stay
// readable. URL scanning is linear: it walks the string once and never
// backtracks over scheme or host prefixes.

const REDACTED = "[redacted]";
const REDACTED_KEY = "[redacted private key]";

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const BEARER =
  /\bBearer(?:\s+|%(?:20|09|0[AaDd])|\+)+[A-Za-z0-9._~+\/=-]+/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const SK_STRIPE = /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const GHP_TOKEN = /\bghp_[A-Za-z0-9]{20,}\b/g;
const GITHUB_PAT = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const PATH_QUERY_OR_HASH = /(^|[\s"'=(])(\/[^\s"'<>?#]*)(?:\?[^\s"'<>#]*)?(?:#[^\s"'<>]*)?/g;
const ENCODED_URL_MARK = "%3a%2f%2f";

function isAsciiLetter(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(ch) {
  const code = ch.charCodeAt(0);
  return (
    isAsciiLetter(ch) ||
    (code >= 48 && code <= 57) ||
    ch === "+" ||
    ch === "." ||
    ch === "-"
  );
}

function isWordChar(ch) {
  const code = ch.charCodeAt(0);
  return isAsciiLetter(ch) || (code >= 48 && code <= 57) || ch === "_";
}

function isHexChar(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isPlainUrlChar(ch) {
  return ch !== "" && !/\s/.test(ch) && ch !== '"' && ch !== "'" && ch !== "<" && ch !== ">" && ch !== "\\";
}

function encodedUrlCharLength(text, index) {
  const ch = text[index];
  if (ch === "%" && index + 2 < text.length && isHexChar(text[index + 1]) && isHexChar(text[index + 2])) {
    return 3;
  }
  if (
    isAsciiLetter(ch) ||
    (ch >= "0" && ch <= "9") ||
    ch === "." ||
    ch === "_" ||
    ch === "~" ||
    ch === "!" ||
    ch === "*" ||
    ch === "'" ||
    ch === "(" ||
    ch === ")" ||
    ch === "-"
  ) {
    return 1;
  }
  return 0;
}

function trimUrlMatch(raw) {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch !== ")" && ch !== "," && ch !== "." && ch !== ";" && ch !== ":") break;
    end -= 1;
  }
  return raw.slice(0, end);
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

function schemeStartBefore(text, marker, from) {
  let start = marker;
  while (start > from && isSchemeChar(text[start - 1])) start -= 1;
  if (start === marker || !isAsciiLetter(text[start])) return -1;
  if (start > 0 && isWordChar(text[start - 1])) return -1;
  return start;
}

function replacePlainUrls(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const marker = text.indexOf("://", i);
    if (marker === -1) {
      out += text.slice(i);
      break;
    }
    const start = schemeStartBefore(text, marker, i);
    if (start === -1) {
      out += text.slice(i, marker + 3);
      i = marker + 3;
      continue;
    }
    let end = marker + 3;
    while (end < text.length && isPlainUrlChar(text[end])) end += 1;
    if (end === marker + 3) {
      out += text.slice(i, marker + 3);
      i = marker + 3;
      continue;
    }
    const raw = text.slice(start, end);
    const trimmed = trimUrlMatch(raw);
    out += text.slice(i, start) + stripUrlSecrets(trimmed) + raw.slice(trimmed.length);
    i = end;
  }
  return out;
}

function replaceEncodedUrls(text) {
  const lower = text.toLowerCase();
  let out = "";
  let i = 0;
  while (i < text.length) {
    const marker = lower.indexOf(ENCODED_URL_MARK, i);
    if (marker === -1) {
      out += text.slice(i);
      break;
    }
    const start = schemeStartBefore(text, marker, i);
    if (start === -1) {
      out += text.slice(i, marker + ENCODED_URL_MARK.length);
      i = marker + ENCODED_URL_MARK.length;
      continue;
    }
    let end = marker + ENCODED_URL_MARK.length;
    let consumed = 0;
    while (end < text.length) {
      const step = encodedUrlCharLength(text, end);
      if (step === 0) break;
      end += step;
      consumed += 1;
    }
    if (consumed === 0) {
      out += text.slice(i, marker + ENCODED_URL_MARK.length);
      i = marker + ENCODED_URL_MARK.length;
      continue;
    }
    const raw = text.slice(start, end);
    const trimmed = trimUrlMatch(raw);
    out += text.slice(i, start) + redactEncodedUrl(trimmed) + raw.slice(trimmed.length);
    i = end;
  }
  return out;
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
  out = replacePlainUrls(out);
  out = replaceEncodedUrls(out);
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
