#!/usr/bin/env node
// Claude Code Stop hook. Runs the repo tests and blocks the agent from
// finishing while they fail. Exit code 2 tells Claude Code to keep going
// and shows it the test output.
// Loop guard: Claude Code sets stop_hook_active to true when it is already
// continuing because of this hook. In that case exit 0 so it cannot loop.
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: runs the repo's own npm test

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

let input = {};
try {
  input = JSON.parse((await readStdin()) || "{}");
} catch {
  input = {};
}
if (input && input.stop_hook_active === true) process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const run = spawnSync("npm", ["test"], { // tracelamp:ignore tracelamp/shell-execution reason: fixed command "npm test", no user input
  cwd: root,
  encoding: "utf8",
  // Shorter than the 300 second hook timeout in .claude/settings.json.
  timeout: 270_000,
  shell: process.platform === "win32",
});
if (run.status === 0) process.exit(0);
const problem = run.error ? "Could not finish npm test: " + run.error.message + "\n" : "";
const out = (problem + (run.stdout || "") + (run.stderr || "")).split("\n");
const start = out.findIndex((l) => /^✖ failing tests/.test(l));
const tail = (start >= 0 ? out.slice(start) : out.slice(-40)).slice(0, 40).join("\n");
process.stderr.write("npm test failed. Fix the failing tests before finishing.\n" + (start >= 0 ? problem : "") + tail + "\n");
process.exit(2);
