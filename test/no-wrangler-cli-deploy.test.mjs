// Guard: no file in the repo may tell anyone (people or agents) to deploy,
// roll back or delete with the Wrangler CLI. Deploys go only through the
// Cloudflare API; see AGENTS.md. The pattern is built from parts so this file
// does not match itself.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([".git", "node_modules", ".wrangler"]);
const MAX_BYTES = 2 * 1024 * 1024;

const TOOL = ["wran", "gler"].join("");
const COMMANDS = ["deploy", "rollback", "(?:d1\\s+)?delete", "versions\\s+deploy"].join("|");
const FORBIDDEN = new RegExp(`\\b${TOOL}\\s+(?:${COMMANDS})\\b`, "i");

// Walk by hand: fs.readdirSync's recursive option needs Node 20.
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

function readText(path) {
  if (statSync(path).size > MAX_BYTES) return null;
  const buf = readFileSync(path);
  if (buf.includes(0)) return null; // binary
  return buf.toString("utf8");
}

export function findWranglerCliDeploys(root = ROOT) {
  const hits = [];
  for (const path of walk(root)) {
    const text = readText(path);
    if (text === null) continue;
    const rel = relative(root, path).split(sep).join("/");
    text.split(/\r?\n/).forEach((line, i) => {
      const match = line.match(FORBIDDEN);
      if (match) hits.push(`${rel}:${i + 1}: ${match[0]}`);
    });
  }
  return hits;
}

test("the pattern catches CLI deploy, rollback, delete and versions deploy", () => {
  for (const cmd of ["deploy", "rollback", "delete", "d1 delete my-db", "versions deploy", "VERSIONS  DEPLOY"]) {
    assert.ok(FORBIDDEN.test(`npx ${TOOL} ${cmd}`), cmd);
  }
  for (const ok of [`npx ${TOOL} dev`, `npx ${TOOL} tail`, `${TOOL}.toml`, "deploy through the Cloudflare API"]) {
    assert.ok(!FORBIDDEN.test(ok), ok);
  }
});

test("the walk scans this test file too (it is not skipped)", () => {
  const files = [...walk(ROOT)].map((p) => relative(ROOT, p).split(sep).join("/"));
  assert.ok(files.includes("test/no-wrangler-cli-deploy.test.mjs"));
});

test("no file tells anyone to deploy, roll back or delete with the Wrangler CLI", () => {
  const hits = findWranglerCliDeploys();
  assert.deepEqual(hits, [], `Wrangler CLI deploy/rollback/delete found (deploy only through the Cloudflare API, see AGENTS.md):\n${hits.join("\n")}`);
});
