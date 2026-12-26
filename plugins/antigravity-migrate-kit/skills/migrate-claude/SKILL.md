---
name: migrate-claude
description: >-
  Execute the full 7-stage sandbox-first migration from Claude Code (~/.claude,
  ~/.claude.json, workspace .claude/) to Google Antigravity (agy 1.5.18-1.6.4+)
  with AST conversion, standalone skills, split v2 plugins, scoped AI semantic
  porting, 3-gate verification, isolated sandbox rehearsal, and SHA-256
  rollback. Use when the user says "/migrate-claude" or asks to migrate their
  Claude setup to Antigravity. Don't use for read-only audits only (use
  /migrate-audit), repo-only dual-harness generation (use
  /migrate-dual-harness), or rollbacks.
---

# migrate-claude — 7-stage sandbox-first Claude Code -> Antigravity migrator

## Goal

Convert a Claude Code environment into validated native Antigravity standalone
skills (`~/.gemini/config/skills/`), split Claude v2 plugins (`plugins/<name>/`),
and optional core bundles (`claude-kit` + `claude-mcp` for `variables[]`
secrets, keeping `mcp_<plugin>_<server>_` tool prefixes `<= 32` chars and
suppressing empty `claude-kit`), rehearse installation in an isolated
`--sandbox` directory first (`0` bytes written to real `~/.gemini/`), and
promote to `--live` only after all 3 verification gates pass and the user
approves.

## Instructions

1. **Resolve CLI path:** locate `$KIT/scripts/migrate-cli.mjs` inside this plugin root.
2. **Stage 1–2 (Read-Only Audit + Data-Driven `ask_question` Wizard):**
   - Run `node "$KIT/scripts/migrate-cli.mjs" audit [--project .] --json` first (silently, read-only) and present a short plain-language summary of what was discovered, including projected `<skills>` catalog bytes vs the 40,000 B cap.
   - If the user explicitly asked for automatic defaults, proceed with the `(Recommended)` choices below into `--sandbox`.
   - Otherwise, call `ask_question` **ONLY for decision branches actually present in the audit JSON**, written in plain user language (never expose raw CLI flag names in the question text), with `(Recommended)` first:
     - **Only if `skills.coreGlobalCount > 0`** (global non-v2-plugin Claude skills found):
       1. `(Recommended)` Install standalone global skills directly in `~/.gemini/config/skills/` (cleanly separated from plugins and individually toggleable) *(default: `--skills-target standalone`)*.
       2. Bundle all global skills inside `claude-kit` *(maps to `--skills-target plugin`)*.
     - **Only if `isolatedPluginBundles.length > 0`** (importable installed Claude v2 plugins found):
       1. `(Recommended)` Keep each Claude plugin as its own Antigravity plugin with preserved metadata *(default: `--plugins-target split`)*.
       2. Merge all Claude plugins into one `claude-kit` bundle *(maps to `--plugins-target merge`)*.
     - **Only if `skills.skipped` includes shared `~/.agents/skills` entries**:
       1. `(Recommended)` Skip skills whose content is already identical in `~/.agents/skills` while preserving distinct colliding skills under `claude-<name>` *(default: `--symlinks skip-shared`)*.
       2. Materialize copies of every shared skill too (adds App 2.0 / IDE coverage where `~/.agents/skills` is not loaded) *(maps to `--symlinks materialize`)*.
     - **Only if `!skills.budget.withinCatalogBudget`** (projected `<skills>` catalog exceeds 40,000 B):
       1. `(Recommended)` Mark bulky suites as slash-only so the active catalog fits inside 40 KB (list the top suite contributors from `skills.budget.topSuiteContributors` so the user can pick patterns) *(maps to `--slash-only-skills <globs>`)*.
       2. Keep all skills model-invocable and explicitly allow the 40 KB catalog overflow *(maps to `--allow-skills-budget-overflow`)*.
     - **Only if `memory.routedCount > 0`** (auto-memory found across projects):
       1. `(Recommended)` Keep project memories inside the plugin (`migrated-memory` archive) — zero files added to your repos, 0 idle tokens, read on demand *(maps to `--memory-mode plugin-bundle`)*.
       2. Also place per-project rules inside each repo (`.agents/rules/`, auto-hidden via `.git/info/exclude` so `git status` stays clean) — auto-triggers per repo like Claude *(maps to `--memory-mode both` + `--apply-project-memory`)*.
       3. Skip project auto-memory *(maps to `--memory-mode off`)*.
     - **Only if `mcps.secretBearingGlobal.length > 0`** (MCP servers with tokens/keys):
       1. `(Recommended)` Split secret-bearing MCPs into `claude-mcp` — rules, agents, and secret-free MCPs activate immediately while secrets wait for `/plugin` Keychain entry *(default)*.
       2. Put everything into one plugin — stays disabled until every variable is filled in `/plugin` *(maps to `--single-plugin`)*.
3. **Stage 3–4 (Deterministic Stage into Isolated Sandbox):** pick an isolated sandbox directory (e.g., `.sandbox/claude-migration` or a temp dir) and run `stage` with the flags mapped from Step 2:
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" stage --sandbox "$SANDBOX" --prepare-smoke-workspace [mapped flags] --json
   ```
   Inspect `$SANDBOX/staging/staging-manifest.json`, `$SANDBOX/staging/ai-queue.json`, `$SANDBOX/staging/migration-report.json`, and `$SANDBOX/staging/MIGRATION_SETUP.md`.
4. **Stage 5 (Scoped AI-Assisted Semantic Porting — ONLY if `ai-queue.json` is non-empty):**
   - Delegate hook scripts (`exit 2`/snake_case -> fail-open `exit 0`/camelCase + `NO_TOOL_CALL` + `isStopContinuation`), skills with `` !`cmd` `` / `$ARGUMENTS` / `$0`, and agent prose tool rewrites to `migrate-semantic-porter` scoped strictly to `$SANDBOX/staging/`.
   - Never add `disable-model-invocation: true` to a skill unless explicitly requested by the user via `--slash-only-skills`.
   - If user/project memory deduplication or curation is queued, delegate to `migrate-memory-curator` scoped strictly to `$SANDBOX/staging/`.
   - Show the user a concise unified diff summary of any AI-edited staged files.
5. **Stage 6 (Independent 3-Gate Verification):** invoke `migrate-verifier` on `$SANDBOX/staging/` (which runs `migrate-cli.mjs verify "$SANDBOX/staging" [--allow-skills-budget-overflow] --json`: `agy plugin validate --strict --json`, blind-spot linter across `plugins/`, `skills/`, and `project-skills/`, and zero-secret leak gate). Do not proceed until verdict is `PASS`.
6. **Stage 7a (Isolated Sandbox Rehearsal):** apply inside `$SANDBOX/home/.gemini/` and confirm both installed plugins (`HOME="$SANDBOX/home" agy plugin list --json`) and installed standalone skills (`$SANDBOX/home/.gemini/config/skills/`):
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" apply "$SANDBOX/staging" --sandbox "$SANDBOX" --apply-cli-settings [--apply-project-memory] [--allow-skills-budget-overflow] --json
   ```
   Present the sandbox verification results and `$SANDBOX/staging/MIGRATION_SETUP.md` to the user.
7. **Stage 7b (Explicit `--live` Promotion — ONLY on explicit user approval):**
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" apply "$SANDBOX/staging" --live --apply-cli-settings [--apply-project-memory] [--allow-skills-budget-overflow] --json
   ```
   Confirm via `agy plugin list`, share the rollback timestamp, and remind the user to fill any `*-mcp` variables in `/plugin`.

## Definition of Done

- `migrate-cli.mjs verify "$SANDBOX/staging" --json` returns `ok: true` with `0` errors, `0` warnings, and `0` leaked secrets.
- Isolated sandbox apply shows the expected plugins via `HOME="$SANDBOX/home" agy plugin list --json` and standalone skills under `$SANDBOX/home/.gemini/config/skills/`.
- Real `~/.gemini/` is modified ONLY if the user explicitly requested `--live`, and a SHA-256 `migration-manifest.json` snapshot exists for `/migrate-rollback`.

## Constraints

- Never ask about options irrelevant to the user's audit output or expose raw CLI flags in user questions.
- Never skip `--sandbox` rehearsal or pass `--live` without explicit user approval.
- Never silently add `disable-model-invocation: true` to a model-invocable skill to fit under the 40 KB `<skills>` cap.
- Never write literal secrets into any file; never modify `~/.claude/` or `~/.claude.json`.
- Never emit symlinks inside generated plugins or standalone skills (`#1275`, `#1462`, `#1554`, `#1831`).

## Rationalizations

- "I'll ask all configuration questions upfront before running `audit`" -> asking about symlinks, catalog overflow, or secret MCPs the user doesn't have wastes turns and leaks CLI flag jargon; always run `audit --json` first and ask only about detected branches in plain language.
- "Everything looked clean in `stage`, so I'll pass `--live` directly" -> `--sandbox` rehearsal takes 2 seconds and catches `agy plugin install`, skill collision, and `settings.json` issues with zero risk to global `~/.gemini/`.
- "I'll add `disable-model-invocation: true` to extra skills so the catalog fits under 40 KB" -> silently disabling auto-triggering breaks user workflows and fails Gate 2 with `UNEXPECTED_DISABLE_MODEL_INVOCATION`; always let the user choose `--slash-only-skills` patterns or `--allow-skills-budget-overflow`.
- "Putting an MCP server with `variables[]` into the main plugin is simpler" -> in `agy 1.4.6+`, any plugin declaring `variables[]` installs disabled (`needs setup`), blocking every migrated rule and agent until secrets are entered. Keep secret-bearing MCPs split by default unless `--single-plugin` was explicitly requested.
