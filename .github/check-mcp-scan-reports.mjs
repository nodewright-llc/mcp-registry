// Fail the local MCP scanner job unless each report reached the Worker.
// BASE-01 is the initialize fingerprint. A connect failure still writes
// BASE-01 with status "error", so presence alone is not enough.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkReport(report, name) {
  const target = String(report?.target || "");
  if (!target.includes("127.0.0.1") && !target.includes("localhost")) {
    throw new Error(`${name} report target is not local: ${target}`);
  }
  const findings = report?.findings || [];
  if (!findings.length) {
    throw new Error(`${name} scan ran 0 checks.`);
  }
  const base = findings.find((finding) => finding?.id === "BASE-01");
  if (!base) {
    throw new Error(`${name} scan never fingerprinted the Worker.`);
  }
  if (base.status !== "pass") {
    throw new Error(`${name} BASE-01 status is ${base.status}, not pass.`);
  }
  return findings;
}

export function checkReportFile(path, name) {
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(`${name} scan never wrote a report; the Worker was not reached.`);
    }
    throw error;
  }
  const findings = checkReport(report, name);
  console.log(`${name} summary:`, report.summary, "checks:", findings.length);
  for (const finding of findings) {
    if (finding.status === "fail" || finding.status === "error") {
      console.log(`  ${finding.id} ${finding.status} ${finding.severity} ${finding.title}`);
    }
  }
  return report;
}

export function checkReports(paths) {
  if (!paths.length) {
    throw new Error("no scanner reports given");
  }
  for (const path of paths) {
    const name = path.includes("active") ? "active" : path.includes("safe") ? "safe" : path;
    checkReportFile(path, name);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    const paths = process.argv.slice(2);
    checkReports(paths.length ? paths : ["mcp-scan-safe.json", "mcp-scan-active.json"]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
