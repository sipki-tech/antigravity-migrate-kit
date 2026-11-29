// Stage 1: Strictly Read-Only Discovery of Claude Code & Target Antigravity metadata.
// Enforces hard-block credential guard and never retains secret values in discovery output.

import fs from "node:fs";
import path from "node:path";
import { getRealUserHome, readTextUtf8 } from "../../fs-safe.mjs";
import { parseJsonc } from "../../parsers/jsonc.mjs";
import {
  assertPathNotHardBlocked,
  classifyClaudeTopEntry,
  filterClaudeJsonSafe,
  filterSettingsSafe,
} from "../../security/allowlist.mjs";

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  assertPathNotHardBlocked(filePath);
  const raw = readTextUtf8(filePath);
  return parseJsonc(raw, filePath);
}

/**
 * Inspects existing ~/.gemini/config/mcp_config.json ONLY for server names,
 * URLs (host+path without query/creds), command/package names, and env key names
 * for collision detection — NEVER retains values or headers.
 */
function inspectExistingAntigravityMcps(geminiDir) {
  const mcpPath = path.join(geminiDir, "config/mcp_config.json");
  if (!fs.existsSync(mcpPath)) return [];
  try {
    const parsed = parseJsonc(readTextUtf8(mcpPath), mcpPath);
    const servers = parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
    return Object.entries(servers).map(([name, cfg]) => {
      let urlHostPath = null;
      const rawUrl = cfg?.url || cfg?.serverUrl;
      if (typeof rawUrl === "string") {
        try {
          const u = new URL(rawUrl);
          urlHostPath = `${u.hostname}${u.pathname}`.toLowerCase().replace(/\/+$/, "");
        } catch {
          urlHostPath = null;
        }
      }
      const envKeys = cfg?.env && typeof cfg.env === "object" ? Object.keys(cfg.env) : [];
      const argsPkg = Array.isArray(cfg?.args)
        ? cfg.args.find((a) => typeof a === "string" && !a.startsWith("-") && a.length > 2) || null
        : null;
      return {
        name,
        command: typeof cfg?.command === "string" ? path.basename(cfg.command) : null,
        argsPkg,
        urlHostPath,
        envKeys,
      };
    });
  } catch {
    return [];
  }
}

function inspectExistingAntigravityState(targetGeminiDir, targetHomeDir) {
  const pluginsDir = path.join(targetGeminiDir, "config/plugins");
  const skillsDir = path.join(targetGeminiDir, "config/skills");
  const agentsDir = path.join(targetGeminiDir, "config/agents");
  const sharedAgentsSkillsDir = path.join(targetHomeDir, ".agents/skills");
  const cliSettingsPath = path.join(targetGeminiDir, "antigravity-cli/settings.json");

  const listNames = (dir) => {
    if (!fs.existsSync(dir)) return [];
    try {
      return fs.readdirSync(dir).filter((n) => !n.startsWith("."));
    } catch {
      return [];
    }
  };

  let trustedWorkspaces = [];
  let existingCliPermissions = { allow: [], ask: [], deny: [] };
  let cliSettingsIsSymlink = false;
  if (fs.existsSync(cliSettingsPath)) {
    try {
      cliSettingsIsSymlink = fs.lstatSync(cliSettingsPath).isSymbolicLink();
      const s = parseJsonc(readTextUtf8(cliSettingsPath), cliSettingsPath);
      if (Array.isArray(s?.trustedWorkspaces)) trustedWorkspaces = s.trustedWorkspaces;
      if (s?.permissions && typeof s.permissions === "object") {
        existingCliPermissions = {
          allow: Array.isArray(s.permissions.allow) ? s.permissions.allow : [],
          ask: Array.isArray(s.permissions.ask) ? s.permissions.ask : [],
          deny: Array.isArray(s.permissions.deny) ? s.permissions.deny : [],
        };
      }
    } catch {
      // Ignore malformed settings during discovery.
    }
  }

  return {
    geminiDir: targetGeminiDir,
    existingPlugins: listNames(pluginsDir),
    existingSkills: listNames(skillsDir),
    existingAgents: listNames(agentsDir).map((n) => n.replace(/\.md$/, "")),
    sharedAgentsSkills: listNames(sharedAgentsSkillsDir),
    sharedAgentsSkillsDir,
    existingMcps: inspectExistingAntigravityMcps(targetGeminiDir),
    trustedWorkspaces,
    existingCliPermissions,
    cliSettingsIsSymlink,
  };
}

export function discoverClaudeEnvironment(opts = {}) {
  const realHome = opts.sourceHome ? path.resolve(opts.sourceHome) : getRealUserHome();
  const envConfigDir = opts.sourceDir
    ? path.resolve(opts.sourceDir)
    : process.env.CLAUDE_CONFIG_DIR && !opts.sourceHome
      ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
      : path.join(realHome, ".claude");

  const claudeJsonPath = opts.claudeJson
    ? path.resolve(opts.claudeJson)
    : process.env.CLAUDE_CONFIG_DIR && !opts.sourceHome && !opts.sourceDir
      ? path.join(envConfigDir, ".claude.json")
      : path.join(realHome, ".claude.json");

  const includeGlobal = opts.noGlobal !== true;
  const projectDir = opts.projectDir ? path.resolve(opts.projectDir) : null;

  const targetHomeForCollision = opts.collisionGeminiDir
    ? path.dirname(path.resolve(opts.collisionGeminiDir))
    : opts.sourceHome
      ? path.resolve(opts.sourceHome)
      : realHome;
  const targetGeminiForCollision = opts.collisionGeminiDir
    ? path.resolve(opts.collisionGeminiDir)
    : path.join(targetHomeForCollision, ".gemini");

  const antigravityTarget = inspectExistingAntigravityState(
    targetGeminiForCollision,
    targetHomeForCollision,
  );

  const inventory = {
    sourceHome: realHome,
    claudeDir: envConfigDir,
    claudeJsonPath,
    projectDir,
    includeGlobal,
    claudeDirExists: includeGlobal && fs.existsSync(envConfigDir),
    claudeJsonExists: includeGlobal && fs.existsSync(claudeJsonPath),
    classification: {
      portable: [],
      ephemeral: [],
      hardBlocked: [],
      unknown: [],
    },
    claudeJsonSafe: null,
    globalSettings: null,
    globalLocalSettings: null,
    projectSettings: null,
    projectLocalSettings: null,
    projectMcpJson: null,
    managedPolicyWarnings: [],
    antigravityTarget,
  };

  // Detect OS-level Managed Claude settings ONLY when inspecting the real host (not isolated sourceHome tests).
  if (!opts.sourceHome) {
    const managedCandidates = [
      "/Library/Application Support/ClaudeCode/managed-settings.json",
      "/etc/claude-code/managed-settings.json",
    ];
    for (const mp of managedCandidates) {
      if (fs.existsSync(mp)) {
        inventory.managedPolicyWarnings.push(
          `Corporate Managed Claude policy detected at ${mp} (not migrated; verify org compliance in Antigravity).`,
        );
      }
    }
  }

  if (inventory.claudeDirExists) {
    const entries = fs.readdirSync(envConfigDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const cls = classifyClaudeTopEntry(entry.name);
      const item = {
        name: entry.name,
        kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : "file",
      };
      if (cls === "HARD_BLOCK") inventory.classification.hardBlocked.push(item);
      else if (cls === "PORTABLE") inventory.classification.portable.push(item);
      else if (cls === "EPHEMERAL") inventory.classification.ephemeral.push(item);
      else inventory.classification.unknown.push(item);
    }

    const settingsRaw = readJsonFileSafe(path.join(envConfigDir, "settings.json"));
    if (settingsRaw) inventory.globalSettings = filterSettingsSafe(settingsRaw);

    const localSettingsRaw = readJsonFileSafe(path.join(envConfigDir, "settings.local.json"));
    if (localSettingsRaw) inventory.globalLocalSettings = filterSettingsSafe(localSettingsRaw);
  }

  if (inventory.claudeJsonExists) {
    const rawClaudeJson = readJsonFileSafe(claudeJsonPath);
    inventory.claudeJsonSafe = filterClaudeJsonSafe(rawClaudeJson);
  } else {
    inventory.claudeJsonSafe = filterClaudeJsonSafe({});
  }

  if (projectDir && fs.existsSync(projectDir)) {
    const projSettingsRaw = readJsonFileSafe(path.join(projectDir, ".claude/settings.json"));
    if (projSettingsRaw) inventory.projectSettings = filterSettingsSafe(projSettingsRaw);

    const projLocalRaw = readJsonFileSafe(path.join(projectDir, ".claude/settings.local.json"));
    if (projLocalRaw) inventory.projectLocalSettings = filterSettingsSafe(projLocalRaw);

    const projMcpRaw = readJsonFileSafe(path.join(projectDir, ".mcp.json"));
    if (projMcpRaw) inventory.projectMcpJson = projMcpRaw;
  }

  return inventory;
}
