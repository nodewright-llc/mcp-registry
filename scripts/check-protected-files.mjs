#!/usr/bin/env node
// Protected-files guard. Fails a pull request that changes a protected path
// unless the PR body contains this line for the current head SHA:
//   Protected files OK'd by Ryan on <full head sha>: <file>, <file>
// Protected paths are listed in scripts/protected-files.txt.
// In CI, the base branch's copy of this script and list is used.
// Locally: node scripts/check-protected-files.mjs --base <sha> [--body-file <file>]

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

export function decide(changed, body, head, patterns) {
  const hits = protectedHits(changed, patterns);
  const covered = new Set();
  if (typeof head === "string" && /^[0-9a-f]{40}$/.test(head)) {
    const prefix = "Protected files OK'd by Ryan on " + head + ": ";
    for (const line of String(body ?? "").split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      for (const file of line.slice(prefix.length).split(",")) {
        if (file.trim()) covered.add(file.trim());
      }
    }
  }
  const approved = hits.length > 0 && hits.every((file) => covered.has(file));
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
  let body;
  if (process.env.GITHUB_EVENT_PATH && !arg("--base")) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (!event.pull_request) {
      console.log("Protected-files guard: not a pull request event, nothing to check.");
      process.exit(0);
    }
    base = event.pull_request.base.sha;
    head = event.pull_request.head.sha;
    body = event.pull_request.body ?? "";
  } else {
    base = arg("--base") ?? "origin/main";
    head = git(root, ["rev-parse", "HEAD"]).trim();
    body = arg("--body-file") ? readFileSync(arg("--body-file"), "utf8") : "";
  }
  // --no-renames lists both the old and new name of a renamed file.
  // -z keeps non-ASCII and unusual names unquoted.
  const changed = git(root, ["diff", "--name-only", "--no-renames", "-z", base + "..." + head, "--"])
    .split("\0")
    .filter(Boolean);
  const result = decide(changed, body, head, readProtected(root, arg("--list")));
  if (result.ok) {
    if (result.hits.length) {
      console.log("Protected-files guard passed: the PR body records Ryan's approval for head " + head + ".");
      for (const h of result.hits) console.log("  " + h);
    } else {
      console.log("Protected-files guard passed: no protected paths changed.");
    }
  } else {
    console.error("Protected-files guard failed: these protected paths changed without Ryan's approval for the current head SHA:");
    for (const h of result.hits) console.error("  " + h);
    console.error("After Ryan approves, add this line to the PR body:");
    console.error("Protected files OK'd by Ryan on " + head + ": " + result.hits.join(", "));
    process.exit(1);
  }
}
