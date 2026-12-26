---
name: migrate-rollback
description: >-
  Roll back a previous antigravity-migrate-kit apply (sandbox or live) using its
  SHA-256 migration-manifest.json snapshot. Use ONLY when the user explicitly
  invokes /migrate-rollback. Don't use automatically or during audits.
disable-model-invocation: true
---

# migrate-rollback — SHA-256 hash-verified migration rollback

## Goal

Safely and idempotently undo a previous `migrate-cli.mjs apply` by verifying
recorded SHA-256 hashes, uninstalling newly created migrated plugins, removing
or restoring standalone and workspace skills (including verbatim snapshots of
pre-existing skill directories and symlinks), restoring snapshotted
configuration files, and removing any `.git/info/exclude` entries added during
migration.

## Instructions

1. Locate `$KIT/scripts/migrate-cli.mjs`.
2. Preview the rollback first using `--dry-run` (pass `--sandbox <dir>` for sandbox rollbacks or `--live` for global `~/.gemini/` rollbacks):
   ```bash
   node "$KIT/scripts/migrate-cli.mjs" rollback latest [--sandbox "$SANDBOX" | --live] --dry-run --json
   ```
3. Show the user the exact list of plugins to uninstall, standalone/workspace skills to remove or restore, files to restore, and any SHA-256 drift warnings (if the user manually edited migrated plugins, skills, or files after apply, warn clearly and require explicit confirmation before `--force`).
4. On confirmation, execute the rollback without `--dry-run` and verify `agy plugin list` (or `HOME="$SANDBOX/home" agy plugin list` for sandbox rollbacks) and `~/.gemini/config/skills/` reflect the restored state.

## Definition of Done

- Dry-run preview reviewed before mutation.
- Rollback completes with exit `0` and hash verification passed (or explicit `--force`).
- Re-running rollback is idempotent (`already rolled back`).

## Constraints

- Never auto-invoke without explicit `/migrate-rollback`.
- Never pass `--force` without explicit user consent after displaying drifted file paths.

## Rationalizations

- "Rollback is safe, I'll skip `--dry-run`" -> if the user edited a migrated skill, rule, or agent post-apply, `--dry-run` surfaces SHA-256 drift before overwriting their edits.
