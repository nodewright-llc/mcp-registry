// mcp-lock CLI implementation.
// Exit codes:
//   0 = clean match or command succeeded
//   1 = drift or mismatch detected on check
//   2 = usage error, invalid lockfile, or network/API error

import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  ApiError,
  DEFAULT_API_BASE,
  fetchProvenanceBatch,
  fetchProvenanceByServer,
  fetchProvenanceByUrl,
  normalizeApiBase,
} from "./api.mjs";
import { compareLockfile, formatCheckReport, selectLiveEndpoint } from "./diff.mjs";
import {
  claudeConfigCandidates,
  cursorConfigCandidates,
  discoverFromConfigs,
  importRemoteServersFromConfigFile,
  redactUrl,
  resolveImportConfig,
  sanitizeServerIdentifier,
  validatePublicRemoteUrl,
} from "./discover.mjs";
import {
  DEFAULT_LOCKFILE,
  LockfileError,
  buildLockfile,
  readLockfile,
  writeLockfile,
} from "./lockfile.mjs";


function hasCurrentEndpoint(record) {
  if (typeof record?.remote_url === "string" && record.remote_url.trim()) return true;
  const remotes = Array.isArray(record?.remotes) ? record.remotes : [];
  return remotes.some((r) => r?.active !== false && r?.retired !== true && typeof r?.url === "string" && r.url.trim());
}

export const VERSION = "0.2.0";

const HELP_TEXT = `mcp-lock v${VERSION}
Pin remote MCP server provenance and catch silent tool, auth, or owner drift in CI.
Covers public, no-sign-in remote MCP servers only. Servers that require sign-in can show different tools per login and cannot be diffed from public probes.

Usage:
  mcp-lock init   [--config <path>] [--from-cursor [path]] [--from-claude [path]] [--server <id>] [--url <remote-url>] [--lockfile <path>] [--api <base-url>] [--json]
  mcp-lock check  [--lockfile <path>] [--api <base-url>] [--json]
  mcp-lock update [--lockfile <path>] [--api <base-url>] [--json]

Options:
  --config <path>     MCP config file to scan (repeatable). Defaults to .cursor/mcp.json, .mcp.json, mcp_config.json, claude_desktop_config.json.
  --from-cursor [path] Import remote servers from a Cursor MCP config (init only).
                      Default: ./.cursor/mcp.json, then ~/.cursor/mcp.json.
  --from-claude [path] Import remote servers from a Claude MCP config (init only).
                      Default: ./.mcp.json, then the Claude Desktop config for this OS.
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
    fromCursor: [],
    fromClaude: [],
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
      else if (token === "--api") {
        flags.api = value;
        flags.apiExplicit = true;
      }
    } else if (token === "--from-cursor" || token === "--from-claude" || token.startsWith("--from-cursor=") || token.startsWith("--from-claude=")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token : token.slice(0, eq);
      let path = null;
      if (eq !== -1) {
        path = token.slice(eq + 1);
        if (!path) throw new UsageError("Missing value for " + name + ".");
      } else {
        const next = args[i + 1];
        if (next && !next.startsWith("-")) {
          path = next;
          i++;
        }
      }
      if (name === "--from-cursor") flags.fromCursor.push(path);
      else flags.fromClaude.push(path);
    } else {
      throw new UsageError(`Unknown option: ${token}. Run "mcp-lock --help" for usage.`);
    }
  }

  if (
    command !== "init" &&
    (flags.configs.length > 0 || flags.servers.length > 0 || flags.urls.length > 0 || flags.fromCursor.length > 0 || flags.fromClaude.length > 0)
  ) {
    throw new UsageError(`--config, --from-cursor, --from-claude, --server, and --url are only valid with init, not ${command}.`);
  }

  return { command, flags };
}

function dedupeRemoteUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const raw of urls) {
    const check = validatePublicRemoteUrl(raw);
    const key = check.ok ? check.normalizedUrl : String(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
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
  const platform = io.platform ?? process.platform;
  const env = io.env ?? process.env;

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
      const importRequested = flags.fromCursor.length > 0 || flags.fromClaude.length > 0;
      const shouldScanConfigs =
        flags.configs.length > 0 || (!importRequested && flags.servers.length === 0 && flags.urls.length === 0);
      const discovered = shouldScanConfigs
        ? discoverFromConfigs({ cwd, configPaths: flags.configs })
        : { entries: [], skipped: [], scannedFiles: [] };

      const imports = [];
      const importJobs = [
        ...flags.fromCursor.map((path) => ({ kind: "cursor", path })),
        ...flags.fromClaude.map((path) => ({ kind: "claude", path })),
      ];
      for (const job of importJobs) {
        // Resolve the home directory only when a default import location needs it,
        // so check/update and explicit-path imports still work without a home directory.
        const homeDir = job.path ? "" : (io.homeDir ?? homedir());
        const candidates =
          job.kind === "cursor"
            ? cursorConfigCandidates({ cwd, homeDir })
            : claudeConfigCandidates({ cwd, homeDir, platform, env });
        let resolved;
        let imported;
        try {
          resolved = resolveImportConfig({
            explicitPath: job.path,
            candidates,
            cwd,
            label: job.kind === "cursor" ? "Cursor" : "Claude",
          });
          imported = importRemoteServersFromConfigFile(resolved.abs, resolved.display);
        } catch (err) {
          throw new UsageError(err instanceof Error ? err.message : String(err));
        }
        imports.push(imported);
        discovered.skipped.push(...imported.skipped);
        for (const item of imported.entries) discovered.entries.push(item);
        stderr(
          `Imported ${imported.remoteCount} remote MCP server(s) from ${imported.path} (skipped ${imported.stdioSkipped} local stdio server(s)).`,
        );
      }

      for (const s of discovered.skipped) {
        if (!flags.json) {
          stderr(`Warning: skipped "${s.alias}" (${s.redactedUrl}) from ${s.source}: ${s.reason}`);
        }
      }

      if (importRequested) {
        const importedRemote = imports.reduce((n, item) => n + item.remoteCount, 0);
        const otherTargets = flags.servers.length > 0 || flags.urls.length > 0 || flags.configs.length > 0;
        if (importedRemote === 0 && discovered.entries.length === 0 && !otherTargets) {
          const detail = imports
            .map((item) => `${item.path} (skipped ${item.stdioSkipped} local stdio server(s))`)
            .join("; ");
          throw new UsageError(
            `No remote MCP servers found in ${detail}. Local stdio servers are not pinned. Pass --server <id> or --url <remote-url> to pin a remote server.`,
          );
        }
      }

      const urlsToLookup = dedupeRemoteUrls([...discovered.entries.map((e) => e.url), ...flags.urls]);
      const serversToLookup = [];
      for (const raw of [...new Set(flags.servers)]) {
        const safe = sanitizeServerIdentifier(raw);
        if (!safe.ok) {
          throw new UsageError(`Refusing --server value (${safe.display}): ${safe.reason}`);
        }
        serversToLookup.push(safe.value);
      }

      if (urlsToLookup.length === 0 && serversToLookup.length === 0) {
        throw new UsageError(
          "No safe public remote MCP servers found. Pass --config <path>, --server <id-or-slug>, or --url <remote-url>.",
        );
      }

      const recordsByKey = new Map();
      const missing = [];

      if (serversToLookup.length > 0) {
        const batch = await fetchProvenanceBatch(apiBase, serversToLookup, { fetchImpl });
        const notFoundLower = new Set(batch.notFound.map((x) => x.toLowerCase()));
        for (const id of serversToLookup) {
          const explicitlyMissing = batch.notFound.includes(id);
          let found = explicitlyMissing ? null : batch.matched.get(id) ?? batch.matched.get(id.toLowerCase()) ?? null;
          // Handle historical slug aliases that resolved on the Worker under their canonical id/slug
          if (!explicitlyMissing && !found && !notFoundLower.has(id.toLowerCase())) {
            found = await fetchProvenanceByServer(apiBase, id, { fetchImpl });
          }
          if (!found) {
            missing.push(id);
          } else if (found.opted_out) {
            throw new UsageError(`Cannot pin server "${found.id}": the owner opted out of monitoring.`);
          } else if (!hasCurrentEndpoint(found)) {
            throw new UsageError(`Cannot pin server "${found.id}": it has no current remote endpoint to verify.`);
          } else {
            recordsByKey.set(`${found.id}#${found.remote_url ?? ""}`, found);
          }
        }
      }

      for (const remoteUrl of urlsToLookup) {
        const found = await fetchProvenanceByUrl(apiBase, remoteUrl, { fetchImpl });
        if (!found) {
          missing.push(redactUrl(remoteUrl));
        } else if (found.opted_out) {
          throw new UsageError(`Cannot pin server "${found.id}" (${redactUrl(remoteUrl)}): the owner opted out of monitoring.`);
        } else if (!hasCurrentEndpoint(found)) {
          throw new UsageError(`Cannot pin server "${found.id}" (${redactUrl(remoteUrl)}): it has no current remote endpoint to verify.`);
        } else {
          recordsByKey.set(`${found.id}#${found.remote_url ?? ""}`, found);
        }
      }

      if (recordsByKey.size === 0) {
        throw new UsageError(`None of the requested servers were found in the provenance API: ${missing.join(", ")}`);
      }

      const records = [...recordsByKey.values()];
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
              skipped: discovered.skipped,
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
      // Never trust lockfile.api: the lockfile lives in the repository and could
      // point verification at an attacker-controlled server. Only --api or
      // MCP_LOCK_API_URL may override DEFAULT_API_BASE.
      const effectiveApi = apiBase;
      const ids = [...new Set(Object.values(lockfile.servers).map((s) => s.id))];
      const { matched } = await fetchProvenanceBatch(effectiveApi, ids, { fetchImpl });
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
      // Same rule as check: lockfile.api is untrusted input.
      const effectiveApi = apiBase;
      const ids = [...new Set(Object.values(existing.servers).map((s) => s.id))];
      const { matched } = await fetchProvenanceBatch(effectiveApi, ids, { fetchImpl });

      const updatedRecords = [];
      const missing = [];
      for (const pinned of Object.values(existing.servers)) {
        const candidate = matched.get(pinned.id);
        const live = candidate && candidate.id === pinned.id ? candidate : null;
        if (!live) {
          missing.push(pinned.id);
          continue;
        }
        if (live.opted_out) {
          throw new ApiError(`Cannot update lockfile: server "${pinned.id}" opted out of monitoring.`);
        }
        const endpoint = selectLiveEndpoint(live, pinned.remote_url);
        if (!pinned.remote_url || !endpoint.remote_url) {
          throw new ApiError(`Cannot update lockfile: server "${pinned.id}" has no current remote endpoint to verify.`);
        }
        if (pinned.remote_url && !endpoint.matched) {
          throw new ApiError(
            `Cannot update lockfile: pinned endpoint "${redactUrl(pinned.remote_url)}" for server "${pinned.id}" was not found in live provenance.`,
          );
        }
        updatedRecords.push({
          ...live,
          remote_url: endpoint.remote_url,
          auth_mode: endpoint.auth_mode,
          tool_count: endpoint.tool_count,
          schema_hash: endpoint.schema_hash,
          spec_version: endpoint.spec_version,
          observed_at: endpoint.observed_at,
        });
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
