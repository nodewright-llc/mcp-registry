import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const run = spawnSync("npm", ["test"], {
  cwd,
  env,
  encoding: "utf8",
  maxBuffer: 20 * 1024 * 1024,
});

if (run.status !== 0) {
  const output = ((run.stdout ?? "") + (run.stderr ?? "")).trim();
  console.error("Tests failed. Fix them before finishing.");
  console.error(output.split("\n").slice(-60).join("\n") || run.error?.message || "npm test did not complete.");
  process.exit(2);
}
