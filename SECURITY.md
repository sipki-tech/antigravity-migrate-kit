# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main`:

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through GitHub Security Advisories:

- https://github.com/sipki-tech/antigravity-migrate-kit/security/advisories/new

Include:

- A clear description of the issue and affected files or `migrate-cli` commands.
- Minimal reproduction steps or a proof of concept (for example, symlink traversal, allowlist bypass, secret leak in staging output, or live-home write-guard bypass).
- Potential security impact and any suggested remediation.

### Response Expectations

- Acknowledgement within **72 hours**.
- Triage and remediation timeline once confirmed, followed by a coordinated fix release.

## Security Model

- Zero external runtime dependencies (Node.js `>= 20` built-ins only).
- **Read-only source policy:** `~/.claude` and `~/.claude.json` are never modified; credential files (`.credentials.json`, `.pem`, `.key`, `backups/`, `history.jsonl`, `.heapsnapshot`) are hard-blocked at discovery and symlink resolution time.
- **Sandbox-first staging & Zero-Secret Leak Gate:** all mutations default to an isolated sandbox directory and must pass a full-tree secret leak scan before promotion; real `~/.gemini/` writes require explicit `--live` confirmation and refuse to execute under `MIGRATE_KIT_TEST_MODE=1`.
- **Hash-verified rollback:** every live apply records SHA-256 checksums and pre-apply snapshots for safe, idempotent rollback.
