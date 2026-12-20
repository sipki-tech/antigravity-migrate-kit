<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/banner-light.svg" />
    <img alt="antigravity-migrate-kit banner" src="./docs/assets/banner-dark.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <img alt="Antigravity agy 1.6.1+" src="https://img.shields.io/badge/Antigravity-agy%201.6.1%2B-38BDF8?style=flat-square&logo=google&logoColor=white" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/Dependencies-Zero-A855F7?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" />
</p>

# antigravity-migrate-kit

**Sandbox-first full audit, AST/YAML/JSON migration, dual-harness generator, and SHA-256 rollback** from **Claude Code** (`~/.claude/`, `~/.claude.json`, `.claude/`) to **Google Antigravity** (`agy 1.5.18–1.6.1+`).

Built with **zero runtime dependencies** (Node.js >= 20 built-ins only) and designed to eliminate every verified `agy 1.5.17–1.6.1` runtime trap that breaks naive copy scripts and symlink bridges.

---

## Why This Plugin Exists

- **No `.antigravity/` folder exists:** Antigravity reads shared global config from `~/.gemini/config/`, CLI settings from `~/.gemini/antigravity-cli/settings.json`, and workspace customizations from `.agents/`.
- **Built-in & third-party gaps:** `agy plugin import claude` currently fails on `installed_plugins.json` v2 (`#1356`), while symlink bridges hit active `agy 1.5.x` symlink bugs (`#1275`, `#1462`, `#1554`, `#1831`).
- **Verbatim migration breaks real setups:** CSV `tools:`, inline `#` comments, `model: sonnet`/`opus`, `Grep`/`Glob`/`WebFetch`, skills > 24,000 B, `{a,b}` brace globs, `exit 2` hooks, and raw secrets in `~/.claude.json` all fail or leak unless cleanly rewritten.

---

## Core Architecture

1. **Read-Only Allowlist Discovery (`audit`)** — Strictly allowlists portable paths/keys and hard-blocks `.credentials.json`, `daemon/control.key`, `backups/`, `.heapsnapshot`, `history.jsonl`, and `oauthAccount`.
2. **Sandbox-First Rehearsal (`--sandbox <dir>`)** — Uses `HOME=<sandbox>/home` for `agy plugin install/list/uninstall` and `<sandbox>/workspace/.agents/plugins/` for live smoke checks. **Zero bytes written to real `~/.gemini/`** until explicit `--live` promotion.
3. **Smart Split Bundle (`claude-kit` + `claude-mcp`)** — Short 10-char default plugin names leave 16 chars for MCP server names under Antigravity's strict `32`-char `mcp_<plugin>_<server>_` prefix cap (with deterministic auto-shortening for longer names), keep secret-free skills/agents/rules/MCPs enabled immediately, and isolate `variables[]`-bearing MCP servers into `claude-mcp` (`0600` permissions) awaiting `/plugin` Keychain setup.
4. **3-Gate Verification (`verify`)** — Runs `agy plugin validate --strict --json`, a built-in blind-spot linter (19 native tools, zero `grep_search`, zero `{a,b}` globs, zero `type: "prompt"`, `NO_TOOL_CALL` + `isStopContinuation`, `/sse` & 32/64-char MCP prefix & `0600` checks, dot/`__pycache__` warnings, `themes/*.json` & `auth.json` checks, 24 KB / 20k-token budgets, zero BOM/symlinks), and a **Zero-Secret Leak Gate** (including `.env*`, shell/YAML, and streaming scans for large text files).
5. **SHA-256 Verified Rollback (`rollback`)** — Snapshots prior state outside `agy acp`-wiped `plugin_data/` (`#1875`) and restores idempotently with hash verification.

---

## Install

```bash
agy plugin install https://github.com/sipki-tech/antigravity-migrate-kit
```

## Slash Commands & Skills

| Command | Purpose |
|---|---|
| `/migrate-audit` | Read-only compatibility, collision, budget, and secret-location audit |
| `/migrate-claude` | Full 7-stage sandbox-first migration (deterministic + scoped AI subagents + 3-gate verify) |
| `/migrate-dual-harness` | Add `.antigravity-plugin/plugin.json` and `.agents/` while keeping `.claude/` untouched |
| `/migrate-rollback` | Explicit SHA-256 hash-verified rollback (`disable-model-invocation: true`) |

## Quick CLI Usage (Sandbox-First)

```bash
# 1. Read-only audit of ~/.claude
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs audit

# 2. Stage & test in an isolated sandbox (0 bytes written to ~/.gemini)
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs stage --sandbox .sandbox/test-run --prepare-smoke-workspace
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs verify .sandbox/test-run/staging --json
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs apply .sandbox/test-run/staging --sandbox .sandbox/test-run --apply-cli-settings

# 3. Inspect isolated plugin registry
HOME="$PWD/.sandbox/test-run/home" agy plugin list --json

# 4. Re-test anytime from scratch
rm -rf .sandbox/test-run

# 5. Promote to real ~/.gemini ONLY when ready
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs apply .sandbox/test-run/staging --live --apply-cli-settings
```

## Testing

```bash
npm test
```

All tests execute with `MIGRATE_KIT_TEST_MODE=1` and an in-process write guard that throws immediately on any attempt to write inside real `~/.gemini/` or `~/.claude/`.

## License

MIT — [sipki-tech](https://github.com/sipki-tech)
