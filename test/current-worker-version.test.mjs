// The deploy log must print Wrangler's current version id, not a deployment id
// or the oldest row from `deployments list --json`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { currentWorkerVersionId } from "../scripts/current-worker-version.mjs";

const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const deployMd = readFileSync(new URL("../DEPLOY.md", import.meta.url), "utf8");

const oldestFirst = [
  {
    created_on: "2021-01-01T00:00:00.000000Z",
    id: "old-deployment-id",
    versions: [{ percentage: 100, version_id: "11111111-1111-4111-8111-111111111111" }],
  },
  {
    created_on: "2021-02-03T00:00:00.000000Z",
    id: "current-deployment-id",
    versions: [{ percentage: 100, version_id: "22222222-2222-4222-8222-222222222222" }],
  },
];

test("current version id is the live version, not the deployment id or the oldest row", () => {
  assert.equal(
    currentWorkerVersionId(oldestFirst),
    "22222222-2222-4222-8222-222222222222",
  );
  assert.equal(
    currentWorkerVersionId({
      created_on: "2021-02-03T00:00:00.000000Z",
      id: "current-deployment-id",
      versions: [{ percentage: 100, version_id: "22222222-2222-4222-8222-222222222222" }],
    }),
    "22222222-2222-4222-8222-222222222222",
  );
  assert.throws(() => currentWorkerVersionId([{ id: "only-a-deployment-id" }]));
});

test("the parser CLI prints the live version id from Wrangler JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-version-"));
  const path = join(dir, "deployments.json");
  writeFileSync(path, JSON.stringify(oldestFirst));
  const result = spawnSync(process.execPath, ["scripts/current-worker-version.mjs", path], {
    encoding: "utf8",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "22222222-2222-4222-8222-222222222222");
});

test("deploy workflow records versions with deployments status and the parser", () => {
  assert.match(yml, /wrangler deployments status --name "\$MCP_WORKER" --json/);
  assert.match(yml, /wrangler deployments status --name "\$STATUS_WORKER" --json/);
  assert.match(yml, /node scripts\/current-worker-version\.mjs/);
  assert.doesNotMatch(yml, /wrangler deployments list/);
  assert.doesNotMatch(yml, /current\?\.id/);
  assert.doesNotMatch(yml, /list\[0\]/);
  assert.match(deployMd, /After a partial `both` rollback, retry only the failed Worker/);
});
