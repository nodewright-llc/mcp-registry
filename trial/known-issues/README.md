# Private known issues trial

All four records are private and unreviewed. Nothing here is served publicly or
included in the npm package. Keep the JSON output local.

From the repository root, run `node scripts/known-issues-trial.mjs` to inspect
the seed and review state. Run `node scripts/known-issues-trial.mjs registry.json`
to check a local registry array or an object containing a servers array.

Matches identify exact packages. Check the package version and conditions before
drawing conclusions. Repository leads have low confidence and need manual review.

Use only free sources for discovery (OSV, GitHub advisories and CVE records).
The seed also cites supporting public statements, research and release pages.
Dates use US Mountain Time.
