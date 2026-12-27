// Plain failure reasons derived from the last stored probe columns. No extra
// D1 fields: last_auth_hint and last_http_status already record the outcome.

export const FAILURE_REASONS = Object.freeze([
  "SSL expired",
  "TLS / SSL error",
  "HTTP 5xx",
  "Broken OAuth config",
  "MCP handshake error",
  "Timeout",
  "DNS / dead domain",
  "Connection failed",
]);

export function failureReason(remote, state = remote?.state) {
  if (!remote) return null;
  const hint = remote.last_auth_hint ?? remote.authHint ?? null;
  const status = remote.last_http_status ?? remote.httpStatus ?? null;
  if (hint === "ssl_expired") return "SSL expired";
  if (hint === "ssl_error") return "TLS / SSL error";
  if (hint === "timeout") return "Timeout";
  if (hint === "dns_error") return "DNS / dead domain";
  if (hint === "unreachable") return "Connection failed";
  if (hint === "oauth_broken") return "Broken OAuth config";
  if (hint === "mcp_error") return "MCP handshake error";
  if (typeof status === "number" && status >= 500) return "HTTP 5xx";
  if (state === "up" || state === "unknown" || state === "blocked" || !state) return null;
  return null;
}

export function uptimePercent(ok, checks) {
  const n = Number(checks) || 0;
  if (n <= 0) return null;
  const good = Math.max(0, Number(ok) || 0);
  return Math.round((1000 * good) / n) / 10;
}
