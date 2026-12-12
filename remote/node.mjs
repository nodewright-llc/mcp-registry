#!/usr/bin/env node
// Runs the remote Streamable HTTP handler on Node's http server, for local
// testing and self-hosting: `node remote/node.mjs` then point an MCP client at
// http://127.0.0.1:8787/mcp. PORT and HOST override the defaults. The deployed
// endpoint uses remote/worker.mjs instead; both call the same handler.

import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

import { setPackageVersion } from "../lib/core.mjs";
import { resolveHostAddresses } from "../server.mjs";
import { handleMcpHttp } from "./http.mjs";

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return undefined;
  }
}

setPackageVersion(readPackageVersion());

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";

// Unexpected errors go to stderr; the client only ever sees "Internal error".
function logError(err) {
  const detail = err instanceof Error ? err.stack || err.message : String(err);
  process.stderr.write(`mcp-registry: internal error: ${detail}\n`);
}

function toRequest(req) {
  const host = req.headers.host || "localhost";
  const url = new URL(req.url || "/", `http://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = req.method || "GET";
  const init = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }
  return new Request(url, init);
}

async function sendResponse(res, response, method, closeConnection) {
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  // A body the handler refused (too large) may still be arriving. Close the
  // connection after the answer rather than reading the rest of it.
  if (closeConnection) headers.connection = "close";
  res.writeHead(response.status, headers);
  if (method === "HEAD" || response.body === null) {
    res.end();
    return;
  }
  res.end(Buffer.from(await response.arrayBuffer()));
}

function createNodeServer(options = {}) {
  const onError = options.onError ?? logError;
  // No analytics here: only the hosted Worker records anything.
  const resolveHost = options.resolveHost ?? resolveHostAddresses;
  return http.createServer(async (req, res) => {
    try {
      const response = await handleMcpHttp(toRequest(req), { ...options, onError, resolveHost });
      await sendResponse(res, response, req.method, !req.complete);
    } catch (err) {
      onError(err);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }));
    }
  });
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const host = process.env.HOST || DEFAULT_HOST;
  createNodeServer().listen(port, host, () => {
    process.stderr.write(`mcp-registry: Streamable HTTP on http://${host}:${port}/mcp\n`);
  });
}

export { DEFAULT_PORT, createNodeServer };
