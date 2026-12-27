// Compare pinned mcp-lock.json entries against live provenance records.

import { normalizeUrl, redactUrl, validatePublicRemoteUrl } from "./discover.mjs";

// Endpoint URLs that come from the API are untrusted. Unsafe ones (credentials,
// query tokens, sensitive path segments) are redacted before they reach CI logs.
function safeDisplayUrl(v) {
  if (typeof v !== "string" || !v) return v ?? null;
  return validatePublicRemoteUrl(v).ok ? v : redactUrl(v);
}

function normUrl(v) {
  // When normalizeUrl rejects a URL (for example one with a query string), keep
  // the original case so case-only path or query changes are not masked.
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  try {
    const parsed = new URL(trimmed);
    // Host is case-insensitive; path, query, and trailing slash are kept exactly
    // so a replacement such as /mcp -> /mcp/ is reported as endpoint drift.
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

export function selectLiveEndpoint(live, pinnedRemoteUrl) {
  const listed = Array.isArray(live?.remotes) ? live.remotes : [];
  // active: false marks a remote the publisher has replaced. It is never live.
  const remotes = listed.filter((r) => r?.active !== false && r?.retired !== true);
  if (listed.length > 0 && remotes.length === 0) {
    return {
      matched: false,
      remote_url: null,
      auth_mode: null,
      tool_count: null,
      schema_hash: null,
      spec_version: null,
      observed_at: null,
    };
  }
  const pinnedNorm = normUrl(pinnedRemoteUrl);
  if (pinnedNorm && remotes.length > 0) {
    const exact = remotes.find((r) => normUrl(r?.url) === pinnedNorm);
    if (exact) {
      return {
        matched: true,
        remote_url: exact.url,
        auth_mode: exact.auth_mode ?? null,
        tool_count: typeof exact.tool_count === "number" ? exact.tool_count : null,
        schema_hash: exact.schema_hash ?? null,
        spec_version: exact.spec_version ?? null,
        observed_at: exact.tools_checked_at ?? exact.last_checked_at ?? live.observed_at ?? null,
      };
    }
    return {
      matched: false,
      remote_url: live.remote_url ?? remotes[0]?.url ?? null,
      auth_mode: live.auth_mode ?? null,
      tool_count: typeof live.tool_count === "number" ? live.tool_count : null,
      schema_hash: live.schema_hash ?? null,
      spec_version: live.spec_version ?? null,
      observed_at: live.observed_at ?? null,
    };
  }
  const liveNorm = normUrl(live?.remote_url);
  return {
    // Two missing endpoints are not a verifiable match.
    matched: Boolean(pinnedNorm) && Boolean(liveNorm) && pinnedNorm === liveNorm,
    remote_url: live?.remote_url ?? null,
    auth_mode: live?.auth_mode ?? null,
    tool_count: typeof live?.tool_count === "number" ? live.tool_count : null,
    schema_hash: live?.schema_hash ?? null,
    spec_version: live?.spec_version ?? null,
    observed_at: live?.observed_at ?? null,
  };
}

export function compareServer(pinned, live) {
  const drifts = [];

  if (!live) {
    drifts.push({
      field: "server",
      code: "server_not_found",
      severity: "high",
      pinned: pinned.id,
      live: null,
      message: `Server "${pinned.id}" was not found in the provenance API.`,
    });
    return { id: pinned.id, remote_url: pinned.remote_url ?? null, ok: false, drifts };
  }

  if (live.opted_out) {
    drifts.push({
      field: "opted_out",
      code: "opted_out",
      severity: "high",
      pinned: false,
      live: true,
      message: `Server "${pinned.id}" opted out of monitoring and cannot be verified.`,
    });
    return { id: pinned.id, remote_url: pinned.remote_url ?? null, ok: false, drifts };
  }

  const endpoint = selectLiveEndpoint(live, pinned.remote_url);

  if (live.repo_owner_mismatch) {
    drifts.push({
      field: "repo_owner_mismatch",
      code: "repo_owner_mismatch",
      severity: "critical",
      pinned: Boolean(pinned.repo_owner_mismatch),
      live: true,
      message: `Repository owner does not match the io.github namespace owner (repo: ${live.repo_url ?? "none"}).`,
    });
  }

  if (Boolean(pinned.official) !== Boolean(live.official)) {
    drifts.push({
      field: "official",
      code: pinned.official && !live.official ? "official_downgraded" : "official_changed",
      severity: "high",
      pinned: Boolean(pinned.official),
      live: Boolean(live.official),
      message: `Official status changed from ${Boolean(pinned.official)} to ${Boolean(live.official)}.`,
    });
  }

  if ((pinned.repo_url ?? null) !== (live.repo_url ?? null)) {
    drifts.push({
      field: "repo_url",
      code: "repo_url_changed",
      severity: "high",
      pinned: pinned.repo_url ?? null,
      live: live.repo_url ?? null,
      message: `Repository URL changed from ${pinned.repo_url ?? "none"} to ${live.repo_url ?? "none"}.`,
    });
  }

  if (!endpoint.matched) {
    drifts.push({
      field: "remote_url",
      code: "remote_url_changed",
      severity: "high",
      pinned: safeDisplayUrl(pinned.remote_url),
      live: safeDisplayUrl(endpoint.remote_url),
      message: `Remote URL changed from ${safeDisplayUrl(pinned.remote_url) ?? "none"} to ${safeDisplayUrl(endpoint.remote_url) ?? "none"}.`,
    });
  }

  if ((pinned.schema_hash ?? null) !== (endpoint.schema_hash ?? null)) {
    drifts.push({
      field: "schema_hash",
      code: "schema_hash_changed",
      severity: "high",
      pinned: pinned.schema_hash ?? null,
      live: endpoint.schema_hash ?? null,
      message: `Tool schema hash changed from ${pinned.schema_hash ?? "none"} to ${endpoint.schema_hash ?? "none"}.`,
    });
  }

  if ((pinned.tool_count ?? null) !== (endpoint.tool_count ?? null)) {
    drifts.push({
      field: "tool_count",
      code: "tool_count_changed",
      severity: "medium",
      pinned: pinned.tool_count ?? null,
      live: endpoint.tool_count ?? null,
      message: `Tool count changed from ${pinned.tool_count ?? "unknown"} to ${endpoint.tool_count ?? "unknown"}.`,
    });
  }

  if ((pinned.auth_mode ?? null) !== (endpoint.auth_mode ?? null)) {
    drifts.push({
      field: "auth_mode",
      code: "auth_mode_changed",
      severity: "high",
      pinned: pinned.auth_mode ?? null,
      live: endpoint.auth_mode ?? null,
      message: `Auth mode changed from ${pinned.auth_mode ?? "none"} to ${endpoint.auth_mode ?? "none"}.`,
    });
  }

  return {
    id: pinned.id,
    slug: pinned.slug,
    remote_url: pinned.remote_url ?? null,
    ok: drifts.length === 0,
    drifts,
    recent_changes: Array.isArray(live.recent_changes) ? live.recent_changes.slice(0, 5) : [],
  };
}

export function compareLockfile(lockfile, liveByKey) {
  const keys = Object.keys(lockfile.servers).sort();
  const results = [];
  let passed = 0;
  let drifted = 0;

  for (const key of keys) {
    const pinned = lockfile.servers[key];
    const live =
      // Existing pins are verified against the exact registry identity only.
      // Lowercase aliases in the response map are for discovery, never verification.
      liveByKey.get(pinned.id) ??
      null;
    const exactLive = live && live.id === pinned.id ? live : null;
    const res = compareServer(pinned, exactLive);
    if (res.ok) passed++;
    else drifted++;
    results.push(res);
  }

  return {
    ok: drifted === 0,
    checked: results.length,
    passed,
    drifted,
    results,
  };
}

export function formatCheckReport(report) {
  const lines = [];
  for (const item of report.results) {
    const label = item.remote_url ? `${item.id} (${item.remote_url})` : item.id;
    if (item.ok) {
      lines.push(`OK    ${label}`);
    } else {
      lines.push(`DRIFT ${label}`);
      for (const d of item.drifts) {
        lines.push(`  [${d.severity.toUpperCase()}] ${d.message}`);
      }
    }
  }
  lines.push("");
  if (report.ok) {
    lines.push(`mcp-lock check passed: ${report.passed}/${report.checked} remote MCP server(s) match the lockfile.`);
  } else {
    lines.push(
      `mcp-lock check failed: ${report.drifted} of ${report.checked} remote MCP server(s) drifted or failed verification. Run "mcp-lock update" after reviewing the changes.`,
    );
  }
  return lines.join("\n");
}
