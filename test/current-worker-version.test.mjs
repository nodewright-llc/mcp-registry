// The deploy log must print Wrangler's current version id, not a deployment id
// or the oldest row from `deployments list --json`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { currentWorkerVersionId } from "../scripts/current-worker-version.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const parser = readFileSync(new URL("../scripts/current-worker-version.mjs", import.meta.url), "utf8");
const deployMd = readFileSync(new URL("../DEPLOY.md", import.meta.url), "utf8");
const LIVE = "22222222-2222-4222-8222-222222222222";
const OTHER = "11111111-1111-4111-8111-111111111111";
const FAIL = "Could not read the current Worker version id.";

const oldestFirst = [
  {
    created_on: "2021-01-01T00:00:00.000000Z",
    id: "old-deployment-id",
    versions: [{ percentage: 100, version_id: OTHER }],
  },
  {
    created_on: "2021-02-03T00:00:00.000000Z",
    id: "current-deployment-id",
    versions: [{ percentage: 100, version_id: LIVE }],
  },
];

function jobBlock(source, name) {
  const match = source.match(new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [a-z0-9-]+:|$)`));
  assert.ok(match, `missing job ${name}`);
  return match[0];
}

function runCli(args) {
  return spawnSync(process.execPath, ["scripts/current-worker-version.mjs", ...args], { // tracelamp:ignore tracelamp/shell-execution
    encoding: "utf8",
    cwd: ROOT,
  });
}

test("current version id is the live version, not the deployment id or the oldest row", () => {
  assert.equal(currentWorkerVersionId(oldestFirst), LIVE);
  assert.equal(
    currentWorkerVersionId({
      created_on: "2021-02-03T00:00:00.000000Z",
      id: "current-deployment-id",
      versions: [{ percentage: 100, version_id: LIVE }],
    }),
    LIVE,
  );
  assert.equal(
    currentWorkerVersionId({
      versions: [
        { percentage: 10, version_id: OTHER },
        { percentage: 90, version_id: LIVE },
      ],
    }),
    LIVE,
  );
  assert.throws(() => currentWorkerVersionId([{ id: "only-a-deployment-id" }]));
  assert.throws(() => currentWorkerVersionId({ versions: [{ percentage: 100, version_id: "not-a-uuid" }] }));
  assert.throws(() => currentWorkerVersionId({ versions: [{ percentage: 100, version_id: "" }] }));
  assert.match(parser, /\^\[0-9a-f\]\{8\}-\[0-9a-f\]\{4\}-\[0-9a-f\]\{4\}-\[0-9a-f\]\{4\}-\[0-9a-f\]\{12\}\$/i);
  assert.match(parser, /\(b\?\.percentage \|\| 0\) - \(a\?\.percentage \|\| 0\)/);
});

test("the parser CLI prints the live version id and exits 1 on bad input", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-version-"));
  const good = join(dir, "deployments.json");
  writeFileSync(good, JSON.stringify(oldestFirst));
  const ok = runCli([good]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), LIVE);

  const missing = runCli([]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, new RegExp(FAIL));

  const empty = join(dir, "empty.json");
  writeFileSync(empty, "");
  const emptyRun = runCli([empty]);
  assert.equal(emptyRun.status, 1);
  assert.equal(emptyRun.stderr.trim(), FAIL);

  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{author_email:\"made-up-author@example.com\"");
  const badRun = runCli([bad]);
  assert.equal(badRun.status, 1);
  assert.equal(badRun.stderr.trim(), FAIL);
  assert.doesNotMatch(badRun.stderr, /made-up-author@example.com/);
  assert.doesNotMatch(badRun.stdout, /made-up-author@example.com/);

  const notUuid = join(dir, "not-uuid.json");
  writeFileSync(notUuid, JSON.stringify({ versions: [{ percentage: 100, version_id: "deployment-id" }] }));
  const notUuidRun = runCli([notUuid]);
  assert.equal(notUuidRun.status, 1);
  assert.equal(notUuidRun.stderr.trim(), FAIL);
});

test("each record step names the right Worker and cannot block deploy", () => {
  const mcp = jobBlock(yml, "deploy-mcp");
  const status = jobBlock(yml, "deploy-status");
  const records = [
    [mcp, "Record current MCP Worker version", "MCP_WORKER", "/tmp/mcp-before.json"],
    [mcp, "Record new MCP Worker version", "MCP_WORKER", "/tmp/mcp-after.json"],
    [status, "Record current status Worker version", "STATUS_WORKER", "/tmp/status-before.json"],
    [status, "Record new status Worker version", "STATUS_WORKER", "/tmp/status-after.json"],
  ];
  for (const [job, name, worker, file] of records) {
    const step = job.match(new RegExp(`- name: ${name}\\n[\\s\\S]*?(?=\\n      - name:|$)`))?.[0] || "";
    assert.match(step, /continue-on-error:\s*true/);
    assert.match(step, new RegExp(`wrangler deployments status --name "\\$${worker}" --json > ${file}`));
    assert.match(step, new RegExp(`node scripts/current-worker-version\\.mjs ${file}`));
    assert.doesNotMatch(step, /\|\| true/);
  }
  assert.match(mcp, /wrangler deployments status --name "\$MCP_WORKER" --json/);
  assert.doesNotMatch(mcp, /wrangler deployments status --name "\$STATUS_WORKER"/);
  assert.match(status, /wrangler deployments status --name "\$STATUS_WORKER" --json/);
  assert.doesNotMatch(status, /wrangler deployments status --name "\$MCP_WORKER"/);
  assert.doesNotMatch(yml, /wrangler deployments list/);
  assert.doesNotMatch(yml, /current\?\.id/);
  assert.doesNotMatch(yml, /list\[0\]/);
  assert.match(yml, /deploy_outcome: \$\{\{ steps\.deploy\.outcome \}\}/);
  assert.match(deployMd, /After a partial `both` rollback, retry only the failed Worker/);
});
