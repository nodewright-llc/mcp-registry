// Labelled cases for every guessing rule in scripts/search-report.mjs. Each case
// in test/fixtures/search-rules.json runs through the real classifier and must
// give both the expected label and the expected reason (why). Made-up words and
// synthetic user agents only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildReport, classify, repeatsOf, sessionsOf, toAgent, toOwner, toRow } from "../scripts/search-report.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/search-rules.json", import.meta.url), "utf8"));
const source = readFileSync(new URL("../scripts/search-report.mjs", import.meta.url), "utf8");
const byId = new Map(fixtures.cases.map((c) => [c.id, c]));

function rawRows(fixture) {
  return fixture.rows.map((r) => ({ status: "ok", results: 1, tier: 1, latency: 0, si: 1, ...r }));
}

// The same steps buildReport takes, keeping each session's label and why. The
// counts are checked against buildReport itself below, so this cannot drift.
function run(fixture) {
  const rows = rawRows(fixture).map(toRow);
  const agents = (fixture.agents ?? []).map(toAgent);
  const owner = (fixture.owner ?? []).map(toOwner);
  const sessions = sessionsOf(rows);
  const isOwner = (s) => owner.some((w) => s.start <= w.to && s.end >= w.from);
  const repeats = repeatsOf(sessions.filter((s) => !isOwner(s)));
  return sessions.map((session) => ({ session, ...classify(session, { owner, agents, repeats }) }));
}

function check(fixture) {
  const got = run(fixture);
  assert.equal(got.length, fixture.expect.length, `${fixture.id}: every session needs an expect entry (got ${got.length} sessions)`);
  for (const want of fixture.expect) {
    const at = Date.parse(`${want.at.replace(" ", "T")}Z`);
    const hit = got.find((g) => g.session.start === at);
    assert.ok(hit, `${fixture.id}: no session starts at ${want.at}`);
    assert.deepEqual({ label: hit.label, why: hit.why }, { label: want.label, why: want.why }, `${fixture.id} at ${want.at}`);
  }

  // The real report must count the same searches under the same labels.
  const report = buildReport({ rows: rawRows(fixture), agents: fixture.agents ?? [], owner: fixture.owner ?? [], from: fixtures.from, to: fixtures.to });
  const isSearch = (r) => r.tool === "search_servers" && r.status !== "input_error" && r.query !== "";
  const counts = { bot: 0, owner: 0, human: 0, unsure: 0 };
  for (const g of got) counts[g.label] += g.session.rows.filter(isSearch).length;
  assert.deepEqual(
    { bot: report.bot, owner: report.owner, human: report.human, unsure: report.unsure },
    counts,
    `${fixture.id}: buildReport disagrees with the per-session labels`,
  );
}

function checkId(id) {
  const fixture = byId.get(id);
  assert.ok(fixture, `missing fixture ${id}`);
  check(fixture);
}

test("every labelled case gives the expected label and why", async (t) => {
  for (const fixture of fixtures.cases) {
    await t.test(`${fixture.id} (${fixture.rule})`, () => check(fixture));
  }
});

test("mistake 1: 4-letter acronym query stays human", () => {
  checkId("mistake1-four-letter-acronym");
  checkId("three-letter-acronym");
  checkId("consonant-run-5");
});

test("mistake 2: crawler UA with an agent token is bot", () => {
  checkId("mistake2-crawler-with-agent-token");
  checkId("mistake2-agent-name-prefix");
});

test("mistake 3: health-check burst is not a sweep", () => {
  checkId("mistake3-health-check-burst");
  checkId("sweep-one-failed-lookup");
});

test("mistake 4: a query repeated 3 times is not bot by itself", () => {
  checkId("mistake4-repeat-irregular");
  checkId("repeat-regularity-outside");
  checkId("repeat-min-gap-under");
});

test("every why string in the report script has a labelled case", () => {
  const inSource = new Set([...source.matchAll(/\bwhy: "([^"]+)"/g)].map((m) => m[1]));
  assert.ok(inSource.size >= 10, `expected the script's why strings, found ${inSource.size}`);
  const inFixtures = new Set(fixtures.cases.flatMap((c) => c.expect.map((e) => e.why)));
  const missing = [...inSource].filter((why) => !inFixtures.has(why));
  assert.deepEqual(missing, [], "add a case to test/fixtures/search-rules.json for each new why");
  const unknown = [...inFixtures].filter((why) => !inSource.has(why));
  assert.deepEqual(unknown, [], "fixture why strings must match the script exactly");
});

test("every label the report uses has a labelled case", () => {
  const labels = new Set(fixtures.cases.flatMap((c) => c.expect.map((e) => e.label)));
  assert.deepEqual([...labels].sort(), ["bot", "human", "owner", "unsure"]);
});

test("each case has an id, a rule, a note and at least one expect", () => {
  for (const c of fixtures.cases) {
    assert.ok(c.id && c.rule && c.note, JSON.stringify(c).slice(0, 80));
    assert.ok(Array.isArray(c.rows) && c.rows.length > 0, c.id);
    assert.ok(Array.isArray(c.expect) && c.expect.length > 0, c.id);
  }
  assert.equal(byId.size, fixtures.cases.length, "case ids must be unique");
});
