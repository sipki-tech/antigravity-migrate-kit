// Audit & Migration Report Formatter (strictly secret-free).

export function buildAuditSummaryObject(ir) {
  const globalSkills = ir.skillsAndCommands.skills.filter((s) => s.scope === "global");
  const projectSkills = ir.skillsAndCommands.skills.filter((s) => s.scope === "project");
  const splitSkills = ir.skillsAndCommands.skills.filter((s) => s.wasSplit);
  const symlinkSkills = ir.skillsAndCommands.skills.filter((s) => s.isSymlink);

  return {
    generatedAt: ir.generatedAt,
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
      globalCount: ir.rules.globalRules.length,
      projectCount: ir.rules.projectRules.length,
      alwaysOnTokens: ir.rules.alwaysOnTokens,
      withinSafeBudget: ir.rules.withinSafeBudget,
    },
    skills: {
      globalCount: globalSkills.length,
      projectCount: projectSkills.length,
      splitFor24KbCap: splitSkills.map((s) => ({
        name: s.name,
        originalBytes: s.originalBodyBytes,
        finalBytes: s.finalBodyBytes,
        references: s.generatedReferences.length,
      })),
      materializedSymlinks: symlinkSkills.length,
      skipped: ir.skillsAndCommands.skipped,
      synthesizedForkAgents: ir.skillsAndCommands.synthesizedAgents.map((a) => a.name),
    },
    agents: {
      total: ir.agents.agents.length,
      globalCount: ir.agents.agents.filter((a) => a.scope === "global").length,
      projectCount: ir.agents.agents.filter((a) => a.scope === "project").length,
      items: ir.agents.agents.map((a) => ({
        name: a.name,
        originalModel: a.originalModel,
        mappedModel: a.mappedModel,
        policy: a.frontmatter.commandExecutionPolicy,
        tools: a.frontmatter.tools,
        findings: a.findings,
      })),
    },
    hooks: {
      hasGlobalHooks: Boolean(ir.hooks.globalHooksJson),
      hasProjectHooks: Boolean(ir.hooks.projectHooksJson),
      scriptsToCopy: ir.hooks.scriptsToCopy.length,
      unsupported: ir.hooks.unsupported,
    },
    mcps: {
      secretFreeGlobal: Object.keys(ir.mcps.secretFreeGlobal),
      secretBearingGlobal: Object.keys(ir.mcps.secretBearingGlobal),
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
      reason: p.reason,
    })),
    aiQueueCount: ir.aiQueue.length,
    warningCount: ir.warnings.length,
    warnings: ir.warnings,
  };
}

export function formatAuditMarkdown(summary) {
  const lines = [
    "# Claude Code -> Google Antigravity Compatibility Audit",
    "",
    `- **Generated:** ${summary.generatedAt}`,
    `- **Claude Source:** \`${summary.source.claudeDir}\` (exists: ${summary.source.claudeDirExists})`,
    `- **Hard-Blocked Credential Paths Skipped (Never Read):** ${summary.source.topEntries.hardBlocked.length ? summary.source.topEntries.hardBlocked.map((n) => `\`${n}\``).join(", ") : "none"}`,
    `- **\`~/.claude.json\` Filtered:** ${summary.source.claudeJsonTotalKeys} total keys -> ${summary.source.claudeJsonBlockedKeys.length} blocked (${summary.source.claudeJsonBlockedKeys.join(", ") || "none"}), ${summary.source.claudeJsonSkippedKeys} cache/telemetry keys ignored`,
    "",
    "## Executive Scorecard",
    "",
    "| Category | Count / Status | Key Findings |",
    "|---|---|---|",
    `| **Rules** | ${summary.rules.globalCount} global, ${summary.rules.projectCount} project | ${summary.rules.alwaysOnTokens} est. always-on tokens (safe <= 14,000) |`,
    `| **Skills & Commands** | ${summary.skills.globalCount} global, ${summary.skills.projectCount} project | ${summary.skills.splitFor24KbCap.length} split for 24 KB cap; ${summary.skills.materializedSymlinks} symlinks materialized |`,
    `| **Subagents** | ${summary.agents.total} total | All converted to 19 native tools + 4 model tiers (0 \`grep_search\`) |`,
    `| **Hooks** | ${summary.hooks.hasGlobalHooks || summary.hooks.hasProjectHooks ? "Present" : "None"} | ${summary.hooks.unsupported.length} unsupported events |`,
    `| **MCP Servers** | ${summary.mcps.secretFreeGlobal.length} immediate + ${summary.mcps.secretBearingGlobal.length} secret-split | ${summary.mcps.skippedDuplicates.length} auto-deduped; ${summary.mcps.variableChecklist.length} \`variables[]\` to set in \`/plugin\` |`,
    `| **Permissions** | ${summary.permissions.hasCliPatch ? "CLI patch ready" : "None"} | ${summary.permissions.globalHookGuards + summary.permissions.projectHookGuards} rules routed to fail-open \`PreToolUse\` guard |`,
    `| **Auto-Memory** | ${summary.memory.stats.topicFilesTotal} topics across ${summary.memory.stats.memoryDirsFound} dirs | Pass1: ${summary.memory.stats.resolvedPass1}, Pass2: ${summary.memory.stats.resolvedPass2}, Unresolved: ${summary.memory.stats.unresolvedDirs}; ${summary.memory.routedCount} active, ${summary.memory.staleCount} stale |`,
    `| **Claude Plugins v2** | ${summary.claudePluginsV2.length} installed | ${summary.claudePluginsV2.filter((p) => p.status === "UNSUPPORTED_LSP").length} LSP (unsupported), ${summary.claudePluginsV2.filter((p) => p.status === "DISABLED_PLUGIN").length} disabled |`,
    `| **AI Semantic Queue** | ${summary.aiQueueCount} item(s) | Scoped files needing \`migrate-semantic-porter\` / \`migrate-memory-curator\` |`,
    "",
  ];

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
