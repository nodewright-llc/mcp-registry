#!/usr/bin/env node
// Protected-files guard. Fails a pull request that changes a protected path
// unless the PR carries the "ryan-approved" label.
// Protected paths are listed in scripts/protected-files.txt.
// In CI the changed files and labels come from the pull_request event.
// Locally: node scripts/check-protected-files.mjs --base <sha> [--labels a,b]
// Exit 0 when nothing protected changed or the label is present, else 1.

import { execFileSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: lists changed files with git
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APPROVAL_LABEL = "ryan-approved";

export function readProtected(root) {
  return readFileSync(join(root, "scripts", "protected-files.txt"), "utf8")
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

export function decide(changed, labels, patterns) {
  const hits = protectedHits(changed, patterns);
  const approved = labels.includes(APPROVAL_LABEL);
  return { hits, approved, ok: hits.length === 0 || approved };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(arg("--root") ?? ".");
  let changed;
  let labels;
  if (process.env.GITHUB_EVENT_PATH && !arg("--base")) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (!event.pull_request) {
      console.log("Protected-files guard: not a pull request event, nothing to check.");
      process.exit(0);
    }
    const base = event.pull_request.base.sha;
    const head = event.pull_request.head.sha;
    changed = execFileSync("git", ["-C", root, "diff", "--name-only", `${base}...${head}`], { encoding: "utf8" }) // tracelamp:ignore tracelamp/shell-execution reason: fixed command: git diff --name-only between PR base and head
      .split("\n")
      .filter(Boolean);
    labels = (event.pull_request.labels ?? []).map((l) => l.name);
  } else {
    const base = arg("--base") ?? "origin/main";
    changed = execFileSync("git", ["-C", root, "diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" }) // tracelamp:ignore tracelamp/shell-execution reason: fixed command: git diff --name-only against a base ref
      .split("\n")
      .filter(Boolean);
    labels = (arg("--labels") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  const result = decide(changed, labels, readProtected(root));
  if (result.ok) {
    if (result.hits.length) {
      console.log(`Protected-files guard passed: protected paths changed, and the "${APPROVAL_LABEL}" label is present.`);
      for (const h of result.hits) console.log("  " + h);
    } else {
      console.log("Protected-files guard passed: no protected paths changed.");
    }
  } else {
    console.error(`Protected-files guard failed: these protected paths changed without the "${APPROVAL_LABEL}" label:`);
    for (const h of result.hits) console.error("  " + h);
    console.error("Ryan's own OK is needed for these files. After he approves, add the label and rerun.");
    process.exit(1);
  }
}
