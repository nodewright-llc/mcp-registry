import { readFileSync } from "node:fs";
import { buildReport, loadSeed } from "../trial/known-issues/known-issues.mjs";

try {
  const entries = loadSeed();
  const file = process.argv[2];
  const report = file ? buildReport(entries, JSON.parse(readFileSync(file, "utf8"))) : entries;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error("Trial failed:", error.message);
  process.exitCode = 1;
}
