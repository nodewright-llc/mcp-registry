import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { buildReport, loadSeed } from "../trial/known-issues/known-issues.mjs";

export function runTrial(args = [], { seedFile = process.env.KNOWN_ISSUES_SEED_FILE } = {}) {
  try {
    if (args[0] === "--seed") {
      seedFile = args[1];
      args = args.slice(2);
    }
    const [file] = args;
    if (args.length > 1 || file?.startsWith("--")) {
      throw new Error("Usage: node scripts/known-issues-trial.mjs --seed <private seed path> [registry.json]");
    }
    const entries = loadSeed(seedFile);
    const report = file ? buildReport(entries, JSON.parse(readFileSync(file, "utf8"))) : entries;
    return { code: 0, stdout: JSON.stringify(report, null, 2) + "\n", stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: "Trial failed: " + error.message + "\n" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, stdout, stderr } = runTrial(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
