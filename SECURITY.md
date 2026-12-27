# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.5.x` | Yes       |
| `< 0.5` | Please upgrade to the latest release |

## Security Design Guarantees

- **No raw secrets in config:** `fma.json` rejects raw API key fields and only accepts environment variable names (`keyEnv`).
- **Loopback by default:** `fma serve` binds to `127.0.0.1:4141` by default and warns if bound to a non-loopback host without `--token` / `FMA_PROXY_TOKEN`.
- **Zero prompt or key logging:** `state.json`, `GET /health`, `GET /stats`, and `fma doctor` never store or print API keys or prompt contents.
- **Strictly offline browser workbench:** `docs/index.html` enforces `connect-src 'none'`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
https://github.com/AryanPatelx/free-model-aggregator/security/advisories/new

Include a clear description, reproduction steps, and affected version. We aim to acknowledge reports within 48 hours and ship a fix promptly.
