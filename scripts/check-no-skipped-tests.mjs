#!/usr/bin/env node
// Fails CI when a Node test runner TAP report shows any skipped tests or
// suites, or when the TAP summary is missing or ran zero tests.
// Run: node scripts/check-no-skipped-tests.mjs <path-to-tap-file>

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function checkTapNoSkips(tapText) {
  const lines = String(tapText ?? "").replace(/\r\n/g, "\n").split("\n");

  let testsCount = null;
  let skippedCount = null;
  const skippedLines = [];

  let inYamlBlock = false;
  let yamlIndent = 0;

  for (const line of lines) {
    if (inYamlBlock) {
      const endMatch = line.match(/^(\s*)\.\.\.\s*$/);
      if (endMatch && endMatch[1].length <= yamlIndent) {
        inYamlBlock = false;
      }
      continue;
    }

    const startMatch = line.match(/^(\s*)---\s*$/);
    if (startMatch) {
      inYamlBlock = true;
      yamlIndent = startMatch[1].length;
      continue;
    }

    const testsMatch = line.match(/^# tests (\d+)$/);
    if (testsMatch) {
      testsCount = Number(testsMatch[1]);
      continue;
    }

    const skippedMatch = line.match(/^# skipped (\d+)$/);
    if (skippedMatch) {
      skippedCount = Number(skippedMatch[1]);
      continue;
    }

    if (/^\s*(?:not )?ok \d+/.test(line) && /(?<!\\)# SKIP(?:\s|$)/i.test(line)) {
      skippedLines.push(line.trim());
    }
  }

  const errors = [];
  if (testsCount === null) {
    errors.push("TAP report is missing the '# tests <count>' summary line.");
  } else if (testsCount <= 0) {
    errors.push("TAP report ran 0 tests.");
  }
  if (skippedCount === null) {
    errors.push("TAP report is missing the '# skipped <count>' summary line.");
  } else if (skippedCount > 0) {
    errors.push(`TAP report recorded ${skippedCount} skipped test(s).`);
  }
  if (skippedLines.length > 0 && skippedCount === 0) {
    errors.push(`TAP report recorded ${skippedLines.length} skipped test or suite line(s).`);
  }

  return {
    ok: errors.length === 0,
    testsCount,
    skippedCount,
    skippedLines,
    errors,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const tapPath = process.argv[2];
  if (!tapPath) {
    console.error("Usage: node scripts/check-no-skipped-tests.mjs <path-to-tap-file>");
    process.exit(1);
  }
  const tapText = readFileSync(resolve(tapPath), "utf8");
  const result = checkTapNoSkips(tapText);
  if (!result.ok) {
    console.error("No-skips check failed:");
    for (const err of result.errors) console.error("  " + err);
    for (const line of result.skippedLines.slice(0, 20)) console.error("  skipped: " + line);
    if (result.skippedLines.length > 20) {
      console.error(`  ... and ${result.skippedLines.length - 20} more skipped line(s).`);
    }
    process.exit(1);
  }
  console.log(`No-skips check passed: ${result.testsCount} tests ran, 0 skipped.`);
}
