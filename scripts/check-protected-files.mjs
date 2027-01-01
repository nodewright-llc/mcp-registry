#!/usr/bin/env node
// Protected-files guard. Fails a pull request that changes a protected path
// unless the Notion Approvals database has Ryan's approval for the full head
// SHA. The PR body is never read.
// Protected paths are listed in scripts/protected-files.txt.
// In CI, main's copy of this script and list is used, never the PR's.
// Locally: node scripts/check-protected-files.mjs --base <sha>
// (lists protected changes; a local run has no PR, so it cannot approve them)
//
// An approval is a row with:
//   Type           Merge
//   Status         Approved
//   Exact item ID  the full 40-character head SHA, alone or inside a sentence
//   Item           what is approved
// Item or Exact item ID must name this repository and PR together, for example
// "owner/name #12". Neither may name another PR or repository. "Fix #34",
// "Closes #34" and "issue #34" are read as issues, not as another PR.
//
// Limit: bots write these rows through a Notion connection, so this cannot
// check who created a row or prove that Ryan typed the approval. It trusts bots
// to record only his words.
//
// One setting, NOTION_APPROVALS_TOKEN. It must be a read-only Notion connection
// token limited to the Approvals database: a token that can write rows could
// approve its own changes. Without it, protected changes stay blocked.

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

// The Approvals data source. An id, not a secret: reading it needs the token.
export const APPROVALS_DATA_SOURCE = "43703682-7476-8140-b64a-000ba0b21751";

const FULL_SHA = /^[0-9a-f]{40}$/;
const refuse = (reason) => ({ approved: false, reason });

function plainText(property) {
  const parts = property?.rich_text ?? property?.title;
  return Array.isArray(parts) ? parts.map((t) => t?.plain_text ?? "").join("").trim() : undefined;
}

// Whole 40-character SHAs only, never part of a longer word or hex string.
function fullShas(text) {
  return new Set((text.match(/(?<!\w)[0-9a-f]{40}(?!\w)/gi) ?? []).map((s) => s.toLowerCase()));
}

// A sentence can also mention older commits. If it labels a head ("head abc1234"),
// every label must be this SHA. Otherwise this must be the only full SHA.
function isForHead(text, head) {
  const labels = [...text.matchAll(/\bhead(?:\s+sha)?[\s:=]+([0-9a-f]{7,40})(?!\w)/gi)].map((m) => m[1].toLowerCase());
  return labels.length > 0 ? labels.every((l) => head.startsWith(l)) : fullShas(text).size === 1;
}

// Reads which repositories and PRs a text names.
//   named: it names this repository and PR together ("owner/name #12",
//          "owner/name PR 12" or ".../owner/name/pull/12")
//   other: it names any other PR or repository
// A "#34" right after fix, close, resolve or issue is an issue number. Any other
// number that is not this PR counts as another PR.
function readTarget(text, repo, pr) {
  const want = repo.toLowerCase();
  const [wantOwner, wantName] = want.split("/");
  const clean = (name) => name.toLowerCase().replace(/\.+$/, "");
  const github = /(?<![\w.-])(?:https?:\/\/)?(?:www\.)?github\.com\/(?=([\w.-]+\/[\w.-]+))/gi;
  let other = [...text.matchAll(github)].some((m) => clean(m[1]) !== want);
  const plain = text.replace(github, "");
  // Without a number, "and/or" or a file path looks like a repository. Only the
  // same owner or the same repository name is clearly another repository.
  for (const m of plain.matchAll(/(?<![\w./-])([\w.-]+)\/([\w.-]+)/g)) {
    const [owner, name] = clean(m[0]).split("/");
    if (owner + "/" + name !== want && (owner === wantOwner || name === wantName)) other = true;
  }
  let named = false;
  for (const m of plain.matchAll(/(?:\/pull\/|#|\b(?:PRs?|pull\s+requests?)[\s:#-]*)(\d+)(?!\w)/gi)) {
    const before = plain.slice(0, m.index);
    const owned = before.match(/(?<![\w./-])[\w.-]+\/[\w.-]+(?=\s*$)/)?.[0];
    if (!owned && m[0].startsWith("#") && /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|issue)[\s:]*$/i.test(before)) continue;
    if (m[1] !== String(pr) || (owned && clean(owned) !== want)) other = true;
    else if (owned) named = true;
  }
  return { named, other };
}

// Decides from one Notion query response. Checks every field again instead of
// trusting the query filter. Anything incomplete or contradictory is refused.
export function approvalFromResponse(data, { repo, pr, head }) {
  if (!repo || !Number.isInteger(pr) || !FULL_SHA.test(head ?? "")) {
    return refuse("the repository, PR number or head SHA is missing");
  }
  if (!Array.isArray(data?.results) || data.has_more !== false || data.request_status?.type === "incomplete") {
    return refuse("Notion returned an incomplete or unexpected answer");
  }
  let found = false;
  for (const row of data.results) {
    const id = plainText(row?.properties?.["Exact item ID"]);
    if (id === undefined) return refuse("Notion returned a row without a readable Exact item ID");
    if (!fullShas(id).has(head)) continue;
    const type = row.properties.Type?.select?.name;
    if (!type) return refuse("a record for this head SHA has no Type");
    if (type !== "Merge") continue; // for example a Deploy approval of the same commit
    // Every Merge record for this SHA must agree. One bad record blocks.
    if (row.in_trash !== false) return refuse("a Merge record for this head SHA is in the trash or its state is unknown");
    if (row.properties.Status?.select?.name !== "Approved") return refuse("a Merge record for this head SHA is not marked Approved");
    if (!isForHead(id, head)) return refuse("a Merge record mentions this SHA but does not clearly name it as the approved head");
    const item = plainText(row.properties.Item);
    if (item === undefined) return refuse("a Merge record for this head SHA has no readable Item");
    const targets = [item, id].map((t) => readTarget(t, repo, pr));
    if (targets.some((t) => t.other)) return refuse("a Merge record for this head SHA names a different repository or PR");
    if (!targets.some((t) => t.named)) return refuse("a Merge record for this head SHA does not name this repository and PR together");
    found = true;
  }
  if (!found) return refuse("no Merge approval record has this head SHA");
  return { approved: true, reason: "an approved Merge record matches this head SHA" };
}

// Never throws. A missing setting, API error or timeout is a refusal.
export async function lookupApproval({ repo, pr, head, token, fetchImpl = fetch, timeoutMs = 15_000 }) {
  if (!token) return refuse("the Notion approval lookup is not set up for this run (NOTION_APPROVALS_TOKEN)");
  if (!repo || !Number.isInteger(pr) || !FULL_SHA.test(head ?? "")) {
    return refuse("the repository, PR number or head SHA is missing");
  }
  try {
    const res = await fetchImpl("https://api.notion.com/v1/data_sources/" + APPROVALS_DATA_SOURCE + "/query", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: "Bearer " + token, "notion-version": "2026-03-11", "content-type": "application/json" },
      // Filter on the SHA only, so a Used or Revoked record is seen too.
      body: JSON.stringify({ filter: { property: "Exact item ID", rich_text: { contains: head } }, page_size: 100 }),
    });
    if (res.status !== 200) return refuse("Notion answered HTTP " + res.status);
    return approvalFromResponse(await res.json(), { repo, pr, head });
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
    console.error("Needed: a row in the Notion Approvals database with Type Merge, Status Approved and Exact item ID " + head + ", with " + (repo ?? "this repository") + " #" + (pr ?? "(none, local run)") + " in Item. Then re-run this job.");
    console.error("Text in the PR body does not count as approval.");
    process.exit(1);
  }
}
