#!/usr/bin/env node
// Protected-files guard. Fails a pull request that changes a protected path
// unless the Notion Approvals data source has Ryan's approval for this exact
// repository, PR number and full head SHA. The PR body is never read.
// Protected paths are listed in scripts/protected-files.txt.
// In CI, the base branch's copy of this script and list is used.
// Locally: node scripts/check-protected-files.mjs --base <sha>
// (lists protected changes; a local run has no PR, so it cannot approve them)
//
// An approval is a row with these columns, last edited by Ryan's own Notion user:
//   Repository (text)  owner/name
//   PR (number)        pull request number
//   Head SHA (text)    full 40-character head SHA
//   Status (select or status)  Approved
// Settings, all required (if any is missing, protected changes stay blocked):
//   NOTION_APPROVALS_TOKEN           read-only Notion connection token
//   NOTION_APPROVALS_DATA_SOURCE_ID  the Approvals data source
//   NOTION_APPROVER_USER_ID          Ryan's Notion user id

import { execFileSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: lists changed files with git
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function readProtected(root, list = join(root, "scripts", "protected-files.txt")) {
  return readFileSync(list, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

export function protectedHits(changed, patterns) {
  const res = patterns.map(globToRegExp);
  return changed.filter((f) => res.some((r) => r.test(f)));
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const refuse = (reason) => ({ approved: false, reason });

// Notion ids are the same with or without dashes. Returns "" if not an id.
function notionId(value) {
  const id = typeof value === "string" ? value.replaceAll("-", "").toLowerCase() : "";
  return /^[0-9a-f]{32}$/.test(id) ? id : "";
}

function plainText(property) {
  const parts = property?.rich_text ?? property?.title;
  return Array.isArray(parts) ? parts.map((t) => t?.plain_text ?? "").join("").trim() : undefined;
}

// Decides from one Notion query response. Checks every field again instead of
// trusting the query filter. Anything incomplete or contradictory is refused.
export function approvalFromResponse(data, { repo, pr, head, approver }) {
  const approverId = notionId(approver);
  if (!repo || !Number.isInteger(pr) || !FULL_SHA.test(head ?? "") || !approverId) {
    return refuse("the repository, PR number, head SHA or approver is missing");
  }
  if (!Array.isArray(data?.results) || data.has_more !== false || data.request_status?.type === "incomplete") {
    return refuse("Notion returned an incomplete or unexpected answer");
  }
  const rows = data.results.filter((row) =>
    plainText(row?.properties?.Repository) === repo &&
    row.properties.PR?.number === pr &&
    plainText(row.properties["Head SHA"]) === head);
  if (rows.length === 0) return refuse("no approval record matches this repository, PR and head SHA");
  for (const row of rows) {
    if (row.in_trash !== false) return refuse("a matching record is in the trash or its state is unknown");
    const status = row.properties.Status;
    if ((status?.select ?? status?.status)?.name !== "Approved") return refuse("a matching record is not marked Approved");
    if (notionId(row.last_edited_by?.id) !== approverId) return refuse("a matching record was last edited by someone other than Ryan");
  }
  return { approved: true, reason: "Ryan's approval record matches this repository, PR and head SHA" };
}

// Never throws. Any missing setting, API error or timeout is a refusal.
export async function lookupApproval({ repo, pr, head, token, dataSourceId, approver, fetchImpl = fetch, timeoutMs = 15_000 }) {
  const source = notionId(dataSourceId);
  if (!token || !source || !notionId(approver)) {
    return refuse("the Notion approval lookup is not set up for this run (NOTION_APPROVALS_TOKEN, NOTION_APPROVALS_DATA_SOURCE_ID, NOTION_APPROVER_USER_ID)");
  }
  if (!repo || !Number.isInteger(pr) || !FULL_SHA.test(head ?? "")) {
    return refuse("the repository, PR number or head SHA is missing");
  }
  try {
    const res = await fetchImpl("https://api.notion.com/v1/data_sources/" + source + "/query", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: "Bearer " + token, "notion-version": "2026-03-11", "content-type": "application/json" },
      body: JSON.stringify({ filter: { property: "Head SHA", rich_text: { equals: head } }, page_size: 100 }),
    });
    if (res.status !== 200) return refuse("Notion answered HTTP " + res.status);
    return approvalFromResponse(await res.json(), { repo, pr, head, approver });
  } catch (err) {
    // Only the error name: a message could repeat request details.
    return refuse("the Notion lookup failed (" + (err?.name ?? "error") + ")");
  }
}

export function decide(changed, approval, patterns) {
  const hits = protectedHits(changed, patterns);
  const approved = hits.length > 0 && approval?.approved === true;
  return { hits, approved, ok: hits.length === 0 || approved };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // tracelamp:ignore tracelamp/shell-execution reason: read-only git commands with argument arrays, no shell
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(arg("--root") ?? ".");
  let base;
  let head;
  let repo;
  let pr;
  if (process.env.GITHUB_EVENT_PATH && !arg("--base")) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (!event.pull_request) {
      console.log("Protected-files guard: not a pull request event, nothing to check.");
      process.exit(0);
    }
    base = event.pull_request.base.sha;
    head = event.pull_request.head.sha;
    repo = event.repository?.full_name;
    pr = event.pull_request.number;
  } else {
    base = arg("--base") ?? "origin/main";
    head = git(root, ["rev-parse", "HEAD"]).trim();
  }
  // --no-renames lists both the old and new name of a renamed file.
  // -z keeps non-ASCII and unusual names unquoted.
  const changed = git(root, ["diff", "--name-only", "--no-renames", "-z", base + "..." + head, "--"])
    .split("\0")
    .filter(Boolean);
  const patterns = readProtected(root, arg("--list"));
  // Ask Notion only when a protected path changed.
  const approval = protectedHits(changed, patterns).length === 0 ? null : await lookupApproval({
    repo, pr, head,
    token: process.env.NOTION_APPROVALS_TOKEN,
    dataSourceId: process.env.NOTION_APPROVALS_DATA_SOURCE_ID,
    approver: process.env.NOTION_APPROVER_USER_ID,
  });
  const result = decide(changed, approval, patterns);
  if (result.ok) {
    if (result.hits.length) {
      console.log("Protected-files guard passed for head " + head + ": " + approval.reason + ".");
      for (const h of result.hits) console.log("  " + h);
    } else {
      console.log("Protected-files guard passed: no protected paths changed.");
    }
  } else {
    console.error("Protected-files guard failed: these protected paths changed without Ryan's approval for the current head SHA:");
    for (const h of result.hits) console.error("  " + h);
    console.error("Reason: " + approval.reason + ".");
    console.error("Ryan approves by setting Status to Approved on a row in the Notion Approvals database for " + (repo ?? "this repository") + ", PR " + (pr ?? "(none, local run)") + ", head " + head + ". Then re-run this job.");
    console.error("Text in the PR body does not count as approval.");
    process.exit(1);
  }
}
