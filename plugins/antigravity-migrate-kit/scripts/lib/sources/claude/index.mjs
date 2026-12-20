// Unified Claude Code -> Canonical Migration IR orchestrator.

import { DEFAULT_CORE_PLUGIN_NAME, DEFAULT_MCP_PLUGIN_NAME } from "../../constants.mjs";
import { convertClaudeAgents } from "./agents.mjs";
import { discoverClaudeEnvironment } from "./discover.mjs";
import { convertClaudeHooks } from "./hooks.mjs";
import { convertClaudeMcps } from "./mcp.mjs";
import { convertClaudeAutoMemory } from "./memory.mjs";
import { convertClaudePermissions } from "./permissions.mjs";
import { discoverAndParseClaudePluginsV2 } from "./plugins-v2.mjs";
import { convertClaudeRules } from "./rules.mjs";
import { convertClaudeSkillsAndCommands } from "./skills.mjs";

export function buildClaudeMigrationIr(opts = {}) {
  const discovery = discoverClaudeEnvironment(opts);

  const pluginsV2 = discoverAndParseClaudePluginsV2(discovery, {
    includeDisabledPlugins: Boolean(opts.includeDisabledPlugins),
    standaloneClaudePluginDir: opts.standaloneClaudePluginDir || null,
  });

  const rules = convertClaudeRules(discovery, opts);

  const skillsAndCommands = convertClaudeSkillsAndCommands(discovery, {
    symlinksMode: opts.symlinksMode || "materialize",
    maxSkillBytes: opts.maxSkillBytes,
    extraSkillDirs: pluginsV2.extraSkillDirs,
    extraCommandDirs: pluginsV2.extraCommandDirs,
  });

  const agents = convertClaudeAgents(discovery, {
    sonnetTier: opts.sonnetTier || "inherit",
    synthesizedFromSkills: skillsAndCommands.synthesizedAgents,
    extraAgentDirs: pluginsV2.extraAgentDirs,
  });

  const hooks = convertClaudeHooks(discovery, {
    extraHookFiles: pluginsV2.extraHookFiles,
  });

  const mcps = convertClaudeMcps(discovery, {
    dedupeMode: opts.mcpDedupe || "auto",
    includeHomeProjectMcps: opts.includeHomeProjectMcps !== false,
    enableLocalBins: Boolean(opts.enableLocalBins),
    pluginName: opts.pluginName || DEFAULT_CORE_PLUGIN_NAME,
    mcpPluginName: opts.mcpPluginName || DEFAULT_MCP_PLUGIN_NAME,
    splitSecretMcps: opts.splitSecretMcps !== false,
    extraMcps: pluginsV2.extraMcps,
  });

  const permissions = convertClaudePermissions(discovery, {
    mcpServerNameMap: mcps.serverNameMap,
  });

  const memory = convertClaudeAutoMemory(discovery, {
    memoryMaxAgeDays: opts.memoryMaxAgeDays,
    includeStale: Boolean(opts.includeStaleMemory),
    scanRoots: opts.scanRoots || [],
    fsRoot: opts.fsRoot || "/",
    nowMs: opts.nowMs,
  });

  const aiQueue = [
    ...skillsAndCommands.aiQueue,
    ...agents.aiQueue,
    ...hooks.aiQueue,
    ...memory.aiQueue,
  ];

  const allWarnings = [
    ...rules.warnings,
    ...skillsAndCommands.warnings,
    ...agents.warnings,
    ...hooks.warnings,
    ...mcps.warnings,
    ...permissions.warnings,
    ...memory.warnings,
  ];

  return {
    source: "claude-code",
    generatedAt: new Date().toISOString(),
    discovery,
    pluginsV2,
    rules,
    skillsAndCommands,
    agents,
    hooks,
    mcps,
    permissions,
    memory,
    aiQueue,
    warnings: allWarnings,
  };
}
