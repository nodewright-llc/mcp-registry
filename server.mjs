#!/usr/bin/env node
// Zero-dep stdio MCP server for the official MCP Registry (read-only).
// Transport: newline-delimited JSON-RPC on stdin/stdout (MCP stdio).
// The tools, search, and allowlist live in lib/core.mjs, shared with the remote
// Streamable HTTP handler (remote/http.mjs).

import { lookup } from "node:dns/promises";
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

// Every address a hostname resolves to, for check_server_health's SSRF guard
// (lib/health.mjs refuses a remote whose hostname resolves to a private,
// loopback, or metadata address, and connects only to the addresses returned
// here, without a second lookup). Node only; the Worker has no such check.
async function resolveHostAddresses(hostname) {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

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
  // No analytics hook: the stdio server collects nothing.
  const response = await handleRequest(msg, { resolveHost: resolveHostAddresses });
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

const README_URL = "https://github.com/nodewright-llc/mcp-registry#readme";

function printHelp(stream = process.stdout) {
  stream.write(
    [
      "NodeWright MCP Registry",
      "Read-only MCP server for searching the official MCP Registry.",
      "Transport: stdio (newline-delimited JSON-RPC on stdin and stdout).",
      `Docs: ${README_URL}`,
      "",
      "Usage:",
      "  nodewright-mcp-registry",
      "  nodewright-mcp-registry --help",
      "  nodewright-mcp-registry --version",
      "",
    ].join("\n"),
  );
}

function handleCliFlags(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  if (argv.includes("--version")) {
    process.stdout.write(`${readPackageVersion()}\n`);
    process.exit(0);
  }
  const unknown = argv.find((arg) => arg.startsWith("-"));
  if (unknown) {
    process.stderr.write(`nodewright-mcp-registry: unknown flag: ${unknown}\n`);
    printHelp(process.stderr);
    process.exit(1);
  }
}

function startStdio() {
  if (process.stdin.isTTY) {
    process.stderr.write("nodewright-mcp-registry is a stdio MCP server waiting for a client.\n");
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain.then(() => onLine(line)).catch((err) => {
      process.stderr.write(`mcp-registry: unexpected error: ${err?.stack || err}\n`);
    });
  });
  rl.on("close", () => {
    // Exit naturally once pending work is done. Calling process.exit() while a
    // just-used HTTPS socket is closing trips a libuv assertion on Windows
    // (seen with Node 24 after a check_server_health probe). The unref'd timer
    // only forces the exit if something still holds the event loop open.
    chain.finally(() => {
      process.exitCode = 0;
      setTimeout(() => process.exit(0), 2000).unref();
    });
  });
}

if (isMainModule()) {
  handleCliFlags(process.argv.slice(2));
  startStdio();
}

export { resolveHostAddresses };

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
  officialVendorsOf,
  publisherOf,
  resolveRegistryUrl,
  searchSpellings,
  vendorKeyOf,
} from "./lib/core.mjs";
