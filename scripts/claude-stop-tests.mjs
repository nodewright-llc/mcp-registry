#!/usr/bin/env node
// Claude Code Stop hook. Runs the repo tests and blocks the agent from
// finishing while they fail. Exit code 2 tells Claude Code to keep going
// and shows it the test output.
import { spawnSync } from "node:child_process";

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const run = spawnSync("npm", ["test"], { cwd: root, encoding: "utf8", timeout: 300_000 });
if (run.status === 0) process.exit(0);
const out = ((run.stdout || "") + (run.stderr || "")).split("\n");
const start = out.findIndex((l) => /^✖ failing tests/.test(l));
const tail = (start >= 0 ? out.slice(start) : out.slice(-40)).slice(0, 40).join("\n");
process.stderr.write("npm test failed. Fix the failing tests before finishing.\n" + (tail || out.slice(-40).join("\n")) + "\n");
process.exit(2);
