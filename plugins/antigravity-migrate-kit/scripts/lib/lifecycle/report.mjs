import path from "node:path";
import { DEFAULT_CORE_PLUGIN_NAME, LIMITS } from "../constants.mjs";
import { measureSkillCatalogEntryBytes } from "../fs-safe.mjs";

function deriveSkillSuiteName(skill) {
  if (skill.origin && skill.origin.startsWith("claude-plugin:")) {
    return skill.origin.replace(/^claude-plugin:/, "").split("@")[0];
  }
  const clean = String(skill.originalName || skill.name || "").replace(/^claude-/, "");
  const firstSeg = clean.split("-")[0];
  return firstSeg || "misc";
}

function computeSkillsCatalogBudget(ir) {
  const existingCatalog = ir.discovery.antigravityTarget?.existingSkillsCatalog || {
    activeCount: 0,
    totalBytes: 0,
    entries: [],
  };
  const existingByName = new Map(existingCatalog.entries.map((e) => [e.name, e.bytes]));

  const homeBase = ir.discovery.antigravityTarget?.geminiDir
    ? path.dirname(ir.discovery.antigravityTarget.geminiDir)
    : ir.discovery.sourceHome || "/Users/user";
  const corePluginName = ir.options?.pluginName || DEFAULT_CORE_PLUGIN_NAME;
  const skillsTarget = ir.options?.skillsTarget || "standalone";

  const stagedEntries = [];
  const pushSkillEntry = (sk, projectedPath) => {
    if (sk.frontmatter?.["disable-model-invocation"] === true) return;
    const bytes = measureSkillCatalogEntryBytes(
      sk.name,
      projectedPath,
      sk.frontmatter?.description || "",
    );
    stagedEntries.push({
      name: sk.name,
      suite: deriveSkillSuiteName(sk),
      bytes,
    });
  };

  for (const sk of ir.skillsAndCommands.skills) {
    let projectedPath;
    if (sk.scope === "project") {
      projectedPath = `.agents/skills/${sk.name}/SKILL.md`;
    } else if (skillsTarget === "plugin") {
      projectedPath = path.join(homeBase, ".gemini/config/plugins", corePluginName, "skills", sk.name, "SKILL.md");
    } else {
      projectedPath = path.join(homeBase, ".gemini/config/skills", sk.name, "SKILL.md");
    }
    pushSkillEntry(sk, projectedPath);
  }

  for (const bundle of ir.isolatedPluginBundles || []) {
    for (const sk of bundle.skillsAndCommands?.skills || []) {
      const projectedPath = path.join(
        homeBase,
        ".gemini/config/plugins",
        bundle.name,
        "skills",
        sk.name,
        "SKILL.md",
      );
      pushSkillEntry(sk, projectedPath);
    }
  }

  const memoryMode = ir.options?.memoryMode || "plugin-bundle";
  const emitsMemorySkill = memoryMode === "plugin-bundle" || memoryMode === "both";
  if (emitsMemorySkill && (ir.memory?.routedEntries?.length || 0) > 0) {
    const memPath = path.join(
      homeBase,
      ".gemini/config/plugins",
      corePluginName,
      "skills/migrated-memory/SKILL.md",
    );
    stagedEntries.push({
      name: "migrated-memory",
      suite: "migrated-memory",
      bytes: measureSkillCatalogEntryBytes(
        "migrated-memory",
        memPath,
        "Look up migrated Claude Code auto-memory notes (feedback, active project context, external references) archived by repository.",
      ),
    });
  }

  let stagedActiveBytes = 0;
  let replacedExistingBytes = 0;
  const suiteTotals = new Map();

  for (const e of stagedEntries) {
    stagedActiveBytes += e.bytes;
    if (existingByName.has(e.name)) {
      replacedExistingBytes += existingByName.get(e.name);
      existingByName.delete(e.name);
    }
    const prev = suiteTotals.get(e.suite) || { suite: e.suite, count: 0, bytes: 0 };
    prev.count += 1;
    prev.bytes += e.bytes;
    suiteTotals.set(e.suite, prev);
  }

  const existingActiveBytes = existingCatalog.totalBytes || 0;
  const projectedTotalActiveBytes = Math.max(
    stagedActiveBytes,
    existingActiveBytes - replacedExistingBytes + stagedActiveBytes,
  );
  const topSuiteContributors = Array.from(suiteTotals.values())
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5);

  return {
    existingActiveCount: existingCatalog.activeCount || 0,
    existingActiveBytes,
    stagedActiveCount: stagedEntries.length,
    stagedActiveBytes,
    projectedTotalActiveBytes,
    maxCatalogBytes: LIMITS.MAX_SKILLS_CATALOG_BYTES,
    warnCatalogBytes: LIMITS.WARN_SKILLS_CATALOG_BYTES,
    withinCatalogBudget: projectedTotalActiveBytes <= LIMITS.MAX_SKILLS_CATALOG_BYTES,
    topSuiteContributors,
  };
}

export function buildAuditSummaryObject(ir) {
  const bundles = ir.isolatedPluginBundles || [];
  const bundleSkills = bundles.flatMap((b) => b.skillsAndCommands?.skills || []);
  const bundleAgents = bundles.flatMap((b) => b.agents?.agents || []);
  const bundleGlobalRules = bundles.flatMap((b) => b.rules?.globalRules || []);

  const allSkills = [...ir.skillsAndCommands.skills, ...bundleSkills];
  const allAgents = [...ir.agents.agents, ...bundleAgents];

  const coreGlobalSkills = ir.skillsAndCommands.skills.filter((s) => s.scope === "global");
  const globalSkills = allSkills.filter((s) => s.scope === "global");
  const projectSkills = allSkills.filter((s) => s.scope === "project");
  const splitSkills = allSkills.filter((s) => s.wasSplit);
  const symlinkSkills = allSkills.filter((s) => s.isSymlink);

  const mergedRenamed = { ...(ir.skillsAndCommands.skillRenameMap || {}) };
  for (const b of bundles) {
    Object.assign(mergedRenamed, b.skillsAndCommands?.skillRenameMap || {});
  }
  const mergedSkipped = [
    ...(ir.skillsAndCommands.skipped || []),
    ...bundles.flatMap((b) => b.skillsAndCommands?.skipped || []),
  ];
  const mergedExternalSymlinks = [
    ...(ir.skillsAndCommands.externalRepoSymlinksMaterialized || []),
    ...bundles.flatMap((b) => b.skillsAndCommands?.externalRepoSymlinksMaterialized || []),
  ];

  const skillsBudget = computeSkillsCatalogBudget(ir);
  const warnings = [...ir.warnings];
  if (!skillsBudget.withinCatalogBudget) {
    warnings.push({
      code: "SKILLS_CATALOG_BUDGET_OVERFLOW",
      projectedTotalActiveBytes: skillsBudget.projectedTotalActiveBytes,
      maxCatalogBytes: skillsBudget.maxCatalogBytes,
      message: `Projected active <skills> catalog (${skillsBudget.projectedTotalActiveBytes} B) exceeds Antigravity's ${skillsBudget.maxCatalogBytes} B cap; consider --slash-only-skills <globs> for bulky suites.`,
    });
  }

  const bundleSecretFreeMcps = bundles.flatMap((b) => Object.keys(b.mcps?.secretFreeGlobal || {}));
  const bundleSecretBearingMcps = bundles.flatMap((b) => Object.keys(b.mcps?.secretBearingGlobal || {}));

  return {
    generatedAt: ir.generatedAt,
    options: ir.options || {
      skillsTarget: "standalone",
      pluginsTarget: "split",
      symlinksMode: "skip-shared",
    },
    source: {
      claudeDir: ir.discovery.claudeDir,
      claudeDirExists: ir.discovery.claudeDirExists,
      claudeJsonExists: ir.discovery.claudeJsonExists,
      projectDir: ir.discovery.projectDir,
      claudeJsonTotalKeys: ir.discovery.claudeJsonSafe?.totalKeyCount || 0,
      claudeJsonBlockedKeys: ir.discovery.claudeJsonSafe?.blockedKeysPresent || [],
      claudeJsonSkippedKeys: ir.discovery.claudeJsonSafe?.skippedKeyCount || 0,
      topEntries: {
        portable: ir.discovery.classification.portable.map((e) => e.name),
        ephemeralCount: ir.discovery.classification.ephemeral.length,
        hardBlocked: ir.discovery.classification.hardBlocked.map((e) => e.name),
        unknown: ir.discovery.classification.unknown.map((e) => e.name),
      },
      managedPolicyWarnings: ir.discovery.managedPolicyWarnings,
    },
    rules: {
      globalCount: ir.rules.globalRules.length + bundleGlobalRules.length,
      projectCount: ir.rules.projectRules.length,
      alwaysOnTokens: ir.rules.alwaysOnTokens,
      withinSafeBudget: ir.rules.withinSafeBudget,
    },
    skills: {
      coreGlobalCount: coreGlobalSkills.length,
      globalCount: globalSkills.length,
      projectCount: projectSkills.length,
      splitFor24KbCap: splitSkills.map((s) => ({
        name: s.name,
        originalBytes: s.originalBodyBytes,
        finalBytes: s.finalBodyBytes,
        references: s.generatedReferences.length,
      })),
      materializedSymlinks: symlinkSkills.length,
      externalRepoSymlinksMaterialized: mergedExternalSymlinks,
      renamed: mergedRenamed,
      skipped: mergedSkipped,
      synthesizedForkAgents: [
        ...ir.skillsAndCommands.synthesizedAgents,
        ...bundles.flatMap((b) => b.skillsAndCommands?.synthesizedAgents || []),
      ].map((a) => a.name),
      budget: skillsBudget,
    },
    agents: {
      total: allAgents.length,
      globalCount: allAgents.filter((a) => a.scope === "global").length,
      projectCount: allAgents.filter((a) => a.scope === "project").length,
      items: allAgents.map((a) => ({
        name: a.name,
        originalModel: a.originalModel,
        mappedModel: a.mappedModel,
        policy: a.frontmatter.commandExecutionPolicy,
        tools: a.frontmatter.tools,
        findings: a.findings,
      })),
    },
    hooks: {
      hasGlobalHooks:
        Boolean(ir.hooks.globalHooksJson) || bundles.some((b) => Boolean(b.hooks?.globalHooksJson)),
      hasProjectHooks: Boolean(ir.hooks.projectHooksJson),
      scriptsToCopy:
        ir.hooks.scriptsToCopy.length +
        bundles.reduce((sum, b) => sum + (b.hooks?.scriptsToCopy?.length || 0), 0),
      unsupported: [
        ...ir.hooks.unsupported,
        ...bundles.flatMap((b) => b.hooks?.unsupported || []),
      ],
    },
    mcps: {
      secretFreeGlobal: [...Object.keys(ir.mcps.secretFreeGlobal), ...bundleSecretFreeMcps],
      secretBearingGlobal: [...Object.keys(ir.mcps.secretBearingGlobal), ...bundleSecretBearingMcps],
      renamedServers: ir.mcps.renamedServers || [],
      skippedDuplicates: ir.mcps.skippedDuplicates,
      projectScopedCount: ir.mcps.projectMcps.length,
      projectScoped: ir.mcps.projectMcps.map((p) => ({
        projectPath: p.projectPath,
        servers: Object.keys(p.mcpConfig.mcpServers),
      })),
      unsupported: ir.mcps.unsupported,
      variableChecklist: ir.mcps.variableChecklist,
    },
    permissions: {
      hasCliPatch: ir.permissions.hasCliPatch,
      cliPatch: ir.permissions.cliSettingsPatch,
      globalHookGuards: ir.permissions.globalHookGuards.length,
      projectHookGuards: ir.permissions.projectHookGuards.length,
      nonSecretEnvVars: ir.permissions.nonSecretEnvVars,
      cliSettingsIsSymlink: ir.discovery.antigravityTarget.cliSettingsIsSymlink,
    },
    memory: {
      stats: ir.memory.stats,
      userPreferencesDeduped: ir.memory.userPreferencesRule?.dedupedCount || 0,
      routedCount: ir.memory.routedEntries.length,
      staleCount: ir.memory.staleEntries.length,
      orphanIndexRefs: ir.memory.orphanIndexRefs.length,
    },
    claudePluginsV2: ir.pluginsV2.plugins.map((p) => ({
      id: p.id,
      scope: p.scope,
      enabled: p.enabled,
      status: p.status,
      shouldImport: Boolean(p.shouldImport),
      reason: p.reason,
    })),
    isolatedPluginBundles: bundles.map((b) => ({
      pluginId: b.pluginId,
      name: b.name,
      mcpName: b.mcpName,
      shortenedForMcp: Boolean(b.shortenedForMcp),
      skillCount: b.skillsAndCommands?.skills?.length || 0,
      agentCount: b.agents?.agents?.length || 0,
      mcpCount:
        Object.keys(b.mcps?.secretFreeGlobal || {}).length +
        Object.keys(b.mcps?.secretBearingGlobal || {}).length,
    })),
    aiQueueCount: ir.aiQueue.length,
    warningCount: warnings.length,
    warnings,
  };
}

export function formatAuditMarkdown(summary) {
  const sb = summary.skills.budget;
  const lines = [
    "# Claude Code -> Google Antigravity Compatibility Audit",
    "",
    `- **Generated:** ${summary.generatedAt}`,
    `- **Claude Source:** \`${summary.source.claudeDir}\` (exists: ${summary.source.claudeDirExists})`,
    `- **Target Layout:** skills=\`${summary.options?.skillsTarget || "standalone"}\`, plugins=\`${summary.options?.pluginsTarget || "split"}\`, symlinks=\`${summary.options?.symlinksMode || "skip-shared"}\``,
    `- **Hard-Blocked Credential Paths Skipped (Never Read):** ${summary.source.topEntries.hardBlocked.length ? summary.source.topEntries.hardBlocked.map((n) => `\`${n}\``).join(", ") : "none"}`,
    `- **\`~/.claude.json\` Filtered:** ${summary.source.claudeJsonTotalKeys} total keys -> ${summary.source.claudeJsonBlockedKeys.length} blocked (${summary.source.claudeJsonBlockedKeys.join(", ") || "none"}), ${summary.source.claudeJsonSkippedKeys} cache/telemetry keys ignored`,
    "",
    "## Executive Scorecard",
    "",
    "| Category | Count / Status | Key Findings |",
    "|---|---|---|",
    `| **Rules** | ${summary.rules.globalCount} global, ${summary.rules.projectCount} project | ${summary.rules.alwaysOnTokens} est. always-on tokens (safe <= 14,000) |`,
    `| **Skills & Commands** | ${summary.skills.globalCount} global, ${summary.skills.projectCount} project | ${summary.skills.splitFor24KbCap.length} split for 24 KB cap; ${summary.skills.materializedSymlinks} symlinks materialized; catalog ${sb.projectedTotalActiveBytes}/${sb.maxCatalogBytes} B (${sb.withinCatalogBudget ? "OK" : "OVERFLOW"}) |`,
    `| **Subagents** | ${summary.agents.total} total | All converted to 19 native tools + 4 model tiers (0 \`grep_search\`) |`,
    `| **Hooks** | ${summary.hooks.hasGlobalHooks || summary.hooks.hasProjectHooks ? "Present" : "None"} | ${summary.hooks.unsupported.length} unsupported events |`,
    `| **MCP Servers** | ${summary.mcps.secretFreeGlobal.length} immediate + ${summary.mcps.secretBearingGlobal.length} secret-split | ${summary.mcps.skippedDuplicates.length} auto-deduped; ${summary.mcps.variableChecklist.length} \`variables[]\` to set in \`/plugin\` |`,
    `| **Permissions** | ${summary.permissions.hasCliPatch ? "CLI patch ready" : "None"} | ${summary.permissions.globalHookGuards + summary.permissions.projectHookGuards} rules routed to fail-open \`PreToolUse\` guard |`,
    `| **Auto-Memory** | ${summary.memory.stats.topicFilesTotal} topics across ${summary.memory.stats.memoryDirsFound} dirs | Pass1: ${summary.memory.stats.resolvedPass1}, Pass2: ${summary.memory.stats.resolvedPass2}, Unresolved: ${summary.memory.stats.unresolvedDirs}; ${summary.memory.routedCount} active, ${summary.memory.staleCount} stale |`,
    `| **Claude Plugins v2** | ${summary.claudePluginsV2.length} installed | ${summary.isolatedPluginBundles.length} split plugin(s); ${summary.claudePluginsV2.filter((p) => p.status === "UNSUPPORTED_LSP").length} LSP (unsupported); ${summary.claudePluginsV2.filter((p) => p.status === "DISABLED_PLUGIN").length} disabled |`,
    `| **AI Semantic Queue** | ${summary.aiQueueCount} item(s) | Scoped files needing \`migrate-semantic-porter\` / \`migrate-memory-curator\` |`,
    "",
  ];

  if (!sb.withinCatalogBudget) {
    lines.push("## `<skills>` Catalog Budget Warning");
    lines.push("");
    lines.push(
      `- Projected total active skills catalog: **${sb.projectedTotalActiveBytes} B** (existing ${sb.existingActiveBytes} B + staged ${sb.stagedActiveBytes} B) exceeds **${sb.maxCatalogBytes} B**.`,
    );
    if (sb.topSuiteContributors.length > 0) {
      lines.push(
        `- Top staged suites: ${sb.topSuiteContributors.map((c) => `\`${c.suite}\` (${c.count} skills, ${c.bytes} B)`).join(", ")}.`,
      );
    }
    lines.push("");
  }

  if (summary.skills.splitFor24KbCap.length > 0) {
    lines.push("## Oversized Skills Losslessly Split (< 19.5 KB)");
    lines.push("");
    for (const s of summary.skills.splitFor24KbCap) {
      lines.push(`- \`${s.name}\`: ${s.originalBytes} B -> ${s.finalBytes} B (+ ${s.references} files in \`references/\`)`);
    }
    lines.push("");
  }

  if (summary.mcps.skippedDuplicates.length > 0) {
    lines.push("## Auto-Deduplicated MCP Servers");
    lines.push("");
    for (const d of summary.mcps.skippedDuplicates) {
      lines.push(`- \`${d.name}\` matched existing \`${d.matchedExisting}\` (${d.reason})`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
