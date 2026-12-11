#!/usr/bin/env node
// Zero-dep stdio MCP server for the official MCP Registry (read-only).
// Transport: newline-delimited JSON-RPC on stdin/stdout (MCP stdio).
// The tools, search, and allowlist live in lib/core.mjs, shared with the remote
// Streamable HTTP handler (remote/http.mjs).

import { readFileSync } from "node:fs";
import readline from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { handleRequest, rpcError, setPackageVersion } from "./lib/core.mjs";

const FALLBACK_VERSION = "0.0.0";

function readPackageVersion() {
  try {
    const parsed = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version;
    }
  } catch {
    // Missing or unreadable package.json. Stay startable with a non-release version.
  }
  return FALLBACK_VERSION;
}

setPackageVersion(readPackageVersion());

function writeMessage(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function onLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    writeMessage(rpcError(null, -32700, "Parse error"));
    return;
  }
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg.id !== undefined) writeMessage(rpcError(msg.id ?? null, -32600, "Invalid Request"));
    return;
  }
  // Notifications have no id and must not be answered.
  if (msg.id === undefined) return;
  const response = await handleRequest(msg);
  if (response) writeMessage(response);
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

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain.then(() => onLine(line)).catch((err) => {
      process.stderr.write(`mcp-registry: unexpected error: ${err?.stack || err}\n`);
    });
  });
  rl.on("close", () => {
    chain.finally(() => process.exit(0));
  });
}

if (isMainModule()) {
  startStdio();
}

export {
  ALLOWED_REGISTRY_ORIGIN,
  OFFICIAL_NAMESPACES,
  DESCRIPTION_MAX_CHARS,
  MAX_RESPONSE_BODY_BYTES,
  RegistryError,
  SERVER_INFO,
  TOOLS,
  UNTRUSTED_THIRD_PARTY_LABEL,
  PRODUCT_KEYS,
  capText,
  executeToolCall,
  namespaceSearchesFor,
  publisherOf,
  resolveRegistryUrl,
  searchSpellings,
  vendorKeyOf,
} from "./lib/core.mjs";
