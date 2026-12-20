// Strict 3-class allowlist & hard-block guard for Claude Code files and ~/.claude.json.

import fs from "node:fs";
import path from "node:path";
import {
  CLAUDE_GLOBAL_CONFIG_KEYS,
  CLAUDE_PORTABLE_SETTINGS_KEYS,
  EPHEMERAL_CLAUDE_ENTRIES,
  HARD_BLOCK_BASENAMES,
  HARD_BLOCK_CLAUDE_JSON_KEYS,
  HARD_BLOCK_EXTENSIONS,
  HARD_BLOCK_SETTINGS_KEYS,
} from "../constants.mjs";

const PORTABLE_TOP_ENTRIES = new Set([
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  "rules",
  "skills",
  "agents",
  "commands",
  "workflows",
  "hooks",
  "output-styles",
  "settings.json",
  "settings.local.json",
  "plugins",
  "projects",
  ".mcp.json",
  ".worktreeinclude",
  ".claude-plugin",
]);

export class SecurityBlockError extends Error {
  constructor(message, blockedPath) {
    super(message);
    this.name = "SecurityBlockError";
    this.blockedPath = blockedPath;
  }
}

export function isHardBlockedPath(relOrAbsPath) {
  const raw = String(relOrAbsPath || "").replace(/\\/g, "/");
  const isAbs = raw.startsWith("/") || /^[A-Za-z]:\//.test(raw);
  const segments = raw.split("/").filter(Boolean);
  const base = segments[segments.length - 1] || "";

  if (HARD_BLOCK_BASENAMES.has(base)) return true;
  if (/^\.env(?:\.(?!example$|sample$|template$).+)?$/i.test(base)) return true;
  if (HARD_BLOCK_EXTENSIONS.some((ext) => base.toLowerCase().endsWith(ext))) return true;
  if (/^\.claude\.json\.(backup|corrupted)\./i.test(base)) return true;
  if (/^daemon-auth-/i.test(base)) return true;

  // Match `backups` ONLY when directly under `.claude/backups` or as a relative top-level entry
  // (never blocking user repos that happen to live under e.g. `/Users/alice/backups/my-app`).
  if (!isAbs && segments[0] === "backups") return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i] === ".claude" && segments[i + 1] === "backups") return true;
  }

  if (segments.includes("daemon") && base === "control.key") return true;
  return false;
}

export function assertPathNotHardBlocked(targetPath) {
  if (isHardBlockedPath(targetPath)) {
    throw new SecurityBlockError(
      `HARD BLOCK: Refusing to read credential/policy artifact: ${path.basename(targetPath)}`,
      targetPath,
    );
  }
  // Also resolve symlinks when the path exists so symlinks cannot bypass hard-block.
  try {
    if (targetPath && fs.existsSync(targetPath)) {
      const real = fs.realpathSync(targetPath);
      if (real !== targetPath && isHardBlockedPath(real)) {
        throw new SecurityBlockError(
          `HARD BLOCK: Symlink target points to blocked credential/policy artifact: ${path.basename(real)}`,
          targetPath,
        );
      }
    }
  } catch (err) {
    if (err instanceof SecurityBlockError) throw err;
  }
}

export function classifyClaudeTopEntry(name) {
  if (isHardBlockedPath(name)) return "HARD_BLOCK";
  if (PORTABLE_TOP_ENTRIES.has(name)) return "PORTABLE";
  if (EPHEMERAL_CLAUDE_ENTRIES.has(name) || /^daemon-auth-/.test(name)) return "EPHEMERAL";
  return "UNKNOWN";
}

export function filterClaudeJsonSafe(rawObj) {
  const obj = rawObj && typeof rawObj === "object" ? rawObj : {};
  const blockedKeysPresent = [];
  const skippedKeys = [];
  const globalConfig = {};

  for (const key of Object.keys(obj)) {
    if (HARD_BLOCK_CLAUDE_JSON_KEYS.has(key) || /^bridgeOauthDead/i.test(key)) {
      blockedKeysPresent.push(key);
    } else if (CLAUDE_GLOBAL_CONFIG_KEYS.has(key)) {
      globalConfig[key] = obj[key];
    } else if (key !== "mcpServers" && key !== "projects") {
      skippedKeys.push(key);
    }
  }

  const projects = {};
  if (obj.projects && typeof obj.projects === "object") {
    for (const [projPath, projCfg] of Object.entries(obj.projects)) {
      if (!projCfg || typeof projCfg !== "object") continue;
      projects[projPath] = {
        mcpServers:
          projCfg.mcpServers && typeof projCfg.mcpServers === "object"
            ? projCfg.mcpServers
            : {},
        allowedTools: Array.isArray(projCfg.allowedTools) ? projCfg.allowedTools : [],
        enabledMcpjsonServers: Array.isArray(projCfg.enabledMcpjsonServers)
          ? projCfg.enabledMcpjsonServers
          : [],
        disabledMcpjsonServers: Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers
          : [],
      };
    }
  }

  return {
    mcpServers:
      obj.mcpServers && typeof obj.mcpServers === "object" ? obj.mcpServers : {},
    projects,
    globalConfig,
    blockedKeysPresent,
    skippedKeyCount: skippedKeys.length,
    totalKeyCount: Object.keys(obj).length,
  };
}

export function filterSettingsSafe(rawObj) {
  const obj = rawObj && typeof rawObj === "object" ? rawObj : {};
  const portable = {};
  const blockedKeys = [];
  const skippedKeys = [];

  for (const [k, v] of Object.entries(obj)) {
    if (HARD_BLOCK_SETTINGS_KEYS.has(k)) {
      blockedKeys.push(k);
    } else if (CLAUDE_PORTABLE_SETTINGS_KEYS.has(k)) {
      portable[k] = v;
    } else {
      skippedKeys.push(k);
    }
  }

  return { portable, blockedKeys, skippedKeys };
}
