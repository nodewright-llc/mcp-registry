---
paths:
  - "remote/**"
  - "wrangler.toml"
---

# Hosted MCP Worker

- Keep `invocation_logs = false` in the root `wrangler.toml`.
- Hosted analytics and logs must not store search query text, result contents, server names, IPs, or user agents.
- Registry fetches stay on `https://registry.modelcontextprotocol.io`. Redirects off that origin are refused.
