# Changelog

All notable changes to `antigravity-migrate-kit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-26

### Changed
- **Standalone skills & split v2 plugins by default (`migrate-cli.mjs`, `index.mjs`, `plugin-bundle.mjs`, `standalone-skills.mjs`):**
  - `--skills-target` defaults to `"standalone"` (emitting global skills to `$STAGING/skills/` -> `~/.gemini/config/skills/` and project skills to `$STAGING/project-skills/` -> `.agents/skills/`, with `--skills-target plugin` preserved as fallback).
  - `--plugins-target` defaults to `"split"`, converting each importable Claude `installed_plugins.json` v2 plugin into its own isolated Antigravity plugin under `$STAGING/plugins/<name>/` with preserved manifest metadata (auto-shortening names to `<= 20` chars / `<= 16` chars for `<base>-mcp` only when MCP servers exist; `--plugins-target merge` preserved as fallback).
  - `--symlinks` defaults to `"skip-shared"` using normalized `SKILL.md` content comparison against `~/.agents/skills`: identical copies/symlinks are skipped with one aggregated `SHARED_SKILLS_SKIPPED_SUMMARY` warning while distinct colliding skills are preserved via `claude-<name>` disambiguation (`SKILL_RENAMED_SHARED_COLLISION`).
  - Moved staged plugin directories under `$STAGING/plugins/<name>/` and suppressed empty `claude-kit` bundles when no core rules, preferences, bundled skills, memory archive, agents, hooks, or core MCPs exist.
  - Updated `--prepare-smoke-workspace` to mirror both `$STAGING/plugins/*` and `$STAGING/skills/*` into `<smoke>/.agents/{plugins,skills}/`.
- **CI pinning (`.github/workflows/ci.yml`):** bumped `antigravity-meta-plugin-kit` offline `ship --strict --skip-agy` gate to `--branch v0.9.0`.

### Added
- **Standalone skill emitter, atomic apply, and SHA-256 rollback (`standalone-skills.mjs`, `fs-safe.mjs`, `apply.mjs`, `rollback.mjs`):**
  - Added `copyRawDirectorySnapshot` preserving dotfiles, internal symlinks, and POSIX modes verbatim.
  - Extended `apply` (receipt `version: "2"`) and `rollback` to handle standalone and workspace skills atomically: removes newly installed skills, restores snapshotted pre-existing skill directories or symlinks, refuses overwriting non-directory files, and blocks rollback on post-apply SHA-256 drift unless `--force` is passed.
- **Two-pass cross-skill & agent path rewriting (`skills.mjs`, `agents.mjs`, `plugin-bundle.mjs`, `dual-harness.mjs`):**
  - Added `compareSkillMdIdentity`, `rewriteClaudePathVars` (routing `$HOME`, `${HOME}`, `~`, literal source home -> `$HOME`, and `${CLAUDE_PLUGIN_ROOT}` skill references across `standalone`, `plugin`, `shared-agents`, and `project` targets), `rewriteAuxiliarySkillDocs` (atomically rewriting `.md`/`.txt` auxiliary docs while leaving `.py`/`.js`/`.mjs`/`.ts`/`.sh`/`.json` untouched), and agent-body rewriting for both `.claude/skills/<orig>/` and relative `skills/<orig>/` references.
  - Added pre-existing `~/.gemini/config/skills/` collision preservation (`SKILL_COLLIDES_EXISTING_GEMINI_SKILL`), explicit `SKIP_CLAUDE_SYNCED_BUILTIN_CACHE` for `~/.claude/skills/synced`, full `~/.agents/skills/` 24 KB scan (`SHARED_SKILL_OVER_24KB`), and `externalRepoSymlinksMaterialized` tracking.
- **`<skills>` 40 KB catalog budget & `disable-model-invocation` provenance guards (`discover.mjs`, `report.mjs`, `validate-gate.mjs`, `blind-spots.mjs`, `secrets.mjs`):**
  - Measured existing active `<skills>` catalog bytes in `discover.mjs` (`~/.gemini/config/skills/`, `~/.agents/skills/`, enabled plugins via `config.json`), projected total active bytes and top suite contributors in `report.mjs` (`SKILLS_CATALOG_BUDGET_OVERFLOW`), and attached `skillsBudget` + `STAGED_SKILLS_CATALOG_EXCEEDS_40KB` warning to `verify --json` (overridable via `--allow-skills-budget-overflow`).
  - Added `--slash-only-skills <csv-globs>` (matching post-disambiguation `finalName`) for explicit opt-in slash-only skills, `UNEXPECTED_DISABLE_MODEL_INVOCATION` error blocking `apply` if a model-invocable skill gains `disable-model-invocation: true`, `MASS_DISABLE_MODEL_INVOCATION` heuristic warning when verifying targets without `staging-manifest.json`, `SKILL_STALE_CLAUDE_PATH` / `AGENT_STALE_CLAUDE_PATH` detection (exempting historical `migrated-memory` archives), `SKILL_FORBIDDEN_GREP_SEARCH_PROSE` detection, and reduced Gate 3 false positives on shell `$(...)` command substitutions and `accessId:secret` documentation placeholders.
- **`agy 1.6.4` blind-spot alignment (`constants.mjs`, `blind-spots.mjs`):**
  - Tightened `auth.json` validation to `VALID_AUTH_TYPES = {"oauth2", "api_key"}`, `VALID_AUTH_DELIVERIES = {"", "env"}`, and strict rejection of unknown root/provider keys (`bearer`, `basic`, `header`, `file`).
  - Added root-only `contextProviders` validation on `agents/*.md` (`AGENT_CONTEXT_PROVIDERS_ROOT_ONLY` when `mainAgent: false`, `AGENT_INVALID_CONTEXT_PROVIDERS` when non-array).

### Backlog
- Automated migration of Claude Code themes into `agy 1.6.1+` `themes/*.json` format.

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
