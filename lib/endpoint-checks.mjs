// Hand-run endpoint checks that search_servers uses to order results. Each
// entry is one check of one server: an unauthenticated MCP initialize POST to
// its remote (or, for a server with no remotes, a look at its package on the
// package registry), run by a person and recorded here with the date.
//
//   open     answered without asking for a sign-in
//   signin   answered 401 or 403 with a sign-in challenge (WWW-Authenticate)
//   dead     no answer within 10 seconds
//   package  no remotes; the listed package version exists and resolves
//
// A check counts for CHECK_MAX_AGE_DAYS after checkedAt and is then ignored,
// so the server goes back to unchecked rather than keeping an old verdict.
// To refresh, re-run the checks (check_server_health does the same request)
// and update the states and dates here.
// Server names are exact registry names. This list never makes a server
// official; it only orders servers that are equally official.

const CHECK_MAX_AGE_DAYS = 30;

const ENDPOINT_CHECKS = new Map([
  // Dec 14, 2026: the top 3 results for "excel", "pdf", "shopify" and "amazon".
  ["com.myclawn/excel", { state: "open", checkedAt: "2026-12-14" }],
  ["io.github.sezzlee/excel", { state: "package", checkedAt: "2026-12-14" }],
  ["app.universalmcp/microsoft-excel", { state: "signin", checkedAt: "2026-12-14" }],
  ["app.docwand/pdf", { state: "dead", checkedAt: "2026-12-14" }],
  ["com.brewmypdf/pdf", { state: "open", checkedAt: "2026-12-14" }],
  ["com.faceabot/pdf", { state: "open", checkedAt: "2026-12-14" }],
  ["ai.sprites/shopify", { state: "open", checkedAt: "2026-12-14" }],
  ["app.universalmcp/shopify", { state: "signin", checkedAt: "2026-12-14" }],
  ["com.hasdata/shopify", { state: "open", checkedAt: "2026-12-14" }],
  ["ai.trendsapi/amazon", { state: "open", checkedAt: "2026-12-14" }],
  ["ai.trendsmcp/amazon", { state: "open", checkedAt: "2026-12-14" }],
  ["ai.wondel/amazon", { state: "open", checkedAt: "2026-12-14" }],
]);

// Sort rank for each state: working without a sign-in first, then sign-in,
// then not checked (or checked too long ago), then dead.
const RANK_OF_STATE = { open: 0, package: 0, signin: 1, dead: 3 };
const UNCHECKED_RANK = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

// The rank of one server name at time now (ms). checks defaults to the list
// above; tests pass their own.
function endpointRank(name, now, checks = ENDPOINT_CHECKS) {
  const check = typeof name === "string" ? checks.get(name) : undefined;
  if (!check || !(check.state in RANK_OF_STATE)) return UNCHECKED_RANK;
  const checkedAt = Date.parse(check.checkedAt);
  if (!Number.isFinite(checkedAt) || now < checkedAt || now - checkedAt > CHECK_MAX_AGE_DAYS * DAY_MS) {
    return UNCHECKED_RANK;
  }
  return RANK_OF_STATE[check.state];
}

export { CHECK_MAX_AGE_DAYS, ENDPOINT_CHECKS, UNCHECKED_RANK, endpointRank };
