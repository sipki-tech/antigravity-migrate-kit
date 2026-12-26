---
name: migrate-audit
description: >-
  Run a read-only compatibility, collision, budget, and secret-location audit
  of a Claude Code setup (~/.claude, ~/.claude.json, and/or project .claude/)
  for Google Antigravity (agy 1.5.18-1.6.4+). Use when the user says
  "/migrate-audit", "audit my .claude", or wants an inventory before migrating.
  Don't use for applying changes, generating dual-harness files, or rolling
  back migrations.
---

# migrate-audit — read-only Claude Code -> Antigravity compatibility audit

## Goal

Inspect a user's Claude Code configuration strictly via allowlist (zero writes,
zero secret reads) and produce an actionable compatibility scorecard covering
rules, standalone vs plugin skills, content-hash overlaps with `~/.agents/skills`,
projected `<skills>` 40 KB catalog budget, commands, agents, hooks, MCP servers,
permissions, auto-memory, and split `installed_plugins.json` v2 plugins.

## Instructions

1. Locate `migrate-cli.mjs` inside this plugin's `scripts/` directory (`$KIT/scripts/migrate-cli.mjs`, typically `~/.gemini/config/plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs` or `<workspace>/.agents/plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs`).
2. Run the read-only audit command (never writes to `~/.gemini/` or `~/.claude/`):
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" audit [--project .] [--skills-target standalone|plugin] [--plugins-target split|merge] [--symlinks skip-shared|materialize] [--memory-max-age-days 180] [--json]
   ```
3. Summarize the audit findings clearly in a concise scorecard:
   - **Portable items & required transforms:** rules (`@path`, `{a,b}` globs, 20k-token budget), skills (>19.5 KB split candidates, identical vs distinct `~/.agents/skills` overlaps and `claude-<name>` disambiguations, projected `<skills>` catalog bytes vs 40,000 B cap + top suite contributors), commands -> slash-only skills, agents (CSV `tools:`, `Grep`/`Glob`, `WebFetch`, `model:` tiers, `mcp__*`), hooks, MCP servers (auto-dedupe matches + `variables[]` secret extraction), permissions (CLI vs `PreToolUse` guard), auto-memory (`metadata.type` counts + resolved/unresolved `<encoded-cwd>`), and `installed_plugins.json` v2 plugins (split target names, MCP prefix shortening, and unsupported LSP plugins).
   - **Hard-blocked paths skipped** (names/classes only, never contents).
   - **AI-assisted queue preview** (files needing semantic porting).
4. Recommend `/migrate-claude` (sandbox-first) or `/migrate-dual-harness` as the next step.

## Definition of Done

- `migrate-cli.mjs audit` exits `0` with zero modifications to `~/.claude/`, `~/.gemini/`, or the workspace.
- Every category shows exact counts, `<skills>` catalog budget projection, blockers, and recommended migration actions.

## Constraints

- Strictly read-only: never modify files or install plugins during `/migrate-audit`.
- Never open, print, or echo `.credentials.json`, `daemon/control.key`, `backups/`, `oauthAccount`, or any token/API key value.

## Rationalizations

- "I'll quickly `cat ~/.claude.json` myself instead of calling `migrate-cli.mjs audit`" -> `~/.claude.json` embeds `oauthAccount` and raw MCP Authorization headers; always use `migrate-cli.mjs audit`, which strips/redacts before returning metadata.
- "I'll skip checking `~/.gemini/config/mcp_config.json` and `~/.agents/skills` collisions" -> without collision detection, duplicated MCP servers bloat tool schemas and distinct skills with matching names can shadow each other.
