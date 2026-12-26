# Migrate Kit (`antigravity-migrate-kit`)

Sandbox-first full audit, AST/YAML/JSON migration, dual-harness generator, and SHA-256 hash-verified rollback from **Claude Code** to **Google Antigravity (`agy 1.5.18–1.6.4+`)**.

## Included Components

- **Skills:**
  - `/migrate-audit` — Read-only allowlist audit of `~/.claude`, `~/.claude.json`, workspace `.claude/`, and projected `<skills>` 40 KB catalog budget.
  - `/migrate-claude` — Full 7-stage sandbox-first migration pipeline emitting standalone skills (`~/.gemini/config/skills/`), split Claude v2 plugins, and optional core bundles.
  - `/migrate-dual-harness` — Non-destructive `.antigravity-plugin/plugin.json` and `.agents/` generator for shared repos.
  - `/migrate-rollback` — Explicit SHA-256 verified rollback (`disable-model-invocation: true`) covering plugins, standalone/workspace skills, symlinks, and settings.
- **Isolated Subagents:** `migrate-semantic-porter`, `migrate-memory-curator`, `migrate-verifier`.
- **Conditional Rule:** `rules/migration-safety.md` (`trigger: model_decision`, 0 idle tokens).
- **Zero-Dependency CLI:** `scripts/migrate-cli.mjs` (`audit`, `plan`, `stage`, `verify`, `apply`, `rollback`).

## Safety Guarantees

- Never reads `.credentials.json`, `.env*` (except `.env.example`/`.sample`/`.template`), `daemon/control.key`, `backups/`, `.heapsnapshot`, `history.jsonl`, or `oauthAccount`.
- Never writes literal secrets — extracts MCP credentials to per-server `variables[]` (`0600` permissions on `mcp_config.json`) and splits secret-bearing servers into `*-mcp` plugins while keeping `mcp_<plugin>_<server>_` prefixes `<= 32` chars.
- Preserves distinct colliding skills under `claude-<name>`, guards against silent `disable-model-invocation: true` stripping (`UNEXPECTED_DISABLE_MODEL_INVOCATION`), and rehearses in `--sandbox <dir>` (`HOME=<sandbox>/home`) before any explicit `--live` write to global `~/.gemini/`.
