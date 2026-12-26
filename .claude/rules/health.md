---
paths:
  - "lib/health.mjs"
  - "lib/core.mjs"
---

# Registry reads and health checks

- Do not add a write path to the official registry, or a health check that accepts a caller-supplied URL.
- `check_server_health` probes only `remotes` on the named registry entry. Do not follow health-check redirects or weaken the SSRF guard.
- Do not send registry fetches off `https://registry.modelcontextprotocol.io`.
