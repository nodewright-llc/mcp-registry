// Stateless, read-only MCP Streamable HTTP handler for the MCP Registry tools.
// It takes a web-standard Request and returns a Response, so the same code runs
// on Cloudflare Workers (remote/worker.mjs) and on Node 18+ (remote/node.mjs).
// The tools themselves come from lib/core.mjs, shared with the stdio server.
//
// Transport notes (MCP Streamable HTTP, protocol 2025-03-26 and later):
// - One endpoint (/mcp). POST carries one JSON-RPC message. A request gets one
//   JSON response (or a single-event SSE stream when the client accepts only
//   text/event-stream). A notification or response gets 202 with no body.
// - Stateless: no Mcp-Session-Id, no server-initiated stream, so GET and DELETE
//   on /mcp answer 405.
// - Public and read-only with no credentials or cookies, so CORS allows any
//   origin. There is nothing on the endpoint that a cross-site page could misuse.

import {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  getPackageVersion,
  handleRequest,
  rpcError,
} from "../lib/core.mjs";
import { SERVER_NAME, installLinks, landingHtml } from "./landing.mjs";
import { SITE_SECURITY_HEADERS, sitePage } from "./site-pages.mjs";
import { AI_CATALOG_PATH, aiCatalogResponse } from "./ai-catalog.mjs";
import { LLMS_TXT_PATH, llmsTxtResponse } from "./llms-txt.mjs";
import { WEBMCP_ORIGIN_TRIAL, webmcpResponse } from "./webmcp.mjs";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
// Static file OpenAI fetches to verify a ChatGPT plugin directory submission.
// The body is the exact token, with no extra whitespace or HTML.
const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
const OPENAI_APPS_CHALLENGE_BODY = "6wXXW40h20MFqZiDBvYlqcRAbCXkgJFzfRTsLaIfErI";
// Static file Meta fetches to verify an MCP server directory submission.
// The body is the exact challenge line, with no extra whitespace or HTML.
const MUSE_CHALLENGE_PATH =
  "/.well-known/muse-challenge/efcd792e82c5a52108017a523a4a89da81f9966be69f88eb7b3a3a9bae7fa061";
const MUSE_CHALLENGE_BODY =
  "muse-challenge=efcd792e82c5a52108017a523a4a89da81f9966be69f88eb7b3a3a9bae7fa061";
// GET / and GET /health are static: no registry fetch, no tool call. A short
// public max-age lets browsers and any cache in front reuse them. (On Workers
// each request that reaches the Worker still counts as one invocation.)
const INFO_CACHE_CONTROL = "public, max-age=300";
const HEALTH_CACHE_CONTROL = "public, max-age=60";
const MAX_REQUEST_BODY_BYTES = 65_536;
// The whole request, including every registry fetch a search makes. Registry
// fetches have their own 20s timeout and retries; this bounds the total so a
// web client always gets an answer.
const REQUEST_DEADLINE_MS = 30_000;
// How much of an unsupported MCP-Protocol-Version value the error message echoes.
const MAX_ECHOED_HEADER_CHARS = 40;
// Retry-After for a rate-limited request when the caller does not give one: the
// longest window the Cloudflare rate-limit binding supports.
const DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version, Retry-After",
  "Access-Control-Max-Age": "86400",
};

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function withCors(headers = {}) {
  return { ...CORS_HEADERS, "Cache-Control": "no-store", ...headers };
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: withCors({ "Content-Type": "application/json", ...headers }),
  });
}

function errorResponse(status, code, message, headers = {}) {
  return jsonResponse(status, rpcError(null, code, message), headers);
}

function emptyResponse(status, headers = {}) {
  return new Response(null, { status, headers: withCors(headers) });
}

// Media types the client accepts, lowercased, without parameters. A missing
// Accept header means anything.
function acceptedTypes(request) {
  const header = request.headers.get("accept");
  if (!header || !header.trim()) return new Set(["*/*"]);
  return new Set(
    header
      .split(",")
      .map((part) => part.split(";")[0].trim().toLowerCase())
      .filter(Boolean),
  );
}

function responseFormat(request) {
  const types = acceptedTypes(request);
  if (types.has("application/json") || types.has("application/*") || types.has("*/*")) return "json";
  if (types.has("text/event-stream") || types.has("text/*")) return "sse";
  return null;
}

function checkProtocolHeader(request) {
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !SUPPORTED_PROTOCOLS.has(version.trim())) {
    throw new HttpError(400, -32600, `Unsupported MCP-Protocol-Version: ${version.slice(0, MAX_ECHOED_HEADER_CHARS)}. Supported versions: ${[...SUPPORTED_PROTOCOLS].join(", ")}.`);
  }
}

async function readBody(request) {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_REQUEST_BODY_BYTES) {
    throw new HttpError(413, -32600, `Request body is larger than ${MAX_REQUEST_BODY_BYTES} bytes. Send a smaller request.`);
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BODY_BYTES) {
        throw new HttpError(413, -32600, `Request body is larger than ${MAX_REQUEST_BODY_BYTES} bytes. Send a smaller request.`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Already closed.
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, -32700, "Parse error: request body is not valid UTF-8.");
  }
}

function isRequestMessage(msg) {
  return (
    msg !== null &&
    typeof msg === "object" &&
    !Array.isArray(msg) &&
    msg.jsonrpc === "2.0" &&
    typeof msg.method === "string" &&
    msg.id !== undefined
  );
}

function isNotificationOrResponse(msg) {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") return false;
  if (typeof msg.method === "string") return msg.id === undefined;
  return msg.id !== undefined && ("result" in msg || "error" in msg);
}

function validId(id) {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

// Runs work(signal) with a deadline. When the deadline passes it resolves null
// and aborts the signal, which cancels the registry fetches still in flight
// (lib/core.mjs registryFetch), so a 504 does not leave work running behind it.
// AbortController and setTimeout are web-standard: this is the same on Node and
// on Cloudflare Workers.
function withDeadline(work, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, ms);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

// The rate-limit key: the client IP Cloudflare puts in CF-Connecting-IP. Every
// request that reaches a Worker has it; clients cannot set it.
function clientKey(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function rateLimitedResponse(rateLimit) {
  const retryAfter =
    Number.isInteger(rateLimit.retryAfterSeconds) && rateLimit.retryAfterSeconds > 0
      ? rateLimit.retryAfterSeconds
      : DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS;
  return errorResponse(429, -32000, `Rate limit exceeded. Retry after ${retryAfter} seconds.`, {
    "Retry-After": String(retryAfter),
  });
}

// rateLimit: { limiter, retryAfterSeconds?, key? }. limiter has limit({ key })
// resolving to { success } (Cloudflare's rate-limit binding). Returns a 429
// Response when the client is over the limit, otherwise null. The key is the
// client IP. Mcp-Session-Id is not counted: a session key at the same limit as
// the IP could never block anything the IP key would not, and a client picks
// its own session id. A limiter that throws lets the request through (fail
// open) and is reported to onError: a broken limiter must not take the
// endpoint down.
async function checkRateLimit(request, options, rateLimit = options.rateLimit) {
  const limiter = rateLimit?.limiter;
  if (!limiter || typeof limiter.limit !== "function") return null;
  try {
    const key = typeof rateLimit.key === "function" ? rateLimit.key(request) : clientKey(request);
    const outcome = await limiter.limit({ key });
    if (outcome?.success === false) return rateLimitedResponse(rateLimit);
  } catch (err) {
    try {
      options.onError?.(err);
    } catch {
      // A failing logger must not change the answer.
    }
    return null;
  }
  return null;
}

async function handlePost(request, deadlineMs, options) {
  checkProtocolHeader(request);
  const format = responseFormat(request);
  if (!format) {
    throw new HttpError(406, -32600, "Accept must allow application/json or text/event-stream.");
  }
  const contentType = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, -32600, "Content-Type must be application/json.");
  }

  const text = await readBody(request);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    throw new HttpError(400, -32700, "Parse error. Send one JSON-RPC 2.0 message encoded as valid JSON.");
  }
  if (Array.isArray(msg)) {
    throw new HttpError(400, -32600, "Batch requests are not supported. Send one JSON-RPC message per POST.");
  }
  if (isNotificationOrResponse(msg)) return emptyResponse(202);
  if (!isRequestMessage(msg)) {
    const id = msg && typeof msg === "object" && validId(msg.id) ? msg.id : null;
    return jsonResponse(400, rpcError(id, -32600, "Invalid Request. Send one JSON-RPC 2.0 object with a method and an id."));
  }
  if (!validId(msg.id)) {
    return jsonResponse(400, rpcError(null, -32600, "Invalid Request: id must be a string or number."));
  }
  // check_server_health makes outbound probes to third-party servers, so it
  // has its own lower per-IP limit on top of the general one.
  if (msg.method === "tools/call" && msg.params?.name === "check_server_health") {
    const limited = await checkRateLimit(request, options, options.healthRateLimit);
    if (limited) return limited;
  }

  const coreOptions = {};
  if (options.registryCache) coreOptions.cache = options.registryCache;
  if (options.resultCache) coreOptions.resultCache = options.resultCache;
  if (typeof options.resolveHost === "function") coreOptions.resolveHost = options.resolveHost;
  if (typeof options.ownEndpoint === "string" && options.ownEndpoint) coreOptions.ownEndpoint = options.ownEndpoint;
  if (typeof options.statusFetch === "function") coreOptions.statusFetch = options.statusFetch;
  // At most one analytics event per tools/call. The event is built from the
  // tool name, its arguments, the result and the timing only, never from the
  // Request (remote/analytics.mjs).
  const analytics = msg.method === "tools/call" ? options.analytics : null;
  let recorded = false;
  const record = (info) => {
    if (recorded || !analytics || typeof analytics.record !== "function") return;
    recorded = true;
    try {
      analytics.record(info);
    } catch {
      // Analytics can never change the answer.
    }
  };
  if (analytics) coreOptions.onToolResult = record;
  const started = Date.now();
  const response = await withDeadline((signal) => handleRequest(msg, { signal, ...coreOptions }), deadlineMs);
  if (response === null) {
    record({
      tool: msg.params?.name,
      args: msg.params?.arguments,
      payload: null,
      status: "deadline",
      latencyMs: Date.now() - started,
    });
    // Only a timeout gets here: every request with an id gets an answer from the core.
    return jsonResponse(504, rpcError(msg.id, -32603, `Timed out after ${deadlineMs}ms. Retry later, or use a smaller limit or a narrower query.`));
  }

  const headers = {};
  if (msg.method === "initialize" && response.result?.protocolVersion) {
    headers["MCP-Protocol-Version"] = response.result.protocolVersion;
  }
  if (format === "sse") {
    const body = `event: message\ndata: ${JSON.stringify(response)}\n\n`;
    return new Response(body, {
      status: 200,
      headers: withCors({ "Content-Type": "text/event-stream", ...headers }),
    });
  }
  return jsonResponse(200, response, headers);
}

// Browsers (Accept prefers text/html) get a small HTML page that says what
// the site does, links to live status, and lists install buttons; everything
// else gets JSON, as before, now with the same links in `install`.
function wantsHtml(request) {
  const types = acceptedTypes(request);
  return types.has("text/html") && !types.has("application/json");
}

function infoResponse(request, method) {
  const url = new URL(request.url);
  const endpoint = `${url.origin}${MCP_PATH}`;
  const vary = { Vary: "Accept", "Cache-Control": INFO_CACHE_CONTROL };
  if (wantsHtml(request)) {
    const html = landingHtml({ endpoint, version: getPackageVersion() });
    return new Response(method === "HEAD" ? null : html, {
      status: 200,
      headers: withCors({ "Content-Type": "text/html; charset=utf-8", "Origin-Trial": WEBMCP_ORIGIN_TRIAL, ...vary }),
    });
  }
  const links = installLinks(endpoint);
  return jsonResponse(
    200,
    {
      name: "mcp-registry",
      version: getPackageVersion(),
      description:
        "NodeWright Registry: verified vendor ranking, SSRF-guarded live health checks, and status telemetry on the official MCP Registry. Connect an MCP client to the endpoint below.",
      endpoint,
      transport: "streamable-http",
      protocolVersion: PROTOCOL_VERSION,
      source: "https://github.com/nodewright-llc/mcp-registry",
      skills: {
        extension: "io.modelcontextprotocol/skills",
        uri: "skill://mcp-registry/SKILL.md",
        methods: ["skills/list", "skills/get", "resources/list", "resources/read"],
      },
      install: {
        name: SERVER_NAME,
        cursor: links.cursor,
        cursorWeb: links.cursorWeb,
        vscode: links.vscode,
        vscodeWeb: links.vscodeWeb,
        claudeCode: links.claudeCode,
        claudeDesktop: links.claudeDesktop,
        stdioBridge: links.mcpRemote,
      },
    },
    vary,
  );
}

// Liveness for uptime checks and directory probes: static JSON, no registry
// fetch and no tool call, so a probe costs one cheap invocation. It says the
// Worker is serving, not that the upstream registry is up.
function healthResponse(method) {
  const body = JSON.stringify({ status: "ok", name: "mcp-registry", version: getPackageVersion() });
  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: withCors({ "Content-Type": "application/json", "Cache-Control": HEALTH_CACHE_CONTROL }),
  });
}

// Same HEAD behavior as the other static pages: status and headers, no body.
function openaiAppsChallengeResponse(method) {
  return new Response(method === "HEAD" ? null : OPENAI_APPS_CHALLENGE_BODY, {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function museChallengeResponse(method) {
  return new Response(method === "HEAD" ? null : MUSE_CHALLENGE_BODY, {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

// options.deadlineMs overrides the whole-request deadline (tests use a short one).
// options.onError(err) is called with an unexpected error before the generic 500
// answer, which never includes the error's details (remote/node.mjs logs it).
// options.rateLimit ({ limiter, retryAfterSeconds }) answers 429 with
// Retry-After when the limiter refuses the client. options.healthRateLimit (same
// shape) is checked as well for each tools/call of check_server_health. A CORS preflight and the
// static pages (/privacy, /terms, /support, and the OpenAI and Muse challenge
// files) do not count. options.registryCache (remote/registry-cache.mjs
// createRegistryCache().forRequest()) caches registry responses for tools/call,
// and options.resultCache (createSearchResultCache().forRequest()) caches
// finished search_servers results. remote/worker.mjs passes all three; without
// them nothing is limited or cached. options.analytics ({ record(info) }, from
// remote/analytics.mjs createAnalytics) gets one event per tools/call; only the
// Worker passes it, and only when its MCP_ANALYTICS binding exists.
// options.resolveHost(hostname) lets check_server_health refuse hostnames that
// resolve to private addresses (remote/node.mjs passes one).
// options.ownEndpoint, when set by the hosted Worker, makes a health probe of
// that exact URL an in-process success instead of a same-zone self-fetch.
// options.statusFetch, when set by the hosted Worker, reads per-server status
// JSON through the STATUS_WORKER Service Binding. Without it, status-index uses
// global fetch.
async function handleMcpHttp(request, options = {}) {
  const deadlineMs = Number.isFinite(options.deadlineMs) ? options.deadlineMs : REQUEST_DEADLINE_MS;
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") return emptyResponse(204);

    if (method === "GET" || method === "HEAD") {
      if (path === OPENAI_APPS_CHALLENGE_PATH) return openaiAppsChallengeResponse(method);
      if (path === MUSE_CHALLENGE_PATH) return museChallengeResponse(method);
      const siteHtml = sitePage(path);
      if (siteHtml) {
        return new Response(method === "HEAD" ? null : siteHtml, {
          status: 200,
          headers: withCors({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
            ...SITE_SECURITY_HEADERS,
          }),
        });
      }
    }

    const limited = await checkRateLimit(request, options);
    if (limited) return limited;

    if (url.pathname === "/favicon.ico" && (method === "GET" || method === "HEAD")) return emptyResponse(204, { "Cache-Control": "public, max-age=86400" });
    if (path === "/") {
      if (method === "GET" || method === "HEAD") return infoResponse(request, method);
      return errorResponse(405, -32600, "Method not allowed.", { Allow: "GET, HEAD, OPTIONS" });
    }
    if (path === AI_CATALOG_PATH) {
      if (method === "GET" || method === "HEAD") return aiCatalogResponse(method);
      return errorResponse(405, -32600, "Method not allowed.", { Allow: "GET, HEAD, OPTIONS" });
    }
    if (path === LLMS_TXT_PATH) {
      if (method === "GET" || method === "HEAD") return llmsTxtResponse(method);
      return errorResponse(405, -32600, "Method not allowed.", { Allow: "GET, HEAD, OPTIONS" });
    }
    if (path === "/webmcp.js") return webmcpResponse(method);
    if (path === HEALTH_PATH) {
      if (method === "GET" || method === "HEAD") return healthResponse(method);
      return errorResponse(405, -32600, "Method not allowed.", { Allow: "GET, HEAD, OPTIONS" });
    }
    if (path !== MCP_PATH) return errorResponse(404, -32600, `Not found. The MCP endpoint is ${MCP_PATH}.`);

    if (method === "POST") return await handlePost(request, deadlineMs, options);
    // Stateless server: no server-to-client stream and no session to end.
    return errorResponse(405, -32600, "Method not allowed. This stateless server only takes POST.", {
      Allow: "POST, OPTIONS",
    });
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.status, err.code, err.message, err.headers);
    try {
      options.onError?.(err);
    } catch {
      // A failing logger must not change the answer.
    }
    return errorResponse(500, -32603, "Internal error");
  }
}

export {
  DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS,
  HEALTH_PATH,
  MAX_REQUEST_BODY_BYTES,
  MCP_PATH,
  REQUEST_DEADLINE_MS,
  handleMcpHttp,
};
