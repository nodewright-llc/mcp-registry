#!/usr/bin/env node
// Dash and banned-copy linter for user-facing copy.
// Fails when our own copy contains an em dash, an en dash, their HTML
// entities, or a banned hype phrase. Third-party text we show as-is (for
// example the Serverdex badge alt text) can be allowed line by line in
// scripts/copy-allowlist.txt: one "<path>: <exact text>" entry per line.
// Run: node scripts/check-copy.mjs [root]

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COPY_FILES = [
  "README.md",
  "llms-install.md",
  "mcp-lock/README.md",
  "status/README.md",
  "remote/landing.mjs",
  "remote/claude-start.mjs",
  "remote/site-pages.mjs",
  "remote/llms-txt.mjs",
  "status/src/html.mjs",
  "status/src/pages.mjs",
  "status/src/map-page.mjs",
  "status/src/install.mjs",
  "lib/core.mjs",
  "lib/skills.mjs",
];

export const RULES = [
  { name: "em dash", re: /\u2014/g },
  { name: "en dash", re: /\u2013/g },
  { name: "dash HTML entity", re: /&(?:mdash|ndash|#8212|#8211|#x2014|#x2013);/gi },
  { name: "banned phrase: AI-powered", re: /AI-powered/gi },
];

export function readAllowlist(root) {
  const file = join(root, "scripts", "copy-allowlist.txt");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const at = line.indexOf(": ");
      return at < 0 ? null : { path: line.slice(0, at), text: line.slice(at + 2) };
    })
    .filter(Boolean);
}

export function checkCopy(root) {
  const allow = readAllowlist(root);
  const problems = [];
  for (const path of COPY_FILES) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((raw, i) => {
      let line = raw;
      for (const a of allow) {
        if (a.path === path) line = line.split(a.text).join("");
      }
      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        if (rule.re.test(line)) problems.push(`${path}:${i + 1}: ${rule.name}`);
      }
    });
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(process.argv[2] ?? ".");
  const problems = checkCopy(root);
  if (problems.length) {
    console.error("Copy check failed:");
    for (const p of problems) console.error("  " + p);
    console.error("Use a comma, colon or period instead of a dash. Allow third-party text in scripts/copy-allowlist.txt.");
    process.exit(1);
  }
  console.log(`Copy check passed: ${COPY_FILES.length} user-facing files, no dashes or banned phrases.`);
}
