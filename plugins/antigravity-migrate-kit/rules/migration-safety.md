---
trigger: model_decision
description: Apply ONLY when auditing, staging, porting, verifying, or rolling back a migration from Claude Code (.claude / ~/.claude.json) to Google Antigravity (~/.gemini/config / .agents / .antigravity-plugin).
---
# Claude-to-Antigravity migration safety invariants

- Never read, print, or copy blocked credential/ephemeral paths: `.credentials.json`, `.credentials.lock`, `daemon/control.key`, `backups/.claude.json.*`, `.heapsnapshot`, `history.jsonl`, or `oauthAccount`.
- Never write literal secrets into staged plugins, checklists, or repositories; extract MCP credentials into per-server `variables[]` and split secret-bearing MCPs into `migrated-claude-mcp` so `migrated-claude-kit` installs enabled immediately.
- Always run sandbox-first (`--sandbox <dir>`) and pass all 3 gates (`agy plugin validate --strict --json`, blind-spot linter, zero-secret leak gate) before any `--live` apply to global `~/.gemini/`.
- Enforce `agy 1.5.18+` runtime invariants: never emit `grep_search`, `model: pro` for frontier agents, `{a,b}` brace globs, `type: "prompt"` hooks, `PreInvocation` `toolCall` injections, `/sse` MCP URLs, `${PLUGIN_ROOT}` in MCP `command`, `${env:...}`, UTF-8 BOMs, or symlinks inside emitted plugins.
- Keep `Stop` hook scripts fail-open (`exit 0` JSON), matching `NO_TOOL_CALL` and guarding continuations with `Boolean(input?.continuationActive || input?.executionNum > 0)`.
- In dual-harness mode, never modify `.claude/`, `.claude-plugin/`, `CLAUDE.md`, or `.mcp.json`.
