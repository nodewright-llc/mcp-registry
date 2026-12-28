// Strip credentials, tokens, and other secrets from text that may be shown to
// a model in a tool error or JSON-RPC error. Ordinary host names and paths stay
// readable. Every scan walks the string once. There are no nested quantifiers
// and no regex backtracking.

const REDACTED = "[redacted]";
const REDACTED_KEY = "[redacted private key]";
const ENCODED_URL_MARK = "%3a%2f%2f";

function isAsciiLetter(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function isSchemeChar(ch) {
  return isAsciiLetter(ch) || isDigit(ch) || ch === "+" || ch === "." || ch === "-";
}

function isWordChar(ch) {
  return isAsciiLetter(ch) || isDigit(ch) || ch === "_";
}

function isHexChar(ch) {
  const code = ch.charCodeAt(0);
  return isDigit(ch) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function asciiLower(ch) {
  const code = ch.charCodeAt(0);
  return code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : ch;
}

function startsWithIgnoreCase(text, index, literal) {
  if (index + literal.length > text.length) return false;
  for (let i = 0; i < literal.length; i += 1) {
    if (asciiLower(text[index + i]) !== asciiLower(literal[i])) return false;
  }
  return true;
}

function isWordByte(byte) {
  return (
    (byte >= 48 && byte <= 57) ||
    (byte >= 65 && byte <= 90) ||
    (byte >= 97 && byte <= 122) ||
    byte === 95
  );
}

function atWordBoundary(text, index) {
  if (index === 0) return true;
  if (
    index >= 3 &&
    text[index - 3] === "%" &&
    isHexChar(text[index - 2]) &&
    isHexChar(text[index - 1])
  ) {
    return !isWordByte(Number.parseInt(text.slice(index - 2, index), 16));
  }
  return !isWordChar(text[index - 1]);
}

function percentLength(text, index) {
  if (text[index] === "%" && index + 2 < text.length && isHexChar(text[index + 1]) && isHexChar(text[index + 2])) {
    return 3;
  }
  return 0;
}

function encodedSpaceLength(text, index) {
  if (isSpace(text[index]) || text[index] === "+") return 1;
  if (percentLength(text, index) === 3) {
    const hex = text.slice(index + 1, index + 3).toLowerCase();
    if (hex === "20" || hex === "09" || hex === "0a" || hex === "0d" || hex === "2b") return 3;
  }
  return 0;
}

function isPlainUrlChar(ch) {
  return (
    ch !== "" &&
    !isSpace(ch) &&
    ch !== '"' &&
    ch !== "<" &&
    ch !== ">" &&
    ch !== "\\" &&
    ch !== "," &&
    ch !== ";"
  );
}

function looksLikeHttpUrlAt(text, index) {
  return startsWithIgnoreCase(text, index, "http://") || startsWithIgnoreCase(text, index, "https://");
}

function encodedUrlCharLength(text, index) {
  const encoded = percentLength(text, index);
  if (encoded) return encoded;
  const ch = text[index];
  if (
    isAsciiLetter(ch) ||
    isDigit(ch) ||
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
    const scheme = raw.indexOf("://");
    let out = raw;
    if (scheme !== -1) {
      const at = raw.indexOf("@", scheme + 3);
      const slash = raw.indexOf("/", scheme + 3);
      if (at !== -1 && (slash === -1 || at < slash)) {
        out = `${raw.slice(0, scheme + 3)}${raw.slice(at + 1)}`;
      }
    }
    const query = out.indexOf("?");
    if (query !== -1) out = out.slice(0, query);
    const hash = out.indexOf("#");
    if (hash !== -1) out = out.slice(0, hash);
    return out;
  }
}

function decodePercentLenient(encoded) {
  let out = "";
  for (let i = 0; i < encoded.length; ) {
    if (percentLength(encoded, i) === 3) {
      try {
        out += decodeURIComponent(encoded.slice(i, i + 3));
        i += 3;
        continue;
      } catch {
        out += encoded.slice(i, i + 3);
        i += 3;
        continue;
      }
    }
    out += encoded[i];
    i += 1;
  }
  return out;
}

function redactEncodedUrl(encoded) {
  let decoded = encoded;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    decoded = decodePercentLenient(encoded);
  }
  const stripped = stripUrlSecrets(decoded);
  if (stripped.includes("@") || stripped.includes("?") || stripped.includes("#")) {
    return "[redacted url]";
  }
  return stripped;
}

function schemeStartBefore(text, marker, from) {
  let start = marker;
  while (start > from && isSchemeChar(text[start - 1])) start -= 1;
  if (start === marker || !isAsciiLetter(text[start])) return -1;
  if (start > 0 && isWordChar(text[start - 1])) return -1;
  return start;
}

function consumePemGap(text, index) {
  let i = index;
  while (i < text.length) {
    if (isSpace(text[i])) {
      i += 1;
      continue;
    }
    if (percentLength(text, i) === 3 && text.slice(i + 1, i + 3).toLowerCase() === "20") {
      i += 3;
      continue;
    }
    break;
  }
  return i;
}

function matchPemMarker(text, index, kind) {
  if (!startsWithIgnoreCase(text, index, `-----${kind}`)) return -1;
  let i = consumePemGap(text, index + 5 + kind.length);
  const labelStart = i;
  while (i < text.length) {
    if (startsWithIgnoreCase(text, i, "-----")) break;
    if (isSpace(text[i]) || isAsciiLetter(text[i]) || isDigit(text[i])) {
      i += 1;
      continue;
    }
    if (percentLength(text, i) === 3 && text.slice(i + 1, i + 3).toLowerCase() === "20") {
      i += 3;
      continue;
    }
    return -1;
  }
  if (!startsWithIgnoreCase(text, i, "-----")) return -1;
  let label = "";
  for (let p = labelStart; p < i; p += 1) label += asciiLower(text[p]);
  label = label.replaceAll("%20", " ");
  if (!label.includes("private") || !label.includes("key")) return -1;
  return i + 5;
}

function asciiFold(text) {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function redactPemBlocks(text, folded = asciiFold(text)) {
  if (!folded.includes("-----begin")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const begin = folded.indexOf("-----begin", i);
    if (begin === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, begin);
    i = begin;
    const headerEnd = matchPemMarker(text, i, "BEGIN");
    if (headerEnd === -1) {
      out += text[i];
      i += 1;
      continue;
    }
    let end = headerEnd;
    let foundEnd = false;
    while (end < text.length) {
      const endAt = folded.indexOf("-----end", end);
      if (endAt === -1) break;
      const endHeader = matchPemMarker(text, endAt, "END");
      if (endHeader !== -1) {
        end = endHeader;
        foundEnd = true;
        break;
      }
      end = endAt + 1;
    }
    if (!foundEnd) end = text.length;
    out += REDACTED_KEY;
    i = end;
  }
  return out;
}

function isBearerTokenChar(text, index) {
  if (percentLength(text, index) === 3) return 3;
  const ch = text[index];
  if (
    isAsciiLetter(ch) ||
    isDigit(ch) ||
    ch === "." ||
    ch === "_" ||
    ch === "~" ||
    ch === "+" ||
    ch === "/" ||
    ch === "=" ||
    ch === "-"
  ) {
    return 1;
  }
  return 0;
}

function bearerMatchEnd(text, index) {
  if (!startsWithIgnoreCase(text, index, "Bearer") || !atWordBoundary(text, index)) return -1;
  let cursor = index + 6;
  let separators = 0;
  while (cursor < text.length) {
    const gap = encodedSpaceLength(text, cursor);
    if (gap === 0) break;
    cursor += gap;
    separators += 1;
  }
  if (separators === 0) return -1;
  let tokenChars = 0;
  while (cursor < text.length) {
    const step = isBearerTokenChar(text, cursor);
    if (step === 0) break;
    cursor += step;
    tokenChars += 1;
  }
  return tokenChars === 0 ? -1 : cursor;
}

function redactBearer(text, folded = asciiFold(text)) {
  if (!folded.includes("bearer")) return text;
  let searchFrom = 0;
  let found = false;
  while (searchFrom < text.length) {
    const at = folded.indexOf("bearer", searchFrom);
    if (at === -1) break;
    if (bearerMatchEnd(text, at) !== -1) {
      found = true;
      break;
    }
    searchFrom = at + 6;
  }
  if (!found) return text;
  const parts = [];
  let i = 0;
  while (i < text.length) {
    const at = folded.indexOf("bearer", i);
    if (at === -1) {
      parts.push(text.slice(i));
      break;
    }
    parts.push(text.slice(i, at));
    const end = bearerMatchEnd(text, at);
    if (end === -1) {
      parts.push(text.slice(at, at + 6));
      i = at + 6;
      continue;
    }
    parts.push("Bearer [redacted]");
    i = end;
  }
  return parts.join("");
}

function redactPrefixedToken(text, prefix, minBody, bodyChar, folded = asciiFold(text)) {
  const foldedPrefix = asciiFold(prefix);
  if (!folded.includes(foldedPrefix)) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const at = folded.indexOf(foldedPrefix, i);
    if (at === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, at);
    i = at;
    if (!atWordBoundary(text, i)) {
      out += text[i];
      i += 1;
      continue;
    }
    let cursor = i + prefix.length;
    let body = 0;
    while (cursor < text.length && bodyChar(text[cursor])) {
      cursor += 1;
      body += 1;
    }
    if (body < minBody || (cursor < text.length && isWordChar(text[cursor]))) {
      out += text.slice(i, i + prefix.length);
      i += prefix.length;
      continue;
    }
    out += REDACTED;
    i = cursor;
  }
  return out;
}

function isSkBody(ch) {
  return isAsciiLetter(ch) || isDigit(ch) || ch === "_" || ch === "-";
}

function isGithubBody(ch) {
  return isAsciiLetter(ch) || isDigit(ch);
}

function isPatBody(ch) {
  return isAsciiLetter(ch) || isDigit(ch) || ch === "_";
}

function isAwsBody(ch) {
  return (ch >= "A" && ch <= "Z") || isDigit(ch);
}

function redactAwsKeys(text, folded = asciiFold(text)) {
  if (!folded.includes("akia")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const at = folded.indexOf("akia", i);
    if (at === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, at);
    i = at;
    if (!atWordBoundary(text, i)) {
      out += text[i];
      i += 1;
      continue;
    }
    let cursor = i + 4;
    let body = 0;
    while (cursor < text.length && isAwsBody(text[cursor]) && body < 16) {
      cursor += 1;
      body += 1;
    }
    if (body !== 16 || (cursor < text.length && isWordChar(text[cursor]))) {
      out += text.slice(i, i + 4);
      i += 4;
      continue;
    }
    out += REDACTED;
    i = cursor;
  }
  return out;
}

function replacePlainUrls(text) {
  if (!text.includes("://")) return text;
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
    while (end < text.length && isPlainUrlChar(text[end])) {
      if (end > marker + 3 && looksLikeHttpUrlAt(text, end)) break;
      end += 1;
    }
    if (end === marker + 3) {
      out += text.slice(i, marker + 3);
      i = marker + 3;
      continue;
    }
    let raw = text.slice(start, end);
    let trailingQuote = "";
    if (start > 0 && text[start - 1] === "'" && raw.endsWith("'")) {
      trailingQuote = "'";
      raw = raw.slice(0, -1);
    }
    const trimmed = trimUrlMatch(raw);
    out += text.slice(i, start) + stripUrlSecrets(trimmed) + raw.slice(trimmed.length) + trailingQuote;
    i = end;
  }
  return out;
}

function replaceEncodedUrls(text, folded = asciiFold(text)) {
  if (!folded.includes(ENCODED_URL_MARK)) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const marker = folded.indexOf(ENCODED_URL_MARK, i);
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

function stripPathQueryAndHash(text) {
  if (!text.includes("?") && !text.includes("#")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const prev = i === 0 ? "" : text[i - 1];
    const pathStart =
      ch === "/" &&
      (i === 0 || isSpace(prev) || prev === '"' || prev === "'" || prev === "=" || prev === "(");
    if (!pathStart) {
      out += ch;
      i += 1;
      continue;
    }
    let end = i + 1;
    while (
      end < text.length &&
      !isSpace(text[end]) &&
      text[end] !== '"' &&
      text[end] !== "<" &&
      text[end] !== ">" &&
      text[end] !== "?" &&
      text[end] !== "#"
    ) {
      end += 1;
    }
    out += text.slice(i, end);
    if (text[end] === "?") {
      end += 1;
      while (
        end < text.length &&
        !isSpace(text[end]) &&
        text[end] !== '"' &&
        text[end] !== "<" &&
        text[end] !== ">" &&
        text[end] !== "#"
      ) {
        end += 1;
      }
    }
    if (text[end] === "#") {
      end += 1;
      while (end < text.length && !isSpace(text[end]) && text[end] !== '"' && text[end] !== "<" && text[end] !== ">") {
        end += 1;
      }
    }
    i = end;
  }
  return out;
}

function redactSecrets(text) {
  if (text == null) return "";
  let out = String(text);
  let folded = asciiFold(out);
  const apply = (next) => {
    if (next !== out) {
      out = next;
      folded = asciiFold(out);
    }
  };
  apply(redactPemBlocks(out, folded));
  apply(redactBearer(out, folded));
  const applyToken = (next) => {
    if (next !== out) {
      out = next;
      folded = asciiFold(out);
    }
  };
  applyToken(redactPrefixedToken(out, "sk-", 16, isSkBody, folded));
  applyToken(redactPrefixedToken(out, "sk_live_", 16, isGithubBody, folded));
  applyToken(redactPrefixedToken(out, "sk_test_", 16, isGithubBody, folded));
  applyToken(redactPrefixedToken(out, "ghp_", 20, isGithubBody, folded));
  applyToken(redactPrefixedToken(out, "github_pat_", 20, isPatBody, folded));
  applyToken(redactAwsKeys(out, folded));
  apply(replacePlainUrls(out));
  apply(replaceEncodedUrls(out, folded));
  out = stripPathQueryAndHash(out);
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
