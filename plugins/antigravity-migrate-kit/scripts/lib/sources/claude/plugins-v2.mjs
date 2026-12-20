// Claude installed_plugins.json v2 importer (fixes antigravity-cli #1356).
// Inspects installed plugins, flags LSP-only plugins cleanly, and extracts
// portable skill/command/agent/hook/MCP sources from non-LSP Claude plugins.

import fs from "node:fs";
import path from "node:path";
import { readTextUtf8, slugifyKebab } from "../../fs-safe.mjs";
import { parseJsonc } from "../../parsers/jsonc.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

function inspectClaudePluginDirectory(pluginId, installPath, { enabled, scope, version }) {
  const record = {
    id: pluginId,
    name: slugifyKebab(pluginId.split("@")[0]),
    scope: scope || "user",
    version: version || "0.0.0",
    enabled,
    installPath,
    status: "PORTABLE",
    reason: null,
    skillDirs: [],
    commandDirs: [],
    agentDirs: [],
    hookFiles: [],
    mcpServers: [],
  };

  if (!installPath || !fs.existsSync(installPath)) {
    record.status = "MISSING_INSTALL_PATH";
    record.reason = "installPath no longer exists on disk.";
    return record;
  }

  const manifestPath = path.join(installPath, ".claude-plugin/plugin.json");
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    assertPathNotHardBlocked(manifestPath);
    try {
      manifest = parseJsonc(readTextUtf8(manifestPath), manifestPath);
    } catch {
      manifest = null;
    }
  }

  const checkSub = (rel) => {
    const p = path.join(installPath, rel);
    return fs.existsSync(p) ? p : null;
  };

  const targetScope = scope === "project" ? "project" : "global";

  const skillsDir = checkSub("skills");
  if (skillsDir) {
    record.skillDirs.push({ dir: skillsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const commandsDir = checkSub("commands") || checkSub("slash-commands");
  if (commandsDir) {
    record.commandDirs.push({ dir: commandsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const agentsDir = checkSub("agents");
  if (agentsDir) {
    record.agentDirs.push({ dir: agentsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const hooksFile = checkSub("hooks/hooks.json");
  if (hooksFile) {
    record.hookFiles.push({
      filePath: hooksFile,
      baseDir: installPath,
      scope: targetScope,
      groupName: `claude-plugin-${record.name}`,
    });
  }

  const mcpFile = checkSub(".mcp.json");
  if (mcpFile) {
    assertPathNotHardBlocked(mcpFile);
    try {
      const m = parseJsonc(readTextUtf8(mcpFile), mcpFile);
      const servers = m?.mcpServers || m;
      if (servers && typeof servers === "object") {
        for (const [k, v] of Object.entries(servers)) {
          if (v && typeof v === "object") {
            record.mcpServers.push({ name: k, config: v, sourceLabel: `claude-plugin:${pluginId}` });
          }
        }
      }
    } catch {
      // Ignore invalid plugin .mcp.json.
    }
  }

  if (manifest?.mcpServers && typeof manifest.mcpServers === "object") {
    for (const [k, v] of Object.entries(manifest.mcpServers)) {
      if (v && typeof v === "object") {
        record.mcpServers.push({ name: k, config: v, sourceLabel: `claude-plugin:${pluginId}` });
      }
    }
  }

  const hasPortableComponents =
    record.skillDirs.length > 0 ||
    record.commandDirs.length > 0 ||
    record.agentDirs.length > 0 ||
    record.hookFiles.length > 0 ||
    record.mcpServers.length > 0;

  const isLspPlugin =
    /-lsp(?:@|$)/i.test(pluginId) ||
    Boolean(manifest?.lspServers) ||
    (!hasPortableComponents && /lsp/i.test(pluginId));

  if (isLspPlugin && !hasPortableComponents) {
    record.status = "UNSUPPORTED_LSP";
    record.reason = "Claude Code LSP plugin has no Antigravity plugin equivalent; configure native IDE/language server instead.";
  } else if (!enabled) {
    record.status = "DISABLED_PLUGIN";
    record.reason = "Installed in Claude cache but not enabled in settings.json enabledPlugins (pass --include-disabled-plugins to convert).";
  } else if (!hasPortableComponents) {
    record.status = "NO_PORTABLE_COMPONENTS";
    record.reason = "No skills, commands, agents, hooks, or MCP servers found inside plugin directory.";
  }

  return record;
}

export function discoverAndParseClaudePluginsV2(
  discovery,
  { includeDisabledPlugins = false, standaloneClaudePluginDir = null } = {},
) {
  const plugins = [];
  const extraSkillDirs = [];
  const extraCommandDirs = [];
  const extraAgentDirs = [];
  const extraHookFiles = [];
  const extraMcps = [];

  if (standaloneClaudePluginDir) {
    const abs = path.resolve(standaloneClaudePluginDir);
    const rec = inspectClaudePluginDirectory(path.basename(abs), abs, {
      enabled: true,
      scope: "standalone",
      version: "0.0.0",
    });
    plugins.push(rec);
    if (rec.status === "PORTABLE") {
      extraSkillDirs.push(...rec.skillDirs);
      extraCommandDirs.push(...rec.commandDirs);
      extraAgentDirs.push(...rec.agentDirs);
      extraHookFiles.push(...rec.hookFiles);
      extraMcps.push(...rec.mcpServers);
    }
    return { plugins, extraSkillDirs, extraCommandDirs, extraAgentDirs, extraHookFiles, extraMcps };
  }

  if (!discovery.claudeDirExists) {
    return { plugins, extraSkillDirs, extraCommandDirs, extraAgentDirs, extraHookFiles, extraMcps };
  }

  const installedPath = path.join(discovery.claudeDir, "plugins/installed_plugins.json");
  if (!fs.existsSync(installedPath)) {
    return { plugins, extraSkillDirs, extraCommandDirs, extraAgentDirs, extraHookFiles, extraMcps };
  }

  assertPathNotHardBlocked(installedPath);
  const raw = parseJsonc(readTextUtf8(installedPath), installedPath);
  const enabledMap = {
    ...(discovery.globalSettings?.portable?.enabledPlugins || {}),
    ...(discovery.globalLocalSettings?.portable?.enabledPlugins || {}),
    ...(discovery.projectSettings?.portable?.enabledPlugins || {}),
    ...(discovery.projectLocalSettings?.portable?.enabledPlugins || {}),
  };
  const entriesObj = raw?.plugins && typeof raw.plugins === "object" ? raw.plugins : raw;

  for (const [pluginId, entryVal] of Object.entries(entriesObj || {})) {
    if (pluginId === "version") continue;
    const list = (Array.isArray(entryVal) ? entryVal : [entryVal]).filter(
      (x) => x && typeof x === "object",
    );
    if (list.length === 0) continue;
    // Prefer matching projectDir entry if present, else scope === "user", else first valid entry.
    const primary =
      (discovery.projectDir &&
        list.find((e) => e.projectPath && path.resolve(e.projectPath) === path.resolve(discovery.projectDir))) ||
      list.find((e) => e.scope === "user" && e.installPath && fs.existsSync(e.installPath)) ||
      list.find((e) => e.scope === "user") ||
      list[0];

    const enabled = enabledMap[pluginId] === true;
    const rec = inspectClaudePluginDirectory(pluginId, primary.installPath, {
      enabled,
      scope: primary.scope,
      version: primary.version,
    });
    plugins.push(rec);

    const shouldImport =
      rec.status === "PORTABLE" ||
      (rec.status === "DISABLED_PLUGIN" && includeDisabledPlugins);

    if (shouldImport) {
      extraSkillDirs.push(...rec.skillDirs);
      extraCommandDirs.push(...rec.commandDirs);
      extraAgentDirs.push(...rec.agentDirs);
      extraHookFiles.push(...rec.hookFiles);
      extraMcps.push(...rec.mcpServers);
    }
  }

  return { plugins, extraSkillDirs, extraCommandDirs, extraAgentDirs, extraHookFiles, extraMcps };
}
