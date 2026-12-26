<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/banner-light.svg" />
    <img alt="antigravity-migrate-kit banner" src="./docs/assets/banner-dark.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <img alt="Antigravity agy 1.6.4+" src="https://img.shields.io/badge/Antigravity-agy%201.6.4%2B-38BDF8?style=flat-square&logo=google&logoColor=white" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/Dependencies-Zero-A855F7?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" />
</p>

# antigravity-migrate-kit

**Sandbox-first full audit, AST/YAML/JSON migration, dual-harness generator, and SHA-256 rollback** from **Claude Code** (`~/.claude/`, `~/.claude.json`, `.claude/`) to **Google Antigravity** (`agy 1.5.18–1.6.4+`).

Built with **zero runtime dependencies** (Node.js >= 20 built-ins only) and designed to eliminate every verified `agy 1.5.17–1.6.4` runtime trap that breaks naive copy scripts and symlink bridges.

---

## Why This Plugin Exists

- **No `.antigravity/` folder exists:** Antigravity reads shared global config from `~/.gemini/config/`, CLI settings from `~/.gemini/antigravity-cli/settings.json`, and workspace customizations from `.agents/`.
- **Built-in & third-party gaps:** `agy plugin import claude` currently fails on `installed_plugins.json` v2 (`#1356`), while symlink bridges hit active `agy 1.5.x–1.6.x` symlink bugs (`#1275`, `#1462`, `#1554`, `#1831`).
- **Verbatim migration breaks real setups:** CSV `tools:`, inline `#` comments, `model: sonnet`/`opus`, `Grep`/`Glob`/`WebFetch`, skills > 24,000 B, `{a,b}` brace globs, `exit 2` hooks, colliding `~/.agents/skills` entries, and raw secrets in `~/.claude.json` all fail, shadow, or leak unless cleanly rewritten.

---

## Core Architecture

1. **Read-Only Allowlist Discovery (`audit`)** — Strictly allowlists portable paths/keys, hard-blocks `.credentials.json`, `daemon/control.key`, `backups/`, `.heapsnapshot`, `history.jsonl`, and `oauthAccount`, and projects Antigravity's `40,000 B` `<skills>` catalog budget (`existingActiveBytes` + `stagedActiveBytes`).
2. **Standalone Skills + Split Plugins by Default** — Global skills stage to `$STAGING/skills/` (`~/.gemini/config/skills/`), project skills stage to `$STAGING/project-skills/` (`.agents/skills/`), and each importable Claude v2 plugin stages to its own isolated `$STAGING/plugins/<name>/` bundle (auto-shortening names to `<= 20` chars when MCPs are present so `mcp_<plugin>_<server>_ <= 32` chars). Empty `claude-kit` is suppressed automatically, and secret-bearing MCPs split cleanly into `*-mcp` (`0600` permissions).
3. **Content-Hash Overlap & Two-Pass Path Rewriting** — Default `--symlinks skip-shared` skips identical copies already in `~/.agents/skills` while preserving distinct colliding skills under `claude-<name>` (and preserving unrelated pre-existing `~/.gemini/config/skills/` entries), then rewrites `$HOME`/`${HOME}`/`~`/literal-home `.claude/skills/` and `${CLAUDE_PLUGIN_ROOT}` references across `SKILL.md` and auxiliary `.md`/`.txt` docs without touching code files.
4. **Sandbox-First Rehearsal (`--sandbox <dir>`)** — Uses `HOME=<sandbox>/home` for `agy plugin install/list/uninstall` and `<sandbox>/workspace/.agents/{plugins,skills}/` for live smoke checks. **Zero bytes written to real `~/.gemini/`** until explicit `--live` promotion.
5. **3-Gate Verification (`verify`)** — Runs `agy plugin validate --strict --json`, a built-in blind-spot linter across plugins, standalone skills, and `.agents/` workspaces (19 native tools, zero `grep_search`, root-only `contextProviders`, `agy 1.6.4` `auth.json` strict schema, `UNEXPECTED_DISABLE_MODEL_INVOCATION` & `MASS_DISABLE_MODEL_INVOCATION` guards, stale `.claude/skills/` detection, `<skills>` 40 KB catalog check, 24 KB / 20k-token budgets, zero BOM/symlinks), and a **Zero-Secret Leak Gate**.
6. **SHA-256 Verified Rollback (`rollback`)** — Snapshots prior plugins, standalone/workspace skill directories (verbatim via raw snapshot) and symlinks, config files, and `.git/info/exclude` blocks outside `agy acp`-wiped `plugin_data/` (`#1875`) and restores idempotently with drift protection.

---

## Install

```bash
agy plugin install https://github.com/sipki-tech/antigravity-migrate-kit
```

## Slash Commands & Skills

| Command | Purpose |
|---|---|
| `/migrate-audit` | Read-only compatibility, collision, `<skills>` catalog budget, and secret-location audit |
| `/migrate-claude` | Full 7-stage sandbox-first migration (standalone skills, split v2 plugins, scoped AI subagents, 3-gate verify) |
| `/migrate-dual-harness` | Add `.antigravity-plugin/plugin.json` and `.agents/` while keeping `.claude/` untouched |
| `/migrate-rollback` | Explicit SHA-256 hash-verified rollback (`disable-model-invocation: true`) |

## Quick CLI Usage (Sandbox-First)

```bash
# 1. Read-only audit of ~/.claude (including 40 KB <skills> budget projection)
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs audit

# 2. Stage & test in an isolated sandbox (0 bytes written to ~/.gemini)
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs stage --sandbox .sandbox/test-run --prepare-smoke-workspace
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs verify .sandbox/test-run/staging --json
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs apply .sandbox/test-run/staging --sandbox .sandbox/test-run --apply-cli-settings

# 3. Inspect isolated plugin registry & standalone skills
HOME="$PWD/.sandbox/test-run/home" agy plugin list --json
ls -la .sandbox/test-run/home/.gemini/config/skills/

# 4. Optional layout overrides
#    --skills-target standalone|plugin    (default: standalone)
#    --plugins-target split|merge         (default: split)
#    --symlinks skip-shared|materialize   (default: skip-shared)
#    --slash-only-skills "seo-*"          (opt-in slash-only glob patterns)
#    --allow-skills-budget-overflow       (explicit opt-in if staged <skills> > 40 KB)

# 5. Re-test anytime from scratch
rm -rf .sandbox/test-run

# 6. Promote to real ~/.gemini ONLY when ready
node plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs apply .sandbox/test-run/staging --live --apply-cli-settings
```

## Testing

```bash
npm test
```

All tests execute with `MIGRATE_KIT_TEST_MODE=1` and an in-process write guard that throws immediately on any attempt to write inside real `~/.gemini/` or `~/.claude/`.

## License

MIT — [sipki-tech](https://github.com/sipki-tech)
