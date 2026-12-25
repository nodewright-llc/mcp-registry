// Guard: no file in the repo may tell anyone (people or agents) to deploy,
// publish, roll back, delete or set secrets with the Wrangler CLI, except the
// named deploy and rollback steps in the GitHub Actions workflow that ships
// the two Workers on main. Agents still never run those commands themselves.
// See AGENTS.md.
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
// The production deploy and rollback workflows are the only files allowed to
// run the Wrangler CLI for those two commands. Secret, delete, publish and d1
// delete stay banned there. Dry-run deploys in CI are allowed.
export const WRANGLER_DEPLOY_WORKFLOW = ".github/workflows/deploy-workers.yml";
export const WRANGLER_ROLLBACK_WORKFLOW = ".github/workflows/rollback-workers.yml";

const TOOL = ["wran", "gler"].join("");
// Optional quotes and version pin, as in a quoted tool name or `npx <tool>@4`.
const TOOL_REF = `["']?${TOOL}["']?`;
const VER = "(?:@[\\w.^~-]+)?";
// One option token: -c, --env, --env=prod, --config x.toml, or a bare "--".
// A value never starts with "-". Regex backtracking lets a subcommand that
// was first read as an option value still match as the subcommand.
const OPT = "(?:\\s+-{1,2}[\\w-]*(?:=\\S*|\\s+(?!-)\\S+)?)";
const OPTS = `${OPT}*`;
// The subcommand word must end here: not `deployments`, `deploy-x` or `deploy.toml`.
const END = "(?![\\w-]|\\.\\w)";
const ALLOWED_DEPLOY_STEPS = new Set(["Deploy MCP Worker", "Deploy status Worker"]);
const ALLOWED_ROLLBACK_STEPS = new Set(["Roll back MCP Worker", "Roll back status Worker"]);
const PIPE_SHELL = /\|\s*(?:sudo\s+)?(?:ba)?sh\b/i;
const DRY_RUN = /--dry-run\b/;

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
export const FORBIDDEN = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+(?:${COMMANDS})${END}`, "i");
export const FORBIDDEN_IN_DEPLOY_WORKFLOW = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+(?:${WORKFLOW_COMMANDS})${END}`, "i");
const DEPLOY_OR_ROLLBACK = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+(?:deploy|rollback)${END}`, "i");
const ACTION_COMMAND = /(?:^|\s)command:\s*(?:["']?)(deploy|rollback|delete|publish|secret|versions|triggers)(?:["']?)/i;
const ACTION_COMMAND_NEXT = /^\s*command:\s*$/i;
const ACTION_COMMAND_VALUE = /^\s*(?:["']?)(deploy|rollback|delete|publish|secret|versions|triggers)(?:["']?)\s*$/i;
const ALIAS_DEF = new RegExp(`&([A-Za-z_][\\w-]*)\\s+["']?${TOOL}["']?`, "i");
const RENAMED = new RegExp(`(?:^|\\s)([A-Za-z_][\\w]*)=["']?${TOOL}["']?`, "i");

export const FENCE = "Ryan-only, changes the live database";
export const FENCE_WINDOW = 6;
const TOOL_AT = new RegExp(`\\b${TOOL}\\b`, "gi");
const D1_AT = new RegExp(`^${TOOL_REF}${VER}${OPTS}\\s+d1(?![\\w-])`, "i");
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

function extraHits(text, lines) {
  const hits = [];
  const aliases = new Map();
  const renamed = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const alias = line.match(ALIAS_DEF);
    if (alias) aliases.set(alias[1], true);
    const rename = line.match(RENAMED);
    if (rename && rename[1].toLowerCase() !== TOOL) renamed.add(rename[1]);
    if (new RegExp(`${TOOL}-action`).test(text) && ACTION_COMMAND.test(line)) {
      hits.push({ line: i + 1, match: line.trim() });
    }
    if (new RegExp(`${TOOL}-action`).test(text) && ACTION_COMMAND_NEXT.test(line) && i + 1 < lines.length && ACTION_COMMAND_VALUE.test(lines[i + 1])) {
      hits.push({ line: i + 1, match: `${line.trim()} ${lines[i + 1].trim()}` });
    }
    if (PIPE_SHELL.test(line) && (new RegExp(`\\b${TOOL}\\b`, "i").test(line) || FORBIDDEN.test(line))) {
      hits.push({ line: i + 1, match: line.trim() });
    }
  }
  for (const name of aliases.keys()) {
    const use = new RegExp(`\\*${name}\\b[^\\n]*\\b(?:deploy|rollback|delete|publish)\\b`, "i");
    const aliasDeploy = new RegExp(`&${name}\\s+["']?${TOOL}["']?[^\\n]*\\b(?:deploy|rollback|delete|publish)\\b`, "i");
    lines.forEach((line, i) => {
      if (use.test(line) || aliasDeploy.test(line)) hits.push({ line: i + 1, match: line.trim() });
    });
  }
  for (const name of renamed) {
    const use = new RegExp(`(?:\\$\\{?${name}\\}?|\\b${name}\\b)${OPTS}\\s+(?:${COMMANDS})${END}`, "i");
    lines.forEach((line, i) => {
      if (use.test(line)) hits.push({ line: i + 1, match: line.trim() });
    });
  }
  return hits;
}

function onlyDryRunDeploys(line) {
  if (!DRY_RUN.test(line) || !/\bdeploy\b/i.test(line)) return false;
  const deployCmd = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+deploy${END}`, "gi");
  const parts = line.split(/&&|\|\||;/);
  let sawDryRun = false;
  for (const part of parts) {
    if (deployCmd.test(part)) {
      deployCmd.lastIndex = 0;
      if (!DRY_RUN.test(part)) return false;
      sawDryRun = true;
      const rest = part.replace(deployCmd, " ");
      if (FORBIDDEN.test(rest)) return false;
    } else if (FORBIDDEN.test(part) || DEPLOY_OR_ROLLBACK.test(part)) {
      return false;
    }
  }
  return sawDryRun;
}

function allowedWorkflowCommand(step, line, { allowDeploy = true, allowRollback = true } = {}) {
  const deploy = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+deploy${END}`, "i");
  const rollback = new RegExp(`\\b${TOOL_REF}${VER}${OPTS}\\s+rollback${END}`, "i");
  let allowed = "";
  if (allowDeploy && ALLOWED_DEPLOY_STEPS.has(step) && deploy.test(line)) allowed = deploy;
  if (allowRollback && ALLOWED_ROLLBACK_STEPS.has(step) && rollback.test(line)) allowed = rollback;
  if (!allowed) return false;
  const rest = line.replace(allowed, " ");
  return !FORBIDDEN.test(rest);
}

// Scans an allowlisted workflow: only the named deploy or rollback steps may
// run those commands. Unnamed steps and any other job are still banned.
export function scanDeployWorkflow(text, options = {}) {
  const lines = text.split(/\r?\n/);
  const deploys = [];
  let step = "";
  for (const { start, text: line } of logicalLines(lines)) {
    if (/^\s*- /.test(line) && !/^\s*- name:/.test(line)) step = "";
    const named = line.match(/^\s*- name:\s*(.+)\s*$/);
    if (named) step = named[1].replace(/^["']|["']$/g, "");
    const match = line.match(FORBIDDEN);
    if (match && onlyDryRunDeploys(line)) {
      continue;
    }
    if (match && !allowedWorkflowCommand(step, line, options)) {
      deploys.push({ line: start + 1, match: match[0].replace(/\s+/g, " ") });
    } else if (DEPLOY_OR_ROLLBACK.test(line) && !allowedWorkflowCommand(step, line, options) && !DRY_RUN.test(line)) {
      deploys.push({ line: start + 1, match: line.trim() });
    }
  }
  for (const hit of extraHits(text, lines)) deploys.push(hit);
  return { deploys, unfenced: scanText(text, { allowDeployRollback: true }).unfenced };
}

// Scans one file's text. Line numbers in the result are 1-based.
export function scanText(text, { allowDeployRollback = false, allowDryRun = false } = {}) {
  const lines = text.split(/\r?\n/);
  const deploys = [];
  const unfenced = [];
  const forbidden = allowDeployRollback ? FORBIDDEN_IN_DEPLOY_WORKFLOW : FORBIDDEN;
  for (const { start, end, text: line } of logicalLines(lines)) {
    const match = line.match(forbidden);
    if (match && !(allowDryRun && onlyDryRunDeploys(line))) {
      deploys.push({ line: start + 1, match: match[0].replace(/\s+/g, " ") });
    }
    const live = liveDbCommands(line);
    if (live.length === 0) continue;
    const window = lines.slice(Math.max(0, start - FENCE_WINDOW), end + 1).join("\n");
    if (!window.includes(FENCE)) {
      for (const cmd of live) unfenced.push({ line: start + 1, match: cmd.replace(/\s+/g, " ") });
    }
  }
  if (!allowDeployRollback) {
    for (const hit of extraHits(text, lines)) deploys.push(hit);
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
    const found = rel === WRANGLER_DEPLOY_WORKFLOW
      ? scanDeployWorkflow(text, { allowDeploy: true, allowRollback: false })
      : rel === WRANGLER_ROLLBACK_WORKFLOW
        ? scanDeployWorkflow(text, { allowDeploy: false, allowRollback: true })
        : rel === ".github/workflows/ci.yml"
          ? scanText(text, { allowDryRun: true })
          : scanText(text);
    for (const h of found.deploys) deploys.push(`${rel}:${h.line}: ${h.match}`);
    if (rel !== WRANGLER_DEPLOY_WORKFLOW && rel !== WRANGLER_ROLLBACK_WORKFLOW && new RegExp(`${TOOL}-action`).test(text) && /command:\s*(deploy|rollback|delete)\b/i.test(text)) {
      deploys.push(`${rel}: ${TOOL}-action command deploy/rollback/delete`);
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

test("the scanner allowlist covers only the named deploy and rollback steps", () => {
  const allowed = [
    "jobs:",
    "  deploy-mcp:",
    "    steps:",
    "      - name: Deploy MCP Worker",
    `        run: ${TOOL} deploy --keep-vars --autoconfig=false`,
    "  rollback:",
    "    steps:",
    "      - name: Roll back MCP Worker",
    `        run: ${TOOL} rollback --name example --yes`,
  ].join("\n");
  assert.deepEqual(scanDeployWorkflow(allowed).deploys, []);

  const bypasses = [
    ["guard deploy", ["jobs:", "  guard:", "    steps:", "      - name: Allow only this repository on the current tip of main", `        run: ${TOOL} deploy`].join("\n")],
    ["command delete", `uses: cloudflare/${TOOL}-action@v3\n  with:\n    command: ${["del", "ete"].join("")}`],
    ["next-line command", `uses: cloudflare/${TOOL}-action@v3\n  with:\n    command:\n      ${["dep", "loy"].join("")}`],
    ["renamed binary", `W=${TOOL}\n$W deploy`],
    ["quoted wrangler", `"${TOOL}" deploy`],
    ["YAML alias", `x-bin: &w ${TOOL}\nrun: *w deploy`],
    ["chained delete", ["jobs:", "  deploy-mcp:", "    steps:", "      - name: Deploy MCP Worker", `        run: ${TOOL} deploy --keep-vars --autoconfig=false && ${TOOL} delete`].join("\n")],
    ["pipe to shell", `echo ${TOOL} deploy | ${["ba", "sh"].join("")}`],
    ["unnamed step", ["jobs:", "  deploy-mcp:", "    steps:", `      - run: ${TOOL} deploy --keep-vars --autoconfig=false`].join("\n")],
    ["dry-run chained to real deploy", `${TOOL} deploy --dry-run --keep-vars --autoconfig=false && ${TOOL} deploy --keep-vars --autoconfig=false`],
  ];
  for (const [label, sample] of bypasses) {
    const hits = label === "guard deploy" || label === "chained delete" || label === "unnamed step"
      ? scanDeployWorkflow(sample).deploys
      : label === "dry-run chained to real deploy"
        ? scanText(sample, { allowDryRun: true }).deploys
        : scanText(sample).deploys;
    assert.ok(hits.length > 0, `not caught: ${label}`);
  }
});

test("no file tells anyone to deploy, publish, roll back, delete or set secrets with the Wrangler CLI", () => {
  const { deploys } = scanRepo();
  assert.deepEqual(deploys, [], `Wrangler CLI deploy/publish/rollback/delete/secret command found (only named steps in ${WRANGLER_DEPLOY_WORKFLOW} and ${WRANGLER_ROLLBACK_WORKFLOW} may deploy or roll back; see AGENTS.md):\n${deploys.join("\n")}`);
});

test(`every live database command sits under "${FENCE}"`, () => {
  const { unfenced } = scanRepo();
  assert.deepEqual(unfenced, [], `Live D1 command without the "${FENCE}" warning on its line or in the ${FENCE_WINDOW} lines before it (see AGENTS.md):\n${unfenced.join("\n")}`);
});
