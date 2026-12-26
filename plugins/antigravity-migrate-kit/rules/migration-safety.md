---
trigger: model_decision
description: Apply ONLY when auditing, staging, porting, verifying, or rolling back a migration from Claude Code (.claude / ~/.claude.json) to Google Antigravity (~/.gemini/config / .agents / .antigravity-plugin).
---
# Claude-to-Antigravity migration safety invariants

- Never read, print, or copy blocked credential/ephemeral paths: `.credentials.json`, `.credentials.lock`, `.env*` (except `.env.example`/`.sample`/`.template`), `daemon/control.key`, `backups/.claude.json.*`, `.heapsnapshot`, `history.jsonl`, or `oauthAccount`.
- Never write literal secrets into staged plugins, standalone skills, checklists, or repositories; extract MCP credentials into per-server `variables[]` (with `0600` permissions on `mcp_config.json`) and split secret-bearing MCPs into `*-mcp` plugins so non-secret bundles install enabled immediately with `mcp_<plugin>_<server>_` prefixes `<= 32` chars.
- Preserve standalone skills (`~/.gemini/config/skills/`) and split Claude v2 plugins (`plugins/<name>/`) by default; use content-hash comparison with `~/.agents/skills` so identical copies are skipped while distinct colliding skills are renamed (`claude-<name>`) and cross-skill paths are rewritten across `SKILL.md` and auxiliary `.md`/`.txt` docs.
- Never silently add `disable-model-invocation: true` to a model-invocable skill to fit inside Antigravity's 40,000 B `<skills>` catalog cap; require explicit user selection (`--slash-only-skills <globs>`) or explicit opt-in (`--allow-skills-budget-overflow`).
- Always run sandbox-first (`--sandbox <dir>`) and pass all 3 gates (`agy plugin validate --strict --json`, blind-spot linter across plugins and standalone skills, zero-secret leak gate) before any `--live` apply to global `~/.gemini/`.
- Enforce `agy 1.6.4` runtime invariants: never emit `grep_search`, `model: pro` for frontier agents, `contextProviders` on pure subagents (`mainAgent: false`), `{a,b}` brace globs, `type: "prompt"` hooks, `PreInvocation` `toolCall` injections, `/sse` MCP URLs, `${PLUGIN_ROOT}` in MCP `command`, `${env:...}`, invalid `auth.json` keys/types (`oauth2`/`api_key` only) or deliveries (`""`/`env` only), dot/`__pycache__` bundle entries, UTF-8 BOMs, or symlinks inside emitted plugins or skills.
- Keep `Stop` hook scripts fail-open (`exit 0` JSON), matching `NO_TOOL_CALL` and guarding continuations with `Boolean(input?.continuationActive || input?.executionNum > 0)`.
- In dual-harness mode, never modify `.claude/`, `.claude-plugin/`, `CLAUDE.md`, or `.mcp.json`.
