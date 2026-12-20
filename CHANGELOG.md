# Changelog

All notable changes to `antigravity-migrate-kit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-20

### Changed
- **Short default plugin names (`claude-kit` / `claude-mcp`):** shortened defaults from 19-char `migrated-claude-kit` / `migrated-claude-mcp` to 10-char `claude-kit` / `claude-mcp`, leaving 16 chars for MCP server names under `agy 1.5.25–1.6.1`'s strict 32-char `mcp_<plugin>_<server>_` prefix cap (fixes `lifecycle-apply-rollback.test.mjs` on `agy 1.6.x`).
- **Deterministic MCP server auto-shortening (`normalizeAndShortenMcpName`):** sanitizes server names to `[A-Za-z0-9_-]`, shortens names exceeding `26 - pluginName.length` with a deterministic 4-char SHA-256 suffix (`<head>-<hash4>`), records `renamedServers` in `migration-report.json` and `MIGRATION_SETUP.md`, and propagates `serverNameMap` to `permissions.mjs` and `variableChecklist`.
- **CI pinning:** pinned `antigravity-meta-plugin-kit` offline `ship --strict --skip-agy` gate to `--branch v0.8.0`.

### Added
- **Gate 2 `agy 1.5.25–1.6.1` blind-spot checks (`blind-spots.mjs`, `validate-gate.mjs`):** MCP `mcp_<plugin>_<server>_` charset and 32/64-char prefix validation, dot/`__pycache__` Marketplace bundle-drop warnings, `mcp_config.json` `0600` permission warnings when `headers`/`env` are configured, `themes/*.json` validation, `auth.json` `additionalAllowedUnauthenticatedHTTPHosts` / HTTPS OAuth2 validation, and root `dual-harness/AGENTS.md` checks.
- **Two-level `migrated-memory` index (`memory-router.mjs`):** automatically switches to a compact root `references/INDEX.md` table + per-project `references/<slug>/INDEX.md` whenever a flat index exceeds 24 KB; caps and sanitizes staged project memory rules at `<= 24 KB`.
- **Strict CLI enum validation (`migrate-cli.mjs`):** rejects invalid values for `--mode`, `--symlinks`, `--mcp-dedupe`, `--memory-mode`, and `--sonnet-tier`.

### Fixed
- **Security & filesystem safety (`allowlist.mjs`, `fs-safe.mjs`, `secrets.mjs`, `apply.mjs`, `rollback.mjs`):**
  - Hard-blocked `.env*` (except `.env.example`/`.sample`/`.template`) and excluded `ms-playwright`, `playwright-browsers`, `*.app`, `*.framework`, `*.xcframework`, `*.dSYM`, `.gitignore`, and `.links` during materialization; added `skipDotEntries: true` for skills while preserving `.antigravity-plugin`/`.gemini-plugin` on plugin roots; deduplicated internal symlink fan-out; preserved owner-only `0600` modes (and wrote emitted `mcp_config.json` with `0600`).
  - Switched `apply`/`rollback` file snapshots and restores to binary `Buffer` + `preMode` preservation, scoped `--dual-harness` cleanly on `--mode both` (verifying every applied manifest), and added git worktree `.git` file `commondir/info/exclude` support.
  - Hardened `permission-guard.mjs` (`hook-templates.mjs`, `permissions.mjs`): routed eager `mcp_*` tool names to `"mcp"`, matched plugin-namespaced and renamed servers, normalized `path.posix.normalize()` + `cwd` traversal (`./sub/../.env`), and restricted `exact-domain` strictly to web/fetch/browser/MCP tools.
  - Hardened Gate 3 (`secrets.mjs`): expanded `*_TOKEN`/`*_SECRET` and `.env`/shell/YAML assignment detection (without JS `process.env.*` false positives), replaced silent `> 2 MB` skip with binary head probe + 512 KB chunked scanning, preserved pre-existing `mcp.variables[]`, avoided variable-name collisions (`_2`/`_3`), scanned `command` for `${env:...}`, and warned on `cwd` variables (`MCP_ENV_IN_CWD_UNSUPPORTED`).
- **Converters & parsers (`skills.mjs`, `mcp.mjs`, `discover.mjs`, `agents.mjs`, `hooks.mjs`, `rules.mjs`, `memory.mjs`, `plugins-v2.mjs`, `frontmatter.mjs`, `markdown.mjs`, `sandbox.mjs`):**
  - Fixed `${CLAUDE_PLUGIN_ROOT}/(.claude/)?skills/<name>/` self-skill path rewriting, non-symlink `~/.agents/skills` overlap skipping + `> 24 KB` warning + `co-loaded` wording, and synthesized `-worker` only on `context: fork` with `preloadSkills`.
  - Shared `extractMcpSignature` across `mcp.mjs` and `discover.mjs`, fixed `${PLUGIN_ROOT}` `sh -c` shell-injection quoting, and removed unsupported `oauth` blocks on `/sse -> mcp-remote` conversions (`MCP_SSE_OAUTH_DROPPED`).
  - Mapped scoped agent tools (`Bash(...)`, `Read(...)`, `Edit(...)`, `Write(...)`, `WebFetch(...)`) with constraint notes instead of dropping; combined `h.command` + shell-escaped `h.args` and rewrote all scripts in hook commands; wrapped multi-branch matcher replacements in `(?:...)`.
  - Followed symlinks via `statFollowingSymlink` across rules, skills, commands, agents, and auto-memory; loaded both root `CLAUDE.md` and `.claude/CLAUDE.md`; guarded workspace `@include` against `~/`/`../`/`/` (`agy 1.5.32+`); respected `projectLocalSettings.enabledPlugins` and preserved `scope: "project"` in `plugins-v2.mjs` with `assertPathNotHardBlocked` on `.mcp.json`.
  - Fixed empty frontmatter `---\n---` before horizontal rules, quoted YAML scalars starting with `- `/`? `/`---`, added H3 core-section splitting and strict `<= maxBytes` guarantee in `splitOversizedMarkdown`, cleaned stale stage directories with deduped `ai-queue.json`, and stopped read-only `verify` from creating `<sandbox>/home`.

### Backlog
- Automated migration of Claude Code themes into `agy 1.6.1+` `themes/*.json` format.

## [0.1.0] - 2026-11-28

### Added
- Zero-dependency Node.js (>=20) CLI engine (`migrate-cli.mjs`) implementing the 7-stage Claude Code -> Google Antigravity (`agy 1.5.18+`) migration pipeline: `audit`, `plan`, `stage`, `verify`, `apply`, and `rollback`.
- Sandbox-First isolation (`--sandbox <dir>` / `--target-home <dir>`) using `HOME=<sandbox>/home` for `agy plugin install/list/uninstall`, workspace-scoped `.agents/plugins/` smoke testing, an in-process real-home write guard (`MIGRATE_KIT_TEST_MODE=1`), and explicit `--live` promotion.
- Strict allowlist + hard-block credential guard and Shannon-entropy/prefix secret redactor extracting MCP secrets into per-server `variables[]` (splitting `migrated-claude-kit` and `migrated-claude-mcp` by default so secret-free skills/agents activate immediately).
- Zero-dependency JSONC/BOM, YAML frontmatter (nested `metadata.*`, inline `#` comments, `>-`/`|`), and fence-aware Markdown parsers with lossless >19.5 KB skill splitting into `references/*.md` and safe `@path` -> `@[label](path)` rewriting.
- Full converters for rules (`{a,b}` brace expansion -> CSV `globs:`, 20k-token budget tracking), skills & commands (`disable-model-invocation: true`, `user-invocable: false` -> `disable-slash-command: true`), subagents (19 native tools, `Grep`/`Glob` -> `run_command` + `sandbox`, `model` tier safety, 6 reserved names), hooks (6 command events, fail-open exit 0 JSON, `NO_TOOL_CALL` + `isStopContinuation`), MCP (fuzzy dedupe, strip `type`, `/sse` -> `mcp-remote`), permissions (CLI settings + fail-open `PreToolUse` guard), auto-memory (3-pass `<encoded-cwd>` resolver + `metadata.type` routing), and `installed_plugins.json` v2 (solving `antigravity-cli #1356` and classifying unsupported LSP plugins).
- Dual-harness emitter (`.antigravity-plugin/plugin.json` + `.agents/` without touching `.claude*`), 3-gate validator (`agy plugin validate --strict --json`, blind-spot linter, zero-secret leak gate), and SHA-256 hash-verified rollback.
- Native Antigravity plugin payload: 4 skills (`migrate-audit`, `migrate-claude`, `migrate-dual-harness`, `migrate-rollback`), 3 isolated subagents (`migrate-semantic-porter`, `migrate-memory-curator`, `migrate-verifier`), and 1 conditional safety rule (`rules/migration-safety.md`).
