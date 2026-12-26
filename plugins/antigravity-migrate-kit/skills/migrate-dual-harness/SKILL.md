---
name: migrate-dual-harness
description: >-
  Generate non-destructive Google Antigravity support (.antigravity-plugin/plugin.json
  and .agents/) alongside existing Claude Code files (.claude/, .claude-plugin/,
  CLAUDE.md, .mcp.json) so one repository works natively in both harnesses. Use
  when the user says "/migrate-dual-harness" or asks to make a Claude Code repo
  compatible with Antigravity without breaking Claude. Don't use for global
  ~/.claude migrations (use /migrate-claude) or rollbacks.
---

# migrate-dual-harness — add Antigravity support without touching Claude files

## Goal

Generate `.antigravity-plugin/plugin.json` (for plugin repos) and `.agents/`
artifacts (rules, skills, agents, hooks, MCP config) as real copies inside a
repository while leaving `.claude/`, `.claude-plugin/`, `CLAUDE.md`, and
`.mcp.json` completely untouched.

## Instructions

1. Locate `$KIT/scripts/migrate-cli.mjs`.
2. Run a read-only project audit first:
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" audit --project . --no-global --json
   ```
3. Stage dual-harness outputs into an isolated staging directory first:
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" stage --mode dual-harness --project . --no-global --sandbox "$SANDBOX" --json
   ```
4. If `$SANDBOX/staging/ai-queue.json` lists hook scripts or dynamic skill syntax, invoke `migrate-semantic-porter` on `$SANDBOX/staging/` and show the unified diff.
5. Run dual-harness verification (filters only documented Claude shadow warnings by exact `findings[].file` and `findings[].message`, since `agy plugin validate --json` has no `code` field):
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" verify "$SANDBOX/staging" --dual-harness --json
   ```
6. Rehearse apply into the sandbox first, then apply to the repo only after explicit user confirmation, verifying via `git status --short` that zero `.claude*`, `CLAUDE.md`, or `.mcp.json` files were modified:
   ```bash
   # Sandbox rehearsal (writes into $SANDBOX/project-overlays/dual-harness/):
   node "$KIT/scripts/migrate-cli.mjs" apply "$SANDBOX/staging" --sandbox "$SANDBOX" --dual-harness --json
   # Live repo apply (after user approval):
   node "$KIT/scripts/migrate-cli.mjs" apply "$SANDBOX/staging" --live --dual-harness --json
   ```

## Definition of Done

- `verify --dual-harness` passes with `0` errors and `0` unexpected warnings.
- `git diff` confirms zero modifications to `.claude/`, `.claude-plugin/`, `CLAUDE.md`, and `.mcp.json`.
- Zero literal secrets or symlinks exist under `.agents/` or `.antigravity-plugin/`.

## Constraints

- Never use symlinks between `.claude/` and `.agents/` (`#1462`, `#1831`).
- Never write absolute paths or `../` escapes in workspace JSON manifests (`agy 1.5.2+`).

## Rationalizations

- "I'll symlink `.agents/skills` to `.claude/skills` to avoid duplicating files" -> symlinks break `agy` sandbox writes (`#1831`) and double-fire hooks (`#1462`), and frontmatter schemas diverge (`tools:`, `globs:`, `model:`). Always emit validated real copies.
