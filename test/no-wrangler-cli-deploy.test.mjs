// Guard: no file in the repo may tell anyone (people or agents) to deploy,
// publish, roll back, delete or set secrets with the Wrangler CLI, except the
// GitHub Actions workflow that deploys and rolls back the two Workers on main.
// Agents still never run those commands themselves. See AGENTS.md.
//
// A second check: a CLI command that changes the live D1 database (a d1
// create, or any d1 command with --remote) must sit under the warning
// "Ryan-only, changes the live database" on the same line or within the
// FENCE_WINDOW (6) lines before it. Agents never run such commands.
//
// Lines ending in a backslash are joined with the next line before scanning,
// and a hit names the line the command starts on. The patterns are built from
// parts so this file does not match itself.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([".git", "node_modules", ".wrangler"]);
const MAX_BYTES = 2 * 1024 * 1024;
// The production deploy workflow is the only file allowed to run Wrangler
// deploy or rollback. Secret, delete, publish and d1 delete stay banned there.
export const WRANGLER_DEPLOY_WORKFLOW = ".github/workflows/deploy-workers.yml";

const TOOL = ["wran", "gler"].join("");
// Optional version pin, as in `npx <tool>@4 ...`.
const VER = "(?:@[\\w.^~-]+)?";
// One option token: -c, --env, --env=prod, --config x.toml, or a bare "--".
// A value never starts with "-". Regex backtracking lets a subcommand that
// was first read as an option value still match as the subcommand.
const OPT = "(?:\\s+-{1,2}[\\w-]*(?:=\\S*|\\s+(?!-)\\S+)?)";
const OPTS = `${OPT}*`;
// The subcommand word must end here: not `deployments`, `deploy-x` or `deploy.toml`.
const END = "(?![\\w-]|\\.\\w)";

const BANNED = [
  ["deploy"],
  ["publish"],
  ["rollback"],
  ["delete"],
  ["versions", "upload"],
  ["versions", "deploy"],
  ["versions", "secret", "(?:put|delete|bulk)"],
  ["triggers", "deploy"],
  ["secret", "(?:put|delete|bulk)"],
  ["d1", "delete"],
];
const WORKFLOW_BANNED = BANNED.filter((words) => words[0] !== "deploy" && words[0] !== "rollback");
const COMMANDS = BANNED.map((words) => words.join(`${OPTS}\\s+`)).join("|");
const WORKFLOW_COMMANDS = WORKFLOW_BANNED.map((words) => words.join(`${OPTS}\\s+`)).join("|");
export const FORBIDDEN = new RegExp(`\\b${TOOL}${VER}${OPTS}\\s+(?:${COMMANDS})${END}`, "i");
export const FORBIDDEN_IN_DEPLOY_WORKFLOW = new RegExp(`\\b${TOOL}${VER}${OPTS}\\s+(?:${WORKFLOW_COMMANDS})${END}`, "i");

export const FENCE = "Ryan-only, changes the live database";
export const FENCE_WINDOW = 6;
const TOOL_AT = new RegExp(`\\b${TOOL}\\b`, "gi");
const D1_AT = new RegExp(`^${TOOL}${VER}${OPTS}\\s+d1(?![\\w-])`, "i");
const D1_CREATE = new RegExp(`^${OPTS}\\s+create${END}`, "i");
const REMOTE = /(?:^|\s)--remote(?![\w-])/i;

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

// Joins backslash line continuations. start and end are 0-based physical line
// indexes of the first and last line in each logical line.
export function logicalLines(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let text = lines[i];
    while (/\\\s*$/.test(text) && i + 1 < lines.length) {
      text = text.replace(/\\\s*$/, " ") + lines[++i];
    }
    out.push({ start, end: i, text });
  }
  return out;
}

// Each d1 command on the line that creates a database or targets --remote.
function liveDbCommands(text) {
  const starts = [...text.matchAll(TOOL_AT)].map((m) => m.index);
  const found = [];
  starts.forEach((at, k) => {
    const cmd = text.slice(at, k + 1 < starts.length ? starts[k + 1] : text.length);
    const d1 = cmd.match(D1_AT);
    if (!d1) return;
    if (D1_CREATE.test(cmd.slice(d1[0].length)) || REMOTE.test(cmd)) found.push(cmd.trim());
  });
  return found;
}

// Scans one file's text. Line numbers in the result are 1-based.
export function scanText(text, { allowDeployRollback = false } = {}) {
  const lines = text.split(/\r?\n/);
  const deploys = [];
  const unfenced = [];
  const forbidden = allowDeployRollback ? FORBIDDEN_IN_DEPLOY_WORKFLOW : FORBIDDEN;
  for (const { start, end, text: line } of logicalLines(lines)) {
    const match = line.match(forbidden);
    if (match) deploys.push({ line: start + 1, match: match[0].replace(/\s+/g, " ") });
    const live = liveDbCommands(line);
    if (live.length === 0) continue;
    const window = lines.slice(Math.max(0, start - FENCE_WINDOW), end + 1).join("\n");
    if (!window.includes(FENCE)) {
      for (const cmd of live) unfenced.push({ line: start + 1, match: cmd.replace(/\s+/g, " ") });
    }
  }
  return { deploys, unfenced };
}

function scanRepo(root = ROOT) {
  const deploys = [];
  const unfenced = [];
  for (const path of walk(root)) {
    const text = readText(path);
    if (text === null) continue;
    const rel = relative(root, path).split(sep).join("/");
    const found = scanText(text, { allowDeployRollback: rel === WRANGLER_DEPLOY_WORKFLOW });
    for (const h of found.deploys) deploys.push(`${rel}:${h.line}: ${h.match}`);
    if (rel !== WRANGLER_DEPLOY_WORKFLOW && /wrangler-action/.test(text) && /command:\s*(deploy|rollback)\b/i.test(text)) {
      deploys.push(`${rel}: wrangler-action command deploy/rollback`);
    }
    for (const h of found.unfenced) unfenced.push(`${rel}:${h.line}: ${h.match}`);
  }
  return { deploys, unfenced };
}

const caught = (text) => scanText(text).deploys.length > 0;

test("the pattern catches every listed bypass", () => {
  const bypasses = [
    `npx ${TOOL} deploy`,
    `npx ${TOOL} --config ${TOOL}.toml deploy`,
    `${TOOL} -c x.toml --env prod deploy`,
    `${TOOL} --env=prod versions upload`,
    `npx ${TOOL}@4 --dry-run deploy`,
    `npm exec ${TOOL} -- deploy`,
    `npx ${TOOL} publish`,
    `npx ${TOOL} rollback`,
    `npx ${TOOL} delete`,
    `npx ${TOOL} d1 delete example-db`,
    `npx ${TOOL} versions upload`,
    `npx ${TOOL} versions deploy`,
    `npx ${TOOL} VERSIONS  DEPLOY`,
    `npx ${TOOL} versions secret put EXAMPLE_TOKEN`,
    `npx ${TOOL} secret put EXAMPLE_TOKEN`,
    `${TOOL} triggers deploy`,
    `${TOOL} secret bulk`,
    `${TOOL} secret delete EXAMPLE_TOKEN`,
    `${TOOL} --env prod secret --name x put EXAMPLE_TOKEN`,
    `npx ${TOOL} \\\n  deploy`,
    `npx ${TOOL} --config ${TOOL}.toml \\\n  --env prod \\\n  versions upload`,
  ];
  for (const sample of bypasses) {
    assert.ok(caught(sample), `not caught: ${JSON.stringify(sample)}`);
    console.log(`caught:  ${JSON.stringify(sample)}`);
  }
});

test("the pattern allows dev, tail, types and plain prose", () => {
  const allowed = [
    `npx ${TOOL} dev`,
    `npx ${TOOL} dev --test-scheduled`,
    `npx ${TOOL} tail`,
    `${TOOL} types`,
    `${TOOL}.toml`,
    `${TOOL} deployments list`,
    `${TOOL} -c deploy.toml dev`,
    `npx ${TOOL} d1 migrations apply example-db --local`,
    "deploy through the Cloudflare API",
    `Never deploy with the ${TOOL} CLI.`,
  ];
  for (const sample of allowed) {
    assert.ok(!caught(sample), `wrongly caught: ${JSON.stringify(sample)}`);
    console.log(`allowed: ${JSON.stringify(sample)}`);
  }
});

test("a line continuation hit names the line the command starts on", () => {
  const { deploys } = scanText(`first line\nnpx ${TOOL} \\\n  --env prod \\\n  deploy\nlast line`);
  assert.deepEqual(deploys.map((h) => h.line), [2]);
});

test("live database commands must sit under the warning", () => {
  const create = `npx ${TOOL} d1 create example-db`;
  const remote = `npx ${TOOL} d1 execute example-db --remote --file=seed.sql`;
  const pad = (n) => Array.from({ length: n }, (_, i) => `filler ${i}`).join("\n");
  const fenced = [
    `${FENCE}:\n${create}`,
    `${FENCE}:\n\`\`\`sh\n${remote}\n\`\`\``,
    `${FENCE}\n${pad(FENCE_WINDOW - 1)}\n${remote}`,
    `${remote}   # ${FENCE}`,
    `${FENCE}:\nnpx ${TOOL} d1 execute example-db --command \\\n  "SELECT 1" --remote`,
    `npx ${TOOL} d1 migrations apply example-db --local`,
    `npx ${TOOL} d1 execute example-db --local --file=seed.sql`,
  ];
  for (const sample of fenced) {
    assert.deepEqual(scanText(sample).unfenced, [], `wrongly flagged: ${JSON.stringify(sample)}`);
    console.log(`passes:  ${JSON.stringify(sample)}`);
  }
  const unfenced = [
    create,
    remote,
    `npx ${TOOL} --remote d1 migrations apply example-db`,
    `npx ${TOOL} d1 --env prod create example-db`,
    `${FENCE}\n${pad(FENCE_WINDOW)}\n${remote}`,
    `npx ${TOOL} d1 execute example-db --command \\\n  "SELECT 1" --remote`,
    `npx ${TOOL} d1 list && npx ${TOOL} d1 create example-db`,
    `Ryan-only:\n${create}`,
  ];
  for (const sample of unfenced) {
    assert.ok(scanText(sample).unfenced.length > 0, `not flagged: ${JSON.stringify(sample)}`);
    console.log(`flagged: ${JSON.stringify(sample)}`);
  }
});

test("the walk scans this test file too (it is not skipped)", () => {
  const files = [...walk(ROOT)].map((p) => relative(ROOT, p).split(sep).join("/"));
  assert.ok(files.includes("test/no-wrangler-cli-deploy.test.mjs"));
});

test("the deploy workflow may run the allowed Worker commands, and nothing else banned", () => {
  assert.equal(caught(`${TOOL} rollback --name example --yes`), true);
  assert.equal(scanText(`${TOOL} rollback --name example --yes`, { allowDeployRollback: true }).deploys.length, 0);
  assert.equal(scanText(`${TOOL} deploy`, { allowDeployRollback: true }).deploys.length, 0);
  assert.ok(scanText(`${TOOL} secret put EXAMPLE_TOKEN`, { allowDeployRollback: true }).deploys.length > 0);
  assert.ok(scanText(`${TOOL} delete`, { allowDeployRollback: true }).deploys.length > 0);
});

test("no file tells anyone to deploy, publish, roll back, delete or set secrets with the Wrangler CLI", () => {
  const { deploys } = scanRepo();
  assert.deepEqual(deploys, [], `Wrangler CLI deploy/publish/rollback/delete/secret command found (only ${WRANGLER_DEPLOY_WORKFLOW} may deploy or roll back; see AGENTS.md):\n${deploys.join("\n")}`);
});

test(`every live database command sits under "${FENCE}"`, () => {
  const { unfenced } = scanRepo();
  assert.deepEqual(unfenced, [], `Live D1 command without the "${FENCE}" warning on its line or in the ${FENCE_WINDOW} lines before it (see AGENTS.md):\n${unfenced.join("\n")}`);
});
