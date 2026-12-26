# Security scan

This note records one scan of this repository with two open-source tools, how each finding was triaged, what changed, and how to run the same checks again. It is not a certification, a malware scan, or a safety verdict.

The hosted MCP endpoint is `https://mcp.nodewright.com/mcp`. The live scanner in this note was pointed only at a local `wrangler dev --local` Worker on `http://127.0.0.1:8787/mcp`. Production was not scanned.

## What was scanned

| Tool | Version / pin | What it does | Where it ran |
| --- | --- | --- | --- |
| [TraceLamp](https://github.com/cdobratz/TraceLamp) | `v0.2.0`, commit `391efa0a0fa24781b164f2d8af441a18c7857f22`, Linux archive SHA-256 `7e55b27a06551063f54e4ceeeb53ee98c2c58e7cc7af27af161979cbabd3a840` | Static, no-execute scan of repo files for agent/MCP risks (OWASP Agentic rules). Outputs SARIF. | This checkout |
| [mcp-security-scanner](https://github.com/sidhpurwala-huzaifa/mcp-security-scanner) | commit `308f353bfdf0827b5590fac4379dd3df34e46d18` (package version `0.1.5`) | Live probes of a running MCP server: auth, transport, tools, prompts, resources. | Local Worker only: `wrangler dev --local --ip 127.0.0.1 --port 8787` |

TraceLamp source and the `v0.2.0` GitHub release were inspected before use. `tracelamp scan` was confirmed with `strace`: the process started itself and opened no network connection. The scanner binary was checked against the release `SHA256SUMS`.

mcp-security-scanner source was inspected before use. HTTP scans talk to the URL you pass. This run used `--url http://127.0.0.1:8787/mcp` only. Safe probes ran first; active tool-call probes ran second with `--i-have-authorization` against that same local URL.

Scan date: 2026-12-26. TraceLamp read 126 files.

## Findings

Triage labels:

- **real**: a problem in this repo that should be fixed
- **false positive**: the scanner matched text that is not the risk it names
- **not applicable**: the check is aimed at a different kind of server or environment
- **inconclusive, manually cleared**: the scanner could not score the probe, and a manual check found no exposure

### TraceLamp

Before the fixes, TraceLamp reported 1 critical, 12 high, and 777 info findings. After the fixes it reports info only.

| Severity | Location | Finding | Triage | Reason |
| --- | --- | --- | --- | --- |
| high | `mcp.json:7` | Unpinned npx package `nodewright-mcp-registry` | real | The Cursor plugin started whatever npm currently tagged as latest. |
| critical | `docs/feed-signing.md:22` | Private Key exposed | false positive | The line named the PKCS#8 PEM header and said not to commit the key. No key material was present. |
| high | `bin/nodewright-mcp-registry.mjs:4` | Shell or code execution call | false positive | The npm bin starts `server.mjs` as a child on the same stdio. That is process startup, not an agent shell tool. |
| high | `status/testing/fake-d1.mjs:90` | Shell or code execution call | false positive | The D1 look-alike method named exec runs SQL, not a shell. |
| high | `test/current-worker-version.test.mjs:5` | Shell or code execution call | false positive | Test helper imports `spawnSync` to run a local script. |
| high | `test/current-worker-version.test.mjs:41` | Shell or code execution call | false positive | Same test helper; it runs Node, not a user-controlled command. |
| high | `test/tool-safety.test.mjs:2` | Shell or code execution call | false positive | Tests import `execFileSync` and `spawn` to start the local stdio server. |
| high | `test/tool-safety.test.mjs:473` | Shell or code execution call | false positive | `npm pack --dry-run` lists package files. It does not publish. |
| high | `test/skills.test.mjs:5` | Shell or code execution call | false positive | Skills tests spawn the local stdio server. |
| high | `test/deploy-workflow.test.mjs:6` | Shell or code execution call | false positive | Workflow tests import `spawnSync`. |
| high | `test/deploy-workflow.test.mjs:231` | Shell or code execution call | false positive | Local `bash -c` check of a UUID regex. |
| high | `test/deploy-workflow.test.mjs:233` | Shell or code execution call | false positive | Same UUID regex check with a multiline value. |
| high | `test/deploy-workflow.test.mjs:235` | Shell or code execution call | false positive | Same UUID regex check with `grep`. |
| info | 125 hits across the repo | MCP agent detected | not applicable | Inventory only. Mentions of MCP configs, registry URLs, or this server. |
| info | 2 hits | CrewAI agent detected | not applicable | Inventory keyword match, not a CrewAI agent in this repo. |
| info | remaining info hits | Function: … | not applicable | Function inventory. TraceLamp lists functions at info; they are not vulnerabilities. |

### mcp-security-scanner

Safe scan: 5 failed, 3 errors, 5 passed, 16 skipped. Active scan: same 5 failures, 5 errors (the extra errors are active probes the scanner could not score as pass/fail), 6 passed, 13 skipped.

| ID | Severity | Status | Triage | Reason |
| --- | --- | --- | --- | --- |
| BASE-01 | info | pass | not applicable | Initialize and capability listing succeeded. |
| T-02 | high | fail | not applicable | Local `wrangler dev` is HTTP on loopback. Production TLS is terminated by Cloudflare, and this scan did not target production. |
| T-01 | high | fail | not applicable | This public read-only endpoint has no cookies or caller credentials, and CORS already allows any origin. A forged `Origin` does not grant extra access. |
| KF-03 | info | skipped | not applicable | Bind address cannot be read from a remote probe. Local preview is started with `--ip 127.0.0.1`. |
| A-01 | critical | fail | not applicable | The hosted and local MCP endpoints are public and need no API key, by design. |
| A-02 | high | skipped | not applicable | The server does not advertise OAuth metadata, because it has no login. |
| T-03 | medium | fail | not applicable | The Streamable HTTP handler is stateless and issues no `Mcp-Session-Id`. |
| X-01 | high | fail | false positive | `get_server` and `check_server_health` matched words such as "Fetch" and "URL". Both tools are read-only and do not take a caller URL. |
| X-02 | critical | skipped (safe) / error (active) | inconclusive, manually cleared | Active probes sent strings such as `; id` as a server name. The tool returned `isError` "Server not found". The scanner treated that tool error as inconclusive. Manual review: the tools do not execute the input. |
| X-03 | medium | pass | not applicable | Tool descriptions stayed the same across two listings. |
| P-01 | medium | error | not applicable | This server does not implement prompts. `prompts/list` correctly returns method-not-found (`-32601`). |
| P-02 | medium | pass | not applicable | Prompt/description heuristics found no injection hits. |
| P-03 | high | skipped | not applicable | No external resources that the check treats as prompt carriers. |
| R-01 | high | error | inconclusive, manually cleared | `resources/read` of `file:///../../etc/hosts` returned resource-not-found (`-32002`). The scanner scored that as an error. Manual review: only `skill://mcp-registry/SKILL.md` is readable. |
| R-02 | high | error | inconclusive, manually cleared | `resources/read` of `file:///etc/passwd` returned the same not-found error. Manual review: the file was not returned. |
| R-03 | high | pass | not applicable | No secret-named resources. |
| R-04 | medium | skipped | not applicable | Resource templates list is empty. |
| R-05 | high | pass | not applicable | No private resources listed. |
| RC-01 | critical | skipped (safe) / pass (active) | not applicable | No remote-admin tools. Active scan found no candidates. |
| A-03 | critical | skipped (safe) / error (active) | not applicable | There is no `upstream_access` tool and no caller token to pass through. |
| A-04 | high | skipped | not applicable | Check not implemented by this scanner version. |
| X-04 | medium | skipped | not applicable | Check not implemented by this scanner version. Hosted rate limits are documented in `docs/SECURITY.md`. |
| S-01 | medium | skipped | not applicable | Check not implemented. This server does not request sampling. |
| L-01 | high | skipped | not applicable | Check not implemented by this scanner version. |
| SC-01 | high | skipped | not applicable | Check not implemented by this scanner version. |
| SC-02 | high | skipped | not applicable | Check not implemented by this scanner version. |
| KF-01 | critical | skipped | not applicable | Check not implemented by this scanner version. |
| KF-02 | critical | skipped | not applicable | Check not implemented by this scanner version. |
| KF-04 | critical | skipped | not applicable | Check not implemented. Unauthenticated access is the public-API design covered under A-01. |

## What was fixed

1. `mcp.json` now launches `npx -y nodewright-mcp-registry@0.3.0`, the current npm release. A test checks that the pin is exact semver, no newer than `package.json`, and listed in `test/fixtures/published-versions.json`. Add `0.4.0` to that list after Ryan publishes it. README, product, analytics, and the live privacy page use the same pin.
2. `docs/feed-signing.md` still tells operators to generate a PKCS#8 PEM and never commit it, without repeating the PEM header string that secret scanners match.
3. TraceLamp ignore comments mark Node process-spawn imports and test `spawnSync` calls in the npm launcher and tests, and the D1 SQL method, as reviewed false positives so CI can fail on new high findings.

Public tool names, arguments, and result shapes are unchanged. Production deploy, npm publish, and secrets were not changed.

## CI

Pull requests run `.github/workflows/security-scan.yml`:

- TraceLamp `0.2.0`, archive checksum pinned, SARIF and JSON saved as a 7-day artifact, job fails on high or critical findings.
- mcp-security-scanner at the commit above, against `http://127.0.0.1:8787/mcp` only. pip, setuptools, wheel, packaging, and the scanner dependencies are installed from a hashed requirements file. The git install uses `--no-build-isolation` so the build backend stays on those hashes. Reports are saved as a 7-day artifact. The job fails if the local Worker does not start, the target is not loopback, the scan ran 0 checks, or BASE-01 is not `pass`. Scanner findings that this public API accepts by design do not fail the job.

The job uses `contents: read` and no secrets. Code scanning upload needs `security-events: write`, so SARIF is stored as an artifact instead. Existing workflows `deploy-workers`, `rollback-workers`, and npm publish are unchanged.

## How to re-run

TraceLamp, from a checkout of this repo, after installing the verified `0.2.0` binary:

```sh
tracelamp scan . --format terminal
tracelamp scan . --format sarif
```

Local Worker scan. Do not point this at `https://mcp.nodewright.com`.

```sh
# terminal 1
npx wrangler@4.177.0 dev --local --ip 127.0.0.1 --port 8787

# terminal 2
python -m pip install "git+https://github.com/sidhpurwala-huzaifa/mcp-security-scanner.git@308f353bfdf0827b5590fac4379dd3df34e46d18"
mcp-scan scan --url http://127.0.0.1:8787/mcp --transport http --probe-level safe --format json
mcp-scan scan --url http://127.0.0.1:8787/mcp --transport http --probe-level active --i-have-authorization --format json
```

Repo tests: `npm test`.
