// mcp-lock CLI implementation.
// Exit codes:
//   0 = clean match or command succeeded
//   1 = drift or mismatch detected on check
//   2 = usage error, invalid lockfile, or network/API error

import { resolve } from "node:path";
import {
  ApiError,
  DEFAULT_API_BASE,
  fetchProvenanceBatch,
  fetchProvenanceByServer,
  fetchProvenanceByUrl,
  normalizeApiBase,
} from "./api.mjs";
import { compareLockfile, formatCheckReport } from "./diff.mjs";
import { discoverFromConfigs } from "./discover.mjs";
import {
  DEFAULT_LOCKFILE,
  LockfileError,
  buildLockfile,
  readLockfile,
  writeLockfile,
} from "./lockfile.mjs";

export const VERSION = "0.1.0";

const HELP_TEXT = `mcp-lock v${VERSION}
Pin remote MCP server provenance and catch silent tool, auth, or owner drift in CI.

Usage:
  mcp-lock init   [--config <path>] [--server <id>] [--url <remote-url>] [--lockfile <path>] [--api <base-url>] [--json]
  mcp-lock check  [--lockfile <path>] [--api <base-url>] [--json]
  mcp-lock update [--lockfile <path>] [--api <base-url>] [--json]

Options:
  --config <path>     MCP config file to scan (repeatable). Defaults to .cursor/mcp.json, .mcp.json, claude_desktop_config.json.
  --server <id>       Registry server name or slug to include (repeatable).
  --url <remote-url>  Remote MCP server URL to include (repeatable).
  --lockfile <path>   Path to lockfile (default: mcp-lock.json).
  --api <base-url>    Provenance API base URL (default: https://mcp.nodewright.com).
  --json              Output machine-readable JSON.
  -h, --help          Show this help message.
  -v, --version       Show version.

Exit codes:
  0  Clean match (or lockfile written)
  1  Drift or repo-owner mismatch detected
  2  Usage error, malformed lockfile, or network/API error
`;

export function parseArgs(argv) {
  const args = [...argv];
  if (args.length === 0) return { command: "help", flags: {} };
  const first = args[0];
  if (first === "-h" || first === "--help" || first === "help") return { command: "help", flags: {} };
  if (first === "-v" || first === "--version" || first === "version") return { command: "version", flags: {} };

  const command = first;
  if (!["init", "check", "update"].includes(command)) {
    throw new UsageError(`Unknown command: ${command}. Run "mcp-lock --help" for usage.`);
  }

  const flags = {
    configs: [],
    servers: [],
    urls: [],
    lockfile: DEFAULT_LOCKFILE,
    api: process.env.MCP_LOCK_API_URL || DEFAULT_API_BASE,
    apiExplicit: Boolean(process.env.MCP_LOCK_API_URL),
    json: false,
  };

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token === "--json") {
      flags.json = true;
    } else if (token === "-h" || token === "--help") {
      return { command: "help", flags };
    } else if (token === "--config" || token === "--server" || token === "--url" || token === "--lockfile" || token === "--api") {
      const value = args[++i];
      if (!value || value.startsWith("-")) {
        throw new UsageError(`Missing value for ${token}.`);
      }
      if (token === "--config") flags.configs.push(value);
      else if (token === "--server") flags.servers.push(value);
      else if (token === "--url") flags.urls.push(value);
      else if (token === "--lockfile") flags.lockfile = value;
      else if (token === "--api") { flags.api = value; flags.apiExplicit = true; }
    } else {
      throw new UsageError(`Unknown option: ${token}. Run "mcp-lock --help" for usage.`);
    }
  }

  return { command, flags };
}

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

export async function runCli(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;

  try {
    const { command, flags } = parseArgs(argv);
    if (command === "help") {
      stdout(HELP_TEXT.trimEnd());
      return 0;
    }
    if (command === "version") {
      stdout(VERSION);
      return 0;
    }

    const apiBase = normalizeApiBase(flags.api);
    const lockPath = resolve(cwd, flags.lockfile);

    if (command === "init") {
      const shouldScanConfigs = flags.configs.length > 0 || (flags.servers.length === 0 && flags.urls.length === 0);
      const discovered = shouldScanConfigs
        ? discoverFromConfigs({ cwd, configPaths: flags.configs })
        : { entries: [], scannedFiles: [] };

      const urlsToLookup = [...new Set([...discovered.entries.map((e) => e.url), ...flags.urls])];
      const serversToLookup = [...new Set(flags.servers)];

      if (urlsToLookup.length === 0 && serversToLookup.length === 0) {
        throw new UsageError(
          "No remote MCP servers found. Pass --config <path>, --server <id-or-slug>, or --url <remote-url>.",
        );
      }

      const recordsById = new Map();
      const missing = [];

      if (serversToLookup.length > 0) {
        const batch = await fetchProvenanceBatch(apiBase, serversToLookup, { fetchImpl });
        for (const id of serversToLookup) {
          const found = batch.matched.get(id.toLowerCase());
          if (found) recordsById.set(found.id, found);
          else missing.push(id);
        }
      }

      for (const remoteUrl of urlsToLookup) {
        const found = await fetchProvenanceByUrl(apiBase, remoteUrl, { fetchImpl });
        if (found) recordsById.set(found.id, found);
        else missing.push(remoteUrl);
      }

      if (recordsById.size === 0) {
        throw new UsageError(`None of the requested servers were found in the provenance API: ${missing.join(", ")}`);
      }

      const records = [...recordsById.values()];
      const lockfile = buildLockfile({ api: apiBase, records });
      writeLockfile(lockPath, lockfile);

      const mismatches = records.filter((r) => r.repo_owner_mismatch).map((r) => r.id);
      if (flags.json) {
        stdout(
          JSON.stringify(
            {
              lockfile: flags.lockfile,
              pinned: records.length,
              missing,
              warnings: mismatches.map((id) => `repo_owner_mismatch:${id}`),
            },
            null,
            2,
          ),
        );
      } else {
        stdout(`Wrote ${flags.lockfile} with ${records.length} pinned remote MCP server(s).`);
        if (missing.length > 0) {
          stderr(`Warning: ${missing.length} target(s) not found in provenance API: ${missing.join(", ")}`);
        }
        if (mismatches.length > 0) {
          stderr(`Warning: repo_owner_mismatch flagged on: ${mismatches.join(", ")}`);
        }
      }
      return 0;
    }

    if (command === "check") {
      const lockfile = readLockfile(lockPath);
      const effectiveApi = flags.apiExplicit || !lockfile.api ? apiBase : normalizeApiBase(lockfile.api);
      const ids = Object.values(lockfile.servers).map((s) => s.id);
      const { matched } = ids.length > 0 ? await fetchProvenanceBatch(effectiveApi, ids, { fetchImpl }) : { matched: new Map() };
      const report = compareLockfile(lockfile, matched);

      if (flags.json) {
        stdout(JSON.stringify(report, null, 2));
      } else {
        stdout(formatCheckReport(report));
      }
      return report.ok ? 0 : 1;
    }

    if (command === "update") {
      const existing = readLockfile(lockPath);
      const effectiveApi = flags.apiExplicit || !existing.api ? apiBase : normalizeApiBase(existing.api);
      const ids = Object.values(existing.servers).map((s) => s.id);
      const { matched } = ids.length > 0 ? await fetchProvenanceBatch(effectiveApi, ids, { fetchImpl }) : { matched: new Map() };

      const updatedRecords = [];
      const missing = [];
      for (const pinned of Object.values(existing.servers)) {
        const live = matched.get(pinned.id.toLowerCase()) ?? matched.get(pinned.slug.toLowerCase());
        if (live?.opted_out) throw new ApiError(`Cannot update lockfile: server "${pinned.id}" opted out of monitoring.`);
        if (live) updatedRecords.push(live);
        else missing.push(pinned.id);
      }

      if (missing.length > 0) {
        throw new ApiError(`Cannot update lockfile: server(s) not found in provenance API: ${missing.join(", ")}`);
      }

      const nextLock = buildLockfile({ api: effectiveApi, records: updatedRecords });
      writeLockfile(lockPath, nextLock);
      if (flags.json) {
        stdout(JSON.stringify({ lockfile: flags.lockfile, updated: updatedRecords.length }, null, 2));
      } else {
        stdout(`Updated ${flags.lockfile} with fresh provenance for ${updatedRecords.length} server(s).`);
      }
      return 0;
    }

    return 2;
  } catch (err) {
    if (err instanceof UsageError || err instanceof LockfileError || err instanceof ApiError) {
      stderr(`Error: ${err.message}`);
      return 2;
    }
    stderr(`Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

export { fetchProvenanceByServer };
