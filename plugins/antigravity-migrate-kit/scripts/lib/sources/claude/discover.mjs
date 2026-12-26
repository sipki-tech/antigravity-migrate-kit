// Stage 1: Strictly Read-Only Discovery of Claude Code & Target Antigravity metadata.
// Enforces hard-block credential guard and never retains secret values in discovery output.

import fs from "node:fs";
import path from "node:path";
import {
  getRealUserHome,
  measureSkillCatalogEntryBytes,
  readTextUtf8,
  statFollowingSymlink,
} from "../../fs-safe.mjs";
import { splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { parseJsonc } from "../../parsers/jsonc.mjs";
import {
  assertPathNotHardBlocked,
  classifyClaudeTopEntry,
  filterClaudeJsonSafe,
  filterSettingsSafe,
} from "../../security/allowlist.mjs";
import { extractMcpSignature } from "./mcp.mjs";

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
      const sig = extractMcpSignature(cfg);
      return {
        name,
        command: typeof cfg?.command === "string" ? path.basename(cfg.command) : null,
        argsPkg: sig.argsPkg,
        urlHostPath: sig.urlHostPath,
        envKeys: sig.envKeys,
      };
    });
  } catch {
    return [];
  }
}

function readPluginDisabledDefault(pluginDir) {
  const candidates = [
    path.join(pluginDir, ".antigravity-plugin/plugin.json"),
    path.join(pluginDir, ".gemini-plugin/plugin.json"),
    path.join(pluginDir, "plugin.json"),
  ];
  for (const mf of candidates) {
    if (!fs.existsSync(mf)) continue;
    try {
      const parsed = parseJsonc(readTextUtf8(mf), mf);
      return parsed?.disabled === true;
    } catch {
      return false;
    }
  }
  return false;
}

function scanExistingSkillsCatalog(targetGeminiDir, targetHomeDir) {
  const activeByName = new Map();
  const scanDir = (dir, sourceLabel) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const logicalDir = path.join(dir, entry);
      const info = statFollowingSymlink(logicalDir);
      if (!info || !info.stat.isDirectory()) continue;
      const realSkillMd = path.join(info.realPath, "SKILL.md");
      if (!fs.existsSync(realSkillMd)) continue;
      try {
        const parsed = splitFrontmatter(readTextUtf8(realSkillMd));
        if (parsed.data["disable-model-invocation"] === true) continue;
        const name = String(parsed.data.name || entry).trim();
        if (!name || activeByName.has(name)) continue;
        const desc = String(parsed.data.description || "").trim();
        const logicalSkillMd = path.join(logicalDir, "SKILL.md");
        const bytes = measureSkillCatalogEntryBytes(name, logicalSkillMd, desc);
        activeByName.set(name, { name, source: sourceLabel, bytes });
      } catch {
        // Ignore malformed skill during discovery.
      }
    }
  };

  scanDir(path.join(targetGeminiDir, "config/skills"), "~/.gemini/config/skills");
  scanDir(path.join(targetHomeDir, ".agents/skills"), "~/.agents/skills");

  const configPath = path.join(targetGeminiDir, "config/config.json");
  let configPlugins = {};
  if (fs.existsSync(configPath)) {
    try {
      const cfg = parseJsonc(readTextUtf8(configPath), configPath);
      if (cfg?.plugins && typeof cfg.plugins === "object") configPlugins = cfg.plugins;
    } catch {
      // Ignore malformed config.json during discovery.
    }
  }

  const pluginsDir = path.join(targetGeminiDir, "config/plugins");
  if (fs.existsSync(pluginsDir)) {
    let pEntries = [];
    try {
      pEntries = fs.readdirSync(pluginsDir).sort((a, b) => a.localeCompare(b));
    } catch {
      pEntries = [];
    }
    for (const pName of pEntries) {
      if (pName.startsWith(".")) continue;
      const pDir = path.join(pluginsDir, pName);
      const info = statFollowingSymlink(pDir);
      if (!info || !info.stat.isDirectory()) continue;
      const cfgEntry = configPlugins[pName];
      const enabled =
        typeof cfgEntry?.enabled === "boolean"
          ? cfgEntry.enabled
          : !readPluginDisabledDefault(info.realPath);
      if (!enabled) continue;
      scanDir(path.join(pDir, "skills"), `plugin:${pName}`);
    }
  }

  const entries = Array.from(activeByName.values());
  return {
    activeCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    entries,
  };
}

function inspectManagedMigrateKitSkills(targetHomeDir, targetGeminiDir, extraBackupDir = null) {
  const managed = new Set();
  const backupDirs = [
    extraBackupDir ? path.resolve(extraBackupDir) : null,
    path.join(targetHomeDir, ".antigravity-migrate-backups"),
  ].filter(Boolean);

  const expectedSkillsRoot = path.resolve(targetGeminiDir, "config/skills");

  for (const bDir of backupDirs) {
    const latestPath = path.join(bDir, "latest.json");
    if (!fs.existsSync(latestPath)) continue;
    try {
      const latest = parseJsonc(readTextUtf8(latestPath), latestPath);
      const receiptPath = latest?.receiptPath;
      if (!receiptPath || !fs.existsSync(receiptPath)) continue;
      const receipt = parseJsonc(readTextUtf8(receiptPath), receiptPath);
      if (receipt?.rolledBackAt) continue;
      for (const sk of receipt?.skills || []) {
        if (!sk?.name) continue;
        if (
          sk.scope === "standalone" ||
          (sk.dstSkillDir && path.dirname(path.resolve(sk.dstSkillDir)) === expectedSkillsRoot)
        ) {
          managed.add(sk.name);
        }
      }
    } catch {
      // Ignore unreadable backup receipts during discovery.
    }
  }

  return Array.from(managed);
}

function inspectExistingAntigravityState(targetGeminiDir, targetHomeDir, { backupDir = null } = {}) {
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

  const existingSkills = listNames(skillsDir);
  const existingSkillsCatalog = scanExistingSkillsCatalog(targetGeminiDir, targetHomeDir);
  const managedMigrateKitSkills = inspectManagedMigrateKitSkills(
    targetHomeDir,
    targetGeminiDir,
    backupDir,
  );

  return {
    geminiDir: targetGeminiDir,
    existingPlugins: listNames(pluginsDir),
    existingSkills,
    existingGeminiSkills: existingSkills,
    existingGeminiSkillsDir: skillsDir,
    managedMigrateKitSkills,
    existingSkillsCatalog,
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
    { backupDir: opts.backupDir || null },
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
