// Unauthenticated OAuth discovery for a 401/403 MCP remote. No test accounts,
// no tokens, no redirects. At most MAX_OAUTH_FETCHES_PER_REMOTE GETs, each
// with the same URL guard (blockedReason) and timeout as the MCP probe.
// - The protected-resource document is read only from the remote's own site. An
//   advertised resource_metadata URL on another site is ignored, and the
//   remote's own well-known URL is used instead.
// - The authorization server may be on another host, because hosted login
//   providers are common, but only MAX_AUTH_SERVERS_FOLLOWED is contacted.

import { blockedReason } from "../../lib/health.mjs";
import { MAX_OAUTH_FETCHES_PER_REMOTE, PROBE_TIMEOUT_MS, STATUS_USER_AGENT } from "./config.mjs";

function hostOptedOut(host, optouts) {
  const h = String(host || "").toLowerCase();
  for (const raw of optouts ?? []) {
    const o = String(raw || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (!o) continue;
    if (h === o || h.endsWith(`.${o}`)) return true;
  }
  return false;
}

const MAX_BODY_BYTES = 64 * 1024;
export const MAX_AUTH_SERVERS_FOLLOWED = 1;

// Suffixes under which unrelated customers get their own names, so two names
// that share only the suffix are not the same site. This is a short list, not
// the full Public Suffix List (no dependencies). A suffix missing here only
// lets a neighbor on that suffix count as the same site, and every URL still
// has to pass blockedReason.
const SHARED_SUFFIXES = [
  "amazonaws.com", "appspot.com", "azure-api.net", "azurecontainerapps.io", "azurewebsites.net",
  "cloudflareaccess.com", "cloudfront.net", "deno.dev", "firebaseapp.com", "fly.dev", "github.io",
  "gitlab.io", "herokuapp.com", "hf.space", "koyeb.app", "modal.run", "netlify.app", "ngrok.app",
  "ngrok.dev", "ngrok-free.app", "ngrok-free.dev", "ngrok.io", "northflank.app", "on.aws",
  "onrender.com", "ondigitalocean.app", "pages.dev", "replit.app", "replit.dev", "run.app",
  "supabase.co", "trycloudflare.com", "up.railway.app", "vercel.app",
  "web.app", "workers.dev",
];
const SECOND_LEVEL_LABELS = new Set(["ac", "co", "com", "edu", "gob", "gov", "go", "ne", "net", "or", "org"]);

// The part of a hostname one owner controls: the last two labels, or three
// under a country suffix such as co.uk. Under a shared hosting suffix it is the
// whole hostname, because those suffixes can have region labels in the middle.
function siteOf(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  if (SHARED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return host;
  const labels = host.split(".");
  // IP literals have no parent domain.
  if (host.startsWith("[") || /^\d+$/.test(labels.at(-1))) return host;
  const countrySuffix = labels.at(-1).length === 2 && SECOND_LEVEL_LABELS.has(labels.at(-2));
  return labels.slice(countrySuffix ? -3 : -2).join(".");
}

// True when both URLs are https and on the same site. Ports may differ:
// blockedReason already limits them to 443 and 8443.
export function isSameSite(a, b) {
  try {
    const left = new URL(a);
    const right = new URL(b);
    if (left.protocol !== "https:" || right.protocol !== "https:") return false;
    return siteOf(left.hostname) === siteOf(right.hostname);
  } catch {
    return false;
  }
}

export function httpsEndpoint(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (blockedReason(url.href) !== null) return null;
    return url.href;
  } catch {
    return null;
  }
}

// The advertised protected-resource metadata URL, or null when it is missing,
// not allowed, or not on the same site as the remote being checked.
export function resourceMetadataUrl(wwwAuthenticate, remoteUrl) {
  const text = String(wwwAuthenticate ?? "");
  const match = /resource_metadata\s*=\s*"([^"]+)"/i.exec(text) || /resource_metadata\s*=\s*([^\s,;"]+)/i.exec(text);
  const url = match ? httpsEndpoint(match[1]) : null;
  return url && isSameSite(url, remoteUrl) ? url : null;
}

export function wellKnownUrls(remoteUrl) {
  let parsed;
  try {
    parsed = new URL(String(remoteUrl).trim());
  } catch {
    return { resource: null, resourcePath: null, authServer: null };
  }
  const origin = parsed.origin;
  const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "";
  return {
    resource: `${origin}/.well-known/oauth-protected-resource`,
    resourcePath: path ? `${origin}/.well-known/oauth-protected-resource${path}` : null,
    authServer: `${origin}/.well-known/oauth-authorization-server`,
  };
}

// RFC 8414 §3: when an authorization server issuer has a path component
// (e.g. https://auth.example.com/login/oauth), insert the well-known suffix
// between the host and path rather than dropping the path.
export function authServerMetadataUrl(issuerUrl) {
  let parsed;
  try {
    parsed = new URL(String(issuerUrl).trim());
  } catch {
    return null;
  }
  const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "";
  return `${parsed.origin}/.well-known/oauth-authorization-server${path}`;
}

export function validateProtectedResource(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, servers: [] };
  if (!httpsEndpoint(body.resource)) return { ok: false, servers: [] };
  const servers = Array.isArray(body.authorization_servers) ? body.authorization_servers.map(httpsEndpoint) : [];
  if (servers.length === 0 || servers.some((url) => !url)) return { ok: false, servers: [] };
  return { ok: true, servers };
}

export function validateAuthServer(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (!httpsEndpoint(body.issuer)) return false;
  if (!httpsEndpoint(body.authorization_endpoint)) return false;
  if (!httpsEndpoint(body.token_endpoint)) return false;
  return true;
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function anySignal(signals) {
  const live = signals.filter(Boolean);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(live);
  const controller = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

async function readJson(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return { json: null, invalid: true };
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // Already closed.
        }
        return { json: null, invalid: true };
      }
      chunks.push(value);
    }
  } catch {
    return { json: null, invalid: true };
  }
  const total = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { json: JSON.parse(new TextDecoder().decode(buf)), invalid: false };
  } catch {
    return { json: null, invalid: true };
  }
}

async function getMetadata(url, { userAgent, timeoutMs, signal, optouts }) {
  if (!url || blockedReason(url) !== null) return { status: 0, json: null, invalid: true, fetched: false };
  if (hostOptedOut(hostOf(url), optouts)) return { status: 0, json: null, invalid: false, fetched: false, skipped: true };
  const { signal: timeout, clear } = timeoutSignal(timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": userAgent },
      redirect: "manual",
      signal: anySignal([timeout, signal]),
    });
    if (res.status === 404 || res.status === 405 || res.status === 401 || res.status === 403) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Already closed.
      }
      return { status: res.status, json: null, invalid: false, fetched: true, missing: true };
    }
    if (res.status < 200 || res.status >= 300) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Already closed.
      }
      return { status: res.status, json: null, invalid: true, fetched: true };
    }
    const read = await Promise.race([
      readJson(res),
      new Promise((resolve) => {
        const fail = () => resolve({ json: null, invalid: true, timedOut: true });
        const combined = anySignal([timeout, signal]);
        if (combined?.aborted) fail();
        else combined?.addEventListener("abort", fail, { once: true });
      }),
    ]);
    return { status: res.status, json: read.json, invalid: read.invalid, fetched: true, timedOut: !!read.timedOut };
  } catch (err) {
    const timedOut = timeout.aborted || signal?.aborted || err?.name === "TimeoutError";
    return { status: 0, json: null, invalid: !timedOut, fetched: true, timedOut };
  } finally {
    clear();
  }
}

// Returns { checked, valid, broken }. broken is true when a retrieved document
// fails JSON or HTTPS URL checks, or when advertised authorization-server
// metadata is missing. A missing protected-resource document with no advertised
// servers is not treated as broken: many 401 servers still answer.
export async function checkOAuthDiscovery(remoteUrl, options = {}) {
  const userAgent = options.userAgent ?? STATUS_USER_AGENT;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const budget = { left: options.maxFetches ?? MAX_OAUTH_FETCHES_PER_REMOTE };
  const take = async (url) => {
    if (budget.left <= 0) return { status: 0, json: null, invalid: false, fetched: false, missing: true };
    budget.left--;
    return getMetadata(url, { userAgent, timeoutMs, signal: options.signal, optouts: options.optouts });
  };

  const advertised = resourceMetadataUrl(options.wwwAuthenticate, remoteUrl);
  const known = wellKnownUrls(remoteUrl);
  const resourceUrl = advertised || known.resourcePath || known.resource;
  const resource = await take(resourceUrl);
  let servers = [];
  if (resource.timedOut) return { checked: true, valid: false, broken: false, timedOut: true };
  if (resource.skipped) return { checked: true, valid: false, broken: false, skipped: true };
  if (resource.fetched && !resource.missing) {
    if (resource.invalid || !resource.json) return { checked: true, valid: false, broken: true };
    const parsed = validateProtectedResource(resource.json);
    if (!parsed.ok) return { checked: true, valid: false, broken: true };
    servers = parsed.servers.slice(0, MAX_AUTH_SERVERS_FOLLOWED);
  }

  const asUrl = servers[0] ? authServerMetadataUrl(servers[0]) : known.authServer;
  const auth = await take(asUrl);
  if (auth.timedOut) return { checked: true, valid: false, broken: false, timedOut: true };
  if (auth.skipped) return { checked: true, valid: false, broken: false, skipped: true };
  if (auth.fetched && !auth.missing) {
    if (auth.invalid || !validateAuthServer(auth.json)) {
      return { checked: true, valid: false, broken: true, authServer: auth.json ?? null };
    }
    return { checked: true, valid: true, broken: false, authServer: auth.json };
  }
  if (servers.length > 0) return { checked: true, valid: false, broken: true };
  return { checked: true, valid: false, broken: false };
}
