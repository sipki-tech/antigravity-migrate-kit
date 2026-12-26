import crypto from "node:crypto";
import path from "node:path";
import { DEFAULT_CORE_PLUGIN_NAME, DEFAULT_MCP_PLUGIN_NAME } from "../../constants.mjs";
import { slugifyKebab } from "../../fs-safe.mjs";
import { convertClaudeAgents } from "./agents.mjs";
import { discoverClaudeEnvironment } from "./discover.mjs";
import { convertClaudeHooks } from "./hooks.mjs";
import { convertClaudeMcps, extractMcpSignature } from "./mcp.mjs";
import { convertClaudeAutoMemory } from "./memory.mjs";
import { convertClaudePermissions } from "./permissions.mjs";
import { discoverAndParseClaudePluginsV2 } from "./plugins-v2.mjs";
import { convertClaudeRules } from "./rules.mjs";
import { convertClaudeSkillsAndCommands } from "./skills.mjs";

function shortenKebabWithHash(base, maxLen, hashSeed) {
  if (base.length <= maxLen) return base;
  const hash4 = crypto.createHash("sha256").update(String(hashSeed)).digest("hex").slice(0, 4);
  const headLen = Math.max(1, maxLen - 5);
  const head = base.slice(0, headLen).replace(/-+$/, "") || "p";
  return `${head}-${hash4}`;
}

function allocateUniqueShortKebab(rawKebab, maxLen, seed, used, suffix = "") {
  const firstBase = shortenKebabWithHash(rawKebab, maxLen, seed);
  const first = `${firstBase}${suffix}`;
  if (!used.has(first)) return first;
  for (let attempt = 1; attempt < 1000; attempt += 1) {
    const numbered = `${rawKebab}-${attempt + 1}`;
    const base =
      numbered.length <= maxLen
        ? numbered
        : shortenKebabWithHash(rawKebab, maxLen, `${seed}#${attempt}`);
    const cand = `${base}${suffix}`;
    if (!used.has(cand)) return cand;
  }
  throw new Error(`Unable to allocate unique plugin name for "${rawKebab}".`);
}

export function allocateSplitV2PluginNames(
  importablePlugins,
  { reservedNames = new Set(), existingPlugins = [], splitSecretMcps = true } = {},
) {
  const used = new Set(reservedNames);
  const existingSet = new Set(existingPlugins || []);
  const allocations = [];
  const warnings = [];

  for (const vp of importablePlugins) {
    const rawKebab = slugifyKebab(vp.name || vp.id.split("@")[0], "claude-plugin");
    const hasMcps = Array.isArray(vp.mcpServers) && vp.mcpServers.length > 0;

    let name;
    if (hasMcps) {
      name = allocateUniqueShortKebab(rawKebab, 20, vp.id, used);
    } else {
      let cand = rawKebab;
      let n = 2;
      while (used.has(cand)) {
        cand = `${rawKebab}-${n}`;
        n += 1;
      }
      name = cand;
    }
    used.add(name);

    let mcpName = name;
    if (hasMcps && splitSecretMcps) {
      mcpName = allocateUniqueShortKebab(rawKebab, 16, `${vp.id}:mcp`, used, "-mcp");
      used.add(mcpName);
    }

    if (existingSet.has(name)) {
      warnings.push({
        code: "V2_PLUGIN_NAME_COLLIDES_EXISTING",
        pluginId: vp.id,
        allocatedName: name,
        message: `Split Claude v2 plugin "${vp.id}" allocated name "${name}" already exists in ~/.gemini/config/plugins/.`,
      });
    }
    if (mcpName && mcpName !== name && existingSet.has(mcpName)) {
      warnings.push({
        code: "V2_PLUGIN_NAME_COLLIDES_EXISTING",
        pluginId: vp.id,
        allocatedName: mcpName,
        message: `Split Claude v2 MCP plugin "${vp.id}" allocated name "${mcpName}" already exists in ~/.gemini/config/plugins/.`,
      });
    }

    allocations.push({
      plugin: vp,
      name,
      mcpName,
      shortenedForMcp: hasMcps && name !== rawKebab,
    });
  }

  return { allocations, warnings };
}

function buildMcpInventoryEntries(mcpMap) {
  return Object.entries(mcpMap || {}).map(([name, cfg]) => {
    const sig = extractMcpSignature(cfg);
    return {
      name,
      command: typeof cfg?.command === "string" ? path.basename(cfg.command) : null,
      argsPkg: sig.argsPkg,
      urlHostPath: sig.urlHostPath,
      envKeys: sig.envKeys,
    };
  });
}

export function buildClaudeMigrationIr(opts = {}) {
  const skillsTarget = opts.skillsTarget || "standalone";
  const pluginsTarget = opts.pluginsTarget || "split";
  const symlinksMode = opts.symlinksMode || "skip-shared";
  const slashOnlySkills = Array.isArray(opts.slashOnlySkills) ? opts.slashOnlySkills : [];
  const safeCoreName = slugifyKebab(opts.pluginName || DEFAULT_CORE_PLUGIN_NAME, DEFAULT_CORE_PLUGIN_NAME);
  const safeMcpName = slugifyKebab(opts.mcpPluginName || DEFAULT_MCP_PLUGIN_NAME, DEFAULT_MCP_PLUGIN_NAME);
  const splitSecretMcps = opts.splitSecretMcps !== false;

  const discovery = discoverClaudeEnvironment(opts);

  const pluginsV2 = discoverAndParseClaudePluginsV2(discovery, {
    includeDisabledPlugins: Boolean(opts.includeDisabledPlugins),
    standaloneClaudePluginDir: opts.standaloneClaudePluginDir || null,
  });

  const mergeV2IntoGlobal = pluginsTarget === "merge";

  const rules = convertClaudeRules(discovery, {
    ...opts,
    extraClaudeMdPaths: mergeV2IntoGlobal ? pluginsV2.extraClaudeMdPaths : [],
    extraRuleDirs: mergeV2IntoGlobal ? pluginsV2.extraRuleDirs : [],
  });

  const skillsAndCommands = convertClaudeSkillsAndCommands(discovery, {
    symlinksMode,
    skillsTarget,
    pluginName: safeCoreName,
    maxSkillBytes: opts.maxSkillBytes,
    slashOnlySkills,
    extraSkillDirs: mergeV2IntoGlobal ? pluginsV2.extraSkillDirs : [],
    extraCommandDirs: mergeV2IntoGlobal ? pluginsV2.extraCommandDirs : [],
  });

  const agents = convertClaudeAgents(discovery, {
    sonnetTier: opts.sonnetTier || "inherit",
    synthesizedFromSkills: skillsAndCommands.synthesizedAgents,
    extraAgentDirs: mergeV2IntoGlobal ? pluginsV2.extraAgentDirs : [],
    skillRouteMap: skillsAndCommands.skillRouteMap,
    projectSkillRouteMap: skillsAndCommands.projectSkillRouteMap,
    skillRenameMap: skillsAndCommands.skillRenameMap,
    skillsTarget,
    pluginName: safeCoreName,
    sourceHome: discovery.sourceHome,
  });

  const hooks = convertClaudeHooks(discovery, {
    extraHookFiles: mergeV2IntoGlobal ? pluginsV2.extraHookFiles : [],
  });

  const mcps = convertClaudeMcps(discovery, {
    dedupeMode: opts.mcpDedupe || "auto",
    includeHomeProjectMcps: opts.includeHomeProjectMcps !== false,
    enableLocalBins: Boolean(opts.enableLocalBins),
    pluginName: safeCoreName,
    mcpPluginName: safeMcpName,
    splitSecretMcps,
    extraMcps: mergeV2IntoGlobal ? pluginsV2.extraMcps : [],
  });

  const isolatedPluginBundles = [];
  const splitWarnings = [];

  if (!mergeV2IntoGlobal) {
    const importableV2 = pluginsV2.plugins.filter((p) => p.shouldImport);
    const { allocations, warnings: allocWarnings } = allocateSplitV2PluginNames(importableV2, {
      reservedNames: new Set([safeCoreName, safeMcpName]),
      existingPlugins: discovery.antigravityTarget?.existingPlugins || [],
      splitSecretMcps,
    });
    splitWarnings.push(...allocWarnings);

    const accumulatedExistingMcps = [
      ...(discovery.antigravityTarget?.existingMcps || []),
      ...buildMcpInventoryEntries(mcps.secretFreeGlobal),
      ...buildMcpInventoryEntries(mcps.secretBearingGlobal),
    ];

    for (const alloc of allocations) {
      const vp = alloc.plugin;
      const isoDiscovery = {
        ...discovery,
        claudeDir: vp.installPath,
        claudeDirExists: false,
        claudeJsonExists: false,
        claudeJsonSafe: { mcpServers: {}, projects: {} },
        projectDir: null,
        globalSettings: null,
        globalLocalSettings: null,
        projectSettings: null,
        projectLocalSettings: null,
        projectMcpJson: null,
        antigravityTarget: {
          ...discovery.antigravityTarget,
          existingMcps: accumulatedExistingMcps,
        },
      };

      const vpRules = convertClaudeRules(isoDiscovery, {
        extraClaudeMdPath: vp.claudeMdPath,
        extraRulesDir: vp.rulesDir,
      });

      const vpSkills = convertClaudeSkillsAndCommands(isoDiscovery, {
        symlinksMode,
        skillsTarget: "plugin",
        pluginName: alloc.name,
        maxSkillBytes: opts.maxSkillBytes,
        slashOnlySkills,
        scanSharedAgentsOversize: false,
        initialSkillRouteMap: skillsAndCommands.skillRouteMap,
        extraSkillDirs: vp.skillDirs.map((d) => ({ ...d, scope: "global" })),
        extraCommandDirs: vp.commandDirs.map((d) => ({ ...d, scope: "global" })),
      });

      const vpAgents = convertClaudeAgents(isoDiscovery, {
        sonnetTier: opts.sonnetTier || "inherit",
        synthesizedFromSkills: vpSkills.synthesizedAgents,
        extraAgentDirs: vp.agentDirs.map((d) => ({ ...d, scope: "global" })),
        skillRouteMap: vpSkills.skillRouteMap,
        projectSkillRouteMap: vpSkills.projectSkillRouteMap,
        skillRenameMap: { ...skillsAndCommands.skillRenameMap, ...vpSkills.skillRenameMap },
        skillsTarget: "plugin",
        pluginName: alloc.name,
        sourceHome: discovery.sourceHome,
      });

      const vpHooks = convertClaudeHooks(isoDiscovery, {
        extraHookFiles: vp.hookFiles.map((h) => ({ ...h, scope: "global" })),
      });

      const vpMcps = convertClaudeMcps(isoDiscovery, {
        dedupeMode: opts.mcpDedupe || "auto",
        includeHomeProjectMcps: false,
        enableLocalBins: Boolean(opts.enableLocalBins),
        pluginName: alloc.name,
        mcpPluginName: alloc.mcpName,
        splitSecretMcps,
        extraMcps: vp.mcpServers,
      });

      accumulatedExistingMcps.push(
        ...buildMcpInventoryEntries(vpMcps.secretFreeGlobal),
        ...buildMcpInventoryEntries(vpMcps.secretBearingGlobal),
      );

      mcps.variableChecklist.push(...vpMcps.variableChecklist);
      mcps.renamedServers.push(...vpMcps.renamedServers);
      mcps.skippedDuplicates.push(...vpMcps.skippedDuplicates);
      mcps.unsupported.push(...vpMcps.unsupported);
      Object.assign(mcps.serverNameMap, vpMcps.serverNameMap);

      const bundleWarnings = [
        ...vpRules.warnings,
        ...vpSkills.warnings,
        ...vpAgents.warnings,
        ...vpHooks.warnings,
        ...vpMcps.warnings,
      ];
      splitWarnings.push(...bundleWarnings);

      const bundleAiQueue = [
        ...vpSkills.aiQueue,
        ...vpAgents.aiQueue,
        ...vpHooks.aiQueue,
      ];

      isolatedPluginBundles.push({
        pluginId: vp.id,
        name: alloc.name,
        mcpName: alloc.mcpName,
        shortenedForMcp: alloc.shortenedForMcp,
        manifestMeta: vp.manifestMeta,
        sourcePlugin: vp,
        rules: vpRules,
        skillsAndCommands: vpSkills,
        agents: vpAgents,
        hooks: vpHooks,
        mcps: vpMcps,
        aiQueue: bundleAiQueue,
        warnings: bundleWarnings,
      });
    }
  }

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
    ...isolatedPluginBundles.flatMap((b) =>
      b.aiQueue.map((item) => ({ ...item, bundlePluginName: b.name })),
    ),
  ];

  const allWarnings = [
    ...rules.warnings,
    ...skillsAndCommands.warnings,
    ...agents.warnings,
    ...hooks.warnings,
    ...mcps.warnings,
    ...splitWarnings,
    ...permissions.warnings,
    ...memory.warnings,
  ];

  return {
    source: "claude-code",
    generatedAt: new Date().toISOString(),
    options: {
      skillsTarget,
      pluginsTarget,
      symlinksMode,
      slashOnlySkills,
      memoryMode: opts.memoryMode || "plugin-bundle",
      pluginName: safeCoreName,
      mcpPluginName: safeMcpName,
      splitSecretMcps,
    },
    discovery,
    pluginsV2,
    isolatedPluginBundles,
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
