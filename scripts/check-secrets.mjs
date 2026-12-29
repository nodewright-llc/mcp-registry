#!/usr/bin/env node
// Secrets scan over tracked files. Free, no dependencies, no network.
// Prints file, line and rule name only, never the matched text.
// Known fake test values can be allowed in scripts/secrets-allowlist.txt:
// one "<path>: <exact fake value>" entry per line.
// Run: node scripts/check-secrets.mjs [root]

import { execFileSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: lists tracked files with git
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RULES = [
  { name: "private key block", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g },
  { name: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { name: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "Stripe secret or restricted key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
];

function trackedFiles(root) {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // tracelamp:ignore tracelamp/shell-execution reason: fixed command: git ls-files, no user input
  return out.split("\0").filter(Boolean);
}

function readAllowlist(root) {
  const file = join(root, "scripts", "secrets-allowlist.txt");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const at = l.indexOf(": ");
      return at < 0 ? null : { path: l.slice(0, at), text: l.slice(at + 2) };
    })
    .filter(Boolean);
}

export function checkSecrets(root) {
  const allow = readAllowlist(root);
  const problems = [];
  for (const path of trackedFiles(root)) {
    const file = join(root, path);
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    const buf = readFileSync(file);
    if (buf.includes(0)) continue; // binary
    const lines = buf.toString("utf8").split("\n");
    lines.forEach((line, i) => {
      for (const rule of RULES) {
        for (const match of line.matchAll(rule.re)) {
          const allowed = allow.some((a) => a.path === path && a.text === match[0]);
          if (!allowed) {
            problems.push(path + ":" + (i + 1) + ": " + rule.name);
            break;
          }
        }
      }
    });
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(process.argv[2] ?? ".");
  const problems = checkSecrets(root);
  if (problems.length) {
    console.error("Secrets scan failed (matched text is not printed):");
    for (const p of problems) console.error("  " + p);
    process.exit(1);
  }
  console.log("Secrets scan passed: no secret-shaped strings in tracked files.");
}
