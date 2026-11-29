# Changelog

All notable changes to `antigravity-migrate-kit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-28

### Added
- Zero-dependency Node.js (>=20) CLI engine (`migrate-cli.mjs`) implementing the 7-stage Claude Code -> Google Antigravity (`agy 1.5.18+`) migration pipeline: `audit`, `plan`, `stage`, `verify`, `apply`, and `rollback`.
- Sandbox-First isolation (`--sandbox <dir>` / `--target-home <dir>`) using `HOME=<sandbox>/home` for `agy plugin install/list/uninstall`, workspace-scoped `.agents/plugins/` smoke testing, an in-process real-home write guard (`MIGRATE_KIT_TEST_MODE=1`), and explicit `--live` promotion.
- Strict allowlist + hard-block credential guard and Shannon-entropy/prefix secret redactor extracting MCP secrets into per-server `variables[]` (splitting `migrated-claude-kit` and `migrated-claude-mcp` by default so secret-free skills/agents activate immediately).
- Zero-dependency JSONC/BOM, YAML frontmatter (nested `metadata.*`, inline `#` comments, `>-`/`|`), and fence-aware Markdown parsers with lossless >19.5 KB skill splitting into `references/*.md` and safe `@path` -> `@[label](path)` rewriting.
- Full converters for rules (`{a,b}` brace expansion -> CSV `globs:`, 20k-token budget tracking), skills & commands (`disable-model-invocation: true`, `user-invocable: false` -> `disable-slash-command: true`), subagents (19 native tools, `Grep`/`Glob` -> `run_command` + `sandbox`, `model` tier safety, 6 reserved names), hooks (6 command events, fail-open exit 0 JSON, `NO_TOOL_CALL` + `isStopContinuation`), MCP (fuzzy dedupe, strip `type`, `/sse` -> `mcp-remote`), permissions (CLI settings + fail-open `PreToolUse` guard), auto-memory (3-pass `<encoded-cwd>` resolver + `metadata.type` routing), and `installed_plugins.json` v2 (solving `antigravity-cli #1356` and classifying unsupported LSP plugins).
- Dual-harness emitter (`.antigravity-plugin/plugin.json` + `.agents/` without touching `.claude*`), 3-gate validator (`agy plugin validate --strict --json`, blind-spot linter, zero-secret leak gate), and SHA-256 hash-verified rollback.
- Native Antigravity plugin payload: 4 skills (`migrate-audit`, `migrate-claude`, `migrate-dual-harness`, `migrate-rollback`), 3 isolated subagents (`migrate-semantic-porter`, `migrate-memory-curator`, `migrate-verifier`), and 1 conditional safety rule (`rules/migration-safety.md`).
