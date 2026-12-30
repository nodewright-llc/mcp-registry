import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { buildReport, loadKnownIssuesFromD1, loadSeed, privateFilePath } from "../trial/known-issues/known-issues.mjs";

export async function runTrial(args = [], { seedFile = process.env.KNOWN_ISSUES_SEED_FILE } = {}) {
  try {
    let sqliteFile;
    if (args[0] === "--sqlite") {
      if (seedFile) throw new Error("Choose either a private seed or SQLite");
      sqliteFile = args[1];
      if (!sqliteFile || sqliteFile.startsWith("--")) throw new Error("A SQLite path is required");
      args = args.slice(2);
    } else if (args[0] === "--seed") {
      seedFile = args[1];
      args = args.slice(2);
    }
    const [file] = args;
    if (args.length > 1 || file?.startsWith("--")) {
      throw new Error("Usage: node scripts/known-issues-trial.mjs (--seed <path> | --sqlite <path>) [registry.json]");
    }
    let entries;
    if (sqliteFile) {
      const path = privateFilePath(sqliteFile);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const result = await loadKnownIssuesFromD1(db);
        if (result.available && result.entries.length === 0 && file) {
          return { code: 0, stdout: JSON.stringify({ matches: [], leads: [] }) + "\n", stderr: "" };
        }
        if (!result.available) {
          return { code: 0, stdout: JSON.stringify(result) + "\n", stderr: "" };
        }
        entries = result.entries;
      } finally {
        db.close();
      }
    } else {
      entries = loadSeed(seedFile);
    }
    const report = file ? buildReport(entries, JSON.parse(readFileSync(file, "utf8"))) : entries;
    return { code: 0, stdout: JSON.stringify(report, null, 2) + "\n", stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: "Trial failed: " + error.message + "\n" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, stdout, stderr } = await runTrial(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
