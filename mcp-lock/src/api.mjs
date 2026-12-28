// HTTP client for the NodeWright MCP provenance API (/status/api/provenance.json).
// Uses Node 18+ built-in fetch with zero external dependencies.

import { redactUrl, validatePublicRemoteUrl } from "./discover.mjs";

export const DEFAULT_API_BASE = "https://mcp.nodewright.com";
const REQUEST_TIMEOUT_MS = 15_000;
const BATCH_SIZE = 50;

export class ApiError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function normalizeApiBase(raw) {
  const value = (raw || DEFAULT_API_BASE).trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ApiError(`Invalid API base URL: ${redactUrl(raw)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ApiError(`API base URL must use http or https: ${redactUrl(raw)}`);
  }
  if (parsed.username || parsed.password) {
    throw new ApiError("API base URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash || value.includes("?") || value.includes("#")) {
    throw new ApiError("API base URL must not contain a query string or fragment.");
  }
  return value;
}

async function fetchJson(url, fetchImpl = globalThis.fetch) {
  const safeDisplay = redactUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "mcp-lock/0.1.2 (+https://mcp.nodewright.com/status)",
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new ApiError(`Invalid JSON response from ${safeDisplay} (HTTP ${res.status})`, { status: res.status });
    }
    return { status: res.status, ok: res.ok, data };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err?.name === "AbortError") {
      throw new ApiError(`Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${safeDisplay}`);
    }
    throw new ApiError(`Network error requesting ${safeDisplay}.`);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchProvenanceByServer(apiBase, serverId, { fetchImpl } = {}) {
  const base = normalizeApiBase(apiBase);
  const endpoint = `${base}/status/api/provenance.json?server=${encodeURIComponent(serverId)}`;
  const res = await fetchJson(endpoint, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) {
    const code = typeof res.data?.error === "string" && /^[a-z0-9_]{1,40}$/.test(res.data.error) ? res.data.error : "api_error";
    throw new ApiError(`Provenance API error for server "${serverId}" (HTTP ${res.status}, ${code}).`, { status: res.status });
  }
  if (res.data && typeof res.data === "object" && res.data.ok === false) return null;
  return res.data?.server ?? res.data?.servers?.[0] ?? null;
}

export async function fetchProvenanceByUrl(apiBase, remoteUrl, { fetchImpl } = {}) {
  const check = validatePublicRemoteUrl(remoteUrl);
  if (!check.ok) {
    throw new ApiError(`Refusing to query unsafe remote URL (${redactUrl(remoteUrl)}): ${check.reason}`);
  }
  const base = normalizeApiBase(apiBase);
  const endpoint = `${base}/status/api/provenance.json?url=${encodeURIComponent(check.normalizedUrl)}`;
  const res = await fetchJson(endpoint, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) {
    const code = typeof res.data?.error === "string" && /^[a-z0-9_]{1,40}$/.test(res.data.error) ? res.data.error : "api_error";
    throw new ApiError(`Provenance API error for URL "${redactUrl(check.normalizedUrl)}" (HTTP ${res.status}, ${code}).`, { status: res.status });
  }
  if (res.data && typeof res.data === "object" && res.data.ok === false) return null;
  return res.data?.server ?? res.data?.servers?.[0] ?? null;
}

export async function fetchProvenanceBatch(apiBase, serverIds, { fetchImpl } = {}) {
  const base = normalizeApiBase(apiBase);
  const matched = new Map();
  const notFound = new Set();

  for (let i = 0; i < serverIds.length; i += BATCH_SIZE) {
    const chunk = serverIds.slice(i, i + BATCH_SIZE);
    const endpoint = `${base}/status/api/provenance.json?servers=${encodeURIComponent(chunk.join(","))}`;
    const res = await fetchJson(endpoint, fetchImpl);
    if (!res.ok) {
      const code = typeof res.data?.error === "string" && /^[a-z0-9_]{1,40}$/.test(res.data.error) ? res.data.error : "api_error";
      throw new ApiError(`Provenance API batch error (HTTP ${res.status}, ${code}).`, { status: res.status });
    }
    // A 200 body with ok: false is not a verification result. Ignore any servers
    // it carries so every pinned server is reported missing (exit 1).
    const reportedFailure = Boolean(res.data && typeof res.data === "object" && res.data.ok === false);
    const servers = reportedFailure ? [] : res.data?.servers ?? [];
    // Exact ids win. A lowercase alias is kept only while it maps to one server,
    // so names that differ only by case never overwrite each other.
    for (const s of servers) {
      if (s?.id) matched.set(s.id, s);
    }
    const lowerOwners = new Map();
    for (const s of servers) {
      for (const key of [s?.id, s?.slug]) {
        if (!key) continue;
        const k = key.toLowerCase();
        if (!lowerOwners.has(k)) lowerOwners.set(k, s);
        else if (lowerOwners.get(k) && lowerOwners.get(k).id !== s.id) lowerOwners.set(k, null);
      }
    }
    for (const [k, s] of lowerOwners) {
      if (s && !matched.has(k)) matched.set(k, s);
    }
    for (const nf of res.data?.not_found ?? []) {
      notFound.add(nf);
    }
  }
  return { matched, notFound: [...notFound] };
}
