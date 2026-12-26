import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CORE_PLUGIN_NAME,
  DEFAULT_MCP_PLUGIN_NAME,
  PLUGIN_VERSION,
} from "../constants.mjs";
import {
  ensureDirSafe,
  removePathSafe,
  safeCopyDirectoryMaterialized,
  slugifyKebab,
  writeJsonAtomic,
  writeTextAtomic,
} from "../fs-safe.mjs";
import { rewriteAuxiliarySkillDocs } from "../sources/claude/skills.mjs";
import {
  buildFailOpenIoHelperSource,
  buildPermissionGuardScriptSource,
  mergePermissionGuardIntoHooksJson,
} from "./hook-templates.mjs";
import { emitMemoryArchiveIntoPlugin, stageProjectMemoryPatches } from "./memory-router.mjs";
import { emitStandaloneSkills } from "./standalone-skills.mjs";

function buildMigratedLogoSvg(accent = "#38BDF8") {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Migrated Claude Bundle">
  <rect x="24" y="24" width="208" height="208" rx="44" fill="#0F172A" stroke="#334155" stroke-width="4"/>
  <circle cx="96" cy="128" r="36" fill="none" stroke="#F59E0B" stroke-width="10"/>
  <path d="M126 128 H172 M158 114 L174 128 L158 142" fill="none" stroke="${accent}" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;
}

function buildSkillProvenanceEntry(sk, relDirPrefix) {
  return {
    name: sk.name,
    originalName: sk.originalName || sk.name,
    kind: sk.kind,
    scope: sk.scope,
    relDir: `${relDirPrefix}/skills/${sk.name}`,
    sourceHadDisableModelInvocation: Boolean(sk.sourceHadDisableModelInvocation),
    explicitSlashOnly: Boolean(sk.explicitSlashOnly),
    disableModelInvocation: sk.frontmatter?.["disable-model-invocation"] === true,
    description: sk.frontmatter?.description || "",
  };
}

function emitSkillsIntoPluginDir(pluginDir, skillsList, relDirPrefix, copyStats, writePolicy) {
  const skillsMeta = [];
  for (const sk of skillsList) {
    const destSkillDir = path.join(pluginDir, "skills", sk.name);
    ensureDirSafe(destSkillDir, writePolicy);

    if (sk.sourceDir) {
      const st = safeCopyDirectoryMaterialized(sk.sourceDir, destSkillDir, {
        writePolicy,
        skipRelativePaths: new Set(["SKILL.md"]),
        skipDotEntries: true,
      });
      copyStats.copiedSupportFiles += st.copiedFiles;
      copyStats.skippedBrokenSymlinks.push(...st.skippedBrokenSymlinks);
      copyStats.skippedCycles.push(...st.skippedCycles);
      copyStats.skippedHardBlocked.push(...st.skippedHardBlocked);

      if (typeof sk.rewriteAuxiliaryText === "function") {
        const rw = rewriteAuxiliarySkillDocs(destSkillDir, sk.rewriteAuxiliaryText, writePolicy);
        copyStats.rewrittenAuxDocs += rw.rewrittenCount;
      }
    }

    writeTextAtomic(path.join(destSkillDir, "SKILL.md"), sk.skillMdContent, { writePolicy });
    for (const ref of sk.generatedReferences || []) {
      writeTextAtomic(path.join(destSkillDir, "references", ref.fileName), ref.content, {
        writePolicy,
      });
    }

    skillsMeta.push(buildSkillProvenanceEntry(sk, relDirPrefix));
  }
  return skillsMeta;
}

function emitSecretMcpPlugin({
  pluginsRoot,
  pluginName,
  displayName,
  description,
  servers,
  writePolicy,
}) {
  const mcpDir = path.join(pluginsRoot, pluginName);
  ensureDirSafe(mcpDir, writePolicy);
  writeTextAtomic(path.join(mcpDir, "assets/logo.svg"), buildMigratedLogoSvg("#F59E0B"), {
    writePolicy,
  });
  writeJsonAtomic(
    path.join(mcpDir, "mcp_config.json"),
    { mcpServers: servers },
    { mode: 0o600, writePolicy },
  );
  writeJsonAtomic(
    path.join(mcpDir, "plugin.json"),
    {
      name: pluginName,
      displayName,
      version: PLUGIN_VERSION,
      description,
      logo: "assets/logo.svg",
      license: "MIT",
      category: "Developer Tools",
    },
    { writePolicy },
  );
  writeTextAtomic(
    path.join(mcpDir, "README.md"),
    `# ${pluginName}\n\nContains MCP servers requiring user variables. Configure secrets securely via \`/plugin\` -> OS Keychain.\n`,
    { writePolicy },
  );
  return {
    name: pluginName,
    dir: mcpDir,
    role: "secret-bearing MCP servers (variables[] -> /plugin Keychain)",
    startsDisabled: true,
    skills: [],
  };
}

function buildSetupChecklistMarkdown(
  ir,
  emittedPlugins,
  emittedStandaloneSkills,
  emittedWorkspaceSkills,
  { splitSecretMcps },
) {
  const lines = [
    "# Migration Setup Checklist (`MIGRATION_SETUP.md`)",
    "",
    "> **Zero-Secret Guarantee:** This file contains ONLY variable names and locations — never secret values.",
    "",
  ];

  if (emittedPlugins.length > 0) {
    lines.push("## Emitted Antigravity Plugins");
    lines.push("");
    for (const p of emittedPlugins) {
      lines.push(
        `- **\`${p.name}\`** (${p.role}) — ${p.startsDisabled ? "Installs as `needs setup` until variables are entered in `/plugin`" : "Installs **enabled immediately**"}`,
      );
    }
    lines.push("");
  }

  if (emittedStandaloneSkills.length > 0) {
    lines.push("## Emitted Standalone Global Skills (`~/.gemini/config/skills/`)");
    lines.push("");
    for (const s of emittedStandaloneSkills) {
      const renameNote = s.originalName !== s.name ? ` (renamed from \`${s.originalName}\`)` : "";
      const modeNote = s.disableModelInvocation ? " — slash-only" : "";
      lines.push(`- \`${s.name}\`${renameNote}${modeNote}`);
    }
    lines.push("");
  }

  if (emittedWorkspaceSkills.length > 0) {
    lines.push("## Emitted Workspace Skills (`.agents/skills/`)");
    lines.push("");
    for (const s of emittedWorkspaceSkills) {
      lines.push(`- \`${s.name}\`${s.disableModelInvocation ? " — slash-only" : ""}`);
    }
    lines.push("");
  }

  const mergedRenameMap = { ...(ir.skillsAndCommands.skillRenameMap || {}) };
  for (const b of ir.isolatedPluginBundles || []) {
    Object.assign(mergedRenameMap, b.skillsAndCommands?.skillRenameMap || {});
  }
  const renameEntries = Object.entries(mergedRenameMap);
  if (renameEntries.length > 0) {
    lines.push("## Disambiguated Skill Names (Collision Preservation)");
    lines.push("");
    for (const [orig, renamed] of renameEntries) {
      lines.push(`- \`${orig}\` -> \`${renamed}\` (preserved distinct existing skill)`);
    }
    lines.push("");
  }

  if (ir.mcps.variableChecklist.length > 0) {
    const fallbackPluginName = emittedPlugins[0]?.name || DEFAULT_CORE_PLUGIN_NAME;
    lines.push("## Required Secret Variables (Enter via `/plugin` -> OS Keychain)");
    lines.push("");
    lines.push("| Variable Name | Target Plugin | MCP Server | Redacted From |");
    lines.push("|---|---|---|---|");
    for (const item of ir.mcps.variableChecklist) {
      lines.push(
        `| \`${item.variable}\` | \`${item.targetPlugin || fallbackPluginName}\` | \`${item.server}\` | ${item.redactedFields.join(", ") || item.sourceLabel} |`,
      );
    }
    lines.push("");
  }

  if (ir.mcps.renamedServers?.length > 0) {
    lines.push("## Auto-Shortened MCP Server Names (Antigravity 32-Char Prefix Cap)");
    lines.push("");
    lines.push("| Original Name | Renamed Server | Target Plugin | Prefix Length (`<= 32`) |");
    lines.push("|---|---|---|---|");
    for (const r of ir.mcps.renamedServers) {
      lines.push(`| \`${r.original}\` | \`${r.renamed}\` | \`${r.targetPlugin}\` | ${r.prefixLength} |`);
    }
    lines.push("");
  }

  if (ir.mcps.skippedDuplicates.length > 0) {
    lines.push("## Deduplicated MCP Servers (Already Present in `~/.gemini/config/mcp_config.json`)");
    lines.push("");
    for (const d of ir.mcps.skippedDuplicates) {
      lines.push(`- \`${d.name}\` -> skipped (matched existing \`${d.matchedExisting}\` via ${d.reason})`);
    }
    lines.push("");
  }

  const manualDenyAsk = (ir.permissions.untranslatableRules || []).filter(
    (r) => r.bucket === "deny" || r.bucket === "ask",
  );
  if (manualDenyAsk.length > 0) {
    lines.push("## Untranslatable Security Permissions (Manual Review Required)");
    lines.push("");
    for (const r of manualDenyAsk) {
      lines.push(`- **\`${r.bucket.toUpperCase()}\`** \`${r.original}\` (${r.sourceLabel}) — ${r.reason}`);
    }
    lines.push("");
  }

  if (ir.permissions.nonSecretEnvVars.length > 0) {
    lines.push("## Non-Secret Claude `env` Variables to Keep in Your Shell Profile");
    lines.push("");
    for (const ev of ir.permissions.nonSecretEnvVars) {
      lines.push(`- \`${ev.key}\` (from \`${ev.source}\`)`);
    }
    lines.push("");
  }

  const lspPlugins = ir.pluginsV2.plugins.filter((p) => p.status === "UNSUPPORTED_LSP");
  if (lspPlugins.length > 0) {
    lines.push("## Unsupported Claude LSP Plugins (Manual IDE Setup)");
    lines.push("");
    for (const lp of lspPlugins) {
      lines.push(`- \`${lp.id}\` — ${lp.reason}`);
    }
    lines.push("");
  }

  if (ir.hooks.unsupported.length > 0) {
    lines.push("## Unsupported Claude Hooks (Manual Follow-Up)");
    lines.push("");
    for (const h of ir.hooks.unsupported) {
      lines.push(`- \`${h.event}\` (${h.hookType || "event"}) — ${h.reason}`);
    }
    lines.push("");
  }

  if (ir.mcps.projectMcps.length > 0) {
    lines.push("## Project-Scoped MCP Servers Detected in `~/.claude.json`");
    lines.push("");
    for (const pm of ir.mcps.projectMcps) {
      lines.push(
        `- \`${pm.projectPath}\`: ${Object.keys(pm.mcpConfig.mcpServers).map((s) => `\`${s}\``).join(", ")}`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function emitPluginBundle(
  ir,
  {
    stagingDir,
    pluginName = DEFAULT_CORE_PLUGIN_NAME,
    mcpPluginName = DEFAULT_MCP_PLUGIN_NAME,
    splitSecretMcps = true,
    skillsTarget = ir.options?.skillsTarget || "standalone",
    pluginsTarget = ir.options?.pluginsTarget || "split",
    memoryMode = "plugin-bundle",
    projectOverlaysDir = null,
    smokeWorkspace = null,
    prepareSmokeWorkspace = false,
    writePolicy = {},
  },
) {
  const safeCoreName = slugifyKebab(pluginName, DEFAULT_CORE_PLUGIN_NAME);
  const safeMcpName = slugifyKebab(mcpPluginName, DEFAULT_MCP_PLUGIN_NAME);

  ensureDirSafe(stagingDir, writePolicy);
  const pluginsRoot = path.join(stagingDir, "plugins");
  if (fs.existsSync(pluginsRoot)) removePathSafe(pluginsRoot, writePolicy);

  for (const legacyDir of [path.join(stagingDir, safeCoreName), path.join(stagingDir, safeMcpName)]) {
    if (fs.existsSync(legacyDir)) removePathSafe(legacyDir, writePolicy);
  }

  const copyStats = {
    copiedSupportFiles: 0,
    rewrittenAuxDocs: 0,
    skippedBrokenSymlinks: [],
    skippedCycles: [],
    skippedHardBlocked: [],
  };

  const globalSkills = ir.skillsAndCommands.skills.filter((s) => s.scope === "global");
  const projectSkills = ir.skillsAndCommands.skills.filter((s) => s.scope === "project");

  const standaloneEmitted =
    skillsTarget === "standalone"
      ? emitStandaloneSkills(globalSkills, { stagingDir, subDir: "skills", writePolicy })
      : emitStandaloneSkills([], { stagingDir, subDir: "skills", writePolicy });

  const workspaceEmitted =
    skillsTarget === "standalone"
      ? emitStandaloneSkills(projectSkills, { stagingDir, subDir: "project-skills", writePolicy })
      : emitStandaloneSkills([], { stagingDir, subDir: "project-skills", writePolicy });

  for (const st of [standaloneEmitted.copyStats, workspaceEmitted.copyStats]) {
    copyStats.copiedSupportFiles += st.copiedSupportFiles;
    copyStats.rewrittenAuxDocs += st.rewrittenAuxDocs;
    copyStats.skippedBrokenSymlinks.push(...st.skippedBrokenSymlinks);
    copyStats.skippedCycles.push(...st.skippedCycles);
    copyStats.skippedHardBlocked.push(...st.skippedHardBlocked);
  }

  let stagedProjectMemory = { projects: [] };
  if ((memoryMode === "project-excluded" || memoryMode === "both") && projectOverlaysDir) {
    stagedProjectMemory = stageProjectMemoryPatches(projectOverlaysDir, ir.memory, writePolicy);
  }

  const coreBundledSkills = skillsTarget === "plugin" ? globalSkills : [];
  const willEmitMemoryArchive =
    (memoryMode === "plugin-bundle" || memoryMode === "both") &&
    (ir.memory?.routedEntries?.length || 0) > 0;
  const globalAgents = ir.agents.agents.filter((a) => a.scope === "global");
  const hasGlobalHooks =
    Boolean(ir.hooks.globalHooksJson) || ir.permissions.globalHookGuards.length > 0;
  const hasSecretFree = Object.keys(ir.mcps.secretFreeGlobal).length > 0;
  const hasSecretBearing = Object.keys(ir.mcps.secretBearingGlobal).length > 0;
  const hasCoreMcps = hasSecretFree || (!splitSecretMcps && hasSecretBearing);

  const shouldEmitCorePlugin =
    ir.rules.globalRules.length > 0 ||
    Boolean(ir.memory.userPreferencesRule) ||
    coreBundledSkills.length > 0 ||
    willEmitMemoryArchive ||
    globalAgents.length > 0 ||
    hasGlobalHooks ||
    hasCoreMcps;

  const emittedPlugins = [];
  let memoryArchive = { emitted: false, fileCount: 0, projectCount: 0 };

  if (shouldEmitCorePlugin) {
    ensureDirSafe(pluginsRoot, writePolicy);
    const coreDir = path.join(pluginsRoot, safeCoreName);
    ensureDirSafe(coreDir, writePolicy);

    for (const r of ir.rules.globalRules) {
      writeTextAtomic(path.join(coreDir, r.targetRelPath), r.content, { writePolicy });
    }
    if (ir.memory.userPreferencesRule) {
      writeTextAtomic(
        path.join(coreDir, ir.memory.userPreferencesRule.targetRelPath),
        ir.memory.userPreferencesRule.content,
        { writePolicy },
      );
    }

    const coreSkillsMeta = emitSkillsIntoPluginDir(
      coreDir,
      coreBundledSkills,
      `plugins/${safeCoreName}`,
      copyStats,
      writePolicy,
    );

    if (willEmitMemoryArchive) {
      memoryArchive = emitMemoryArchiveIntoPlugin(coreDir, ir.memory, writePolicy);
      if (memoryArchive.emitted) {
        coreSkillsMeta.push({
          name: "migrated-memory",
          originalName: "migrated-memory",
          kind: "skill",
          scope: "global",
          relDir: `plugins/${safeCoreName}/skills/migrated-memory`,
          sourceHadDisableModelInvocation: false,
          explicitSlashOnly: false,
          disableModelInvocation: false,
          description:
            "Look up migrated Claude Code auto-memory notes (feedback, active project context, external references) archived by repository.",
        });
      }
    }

    for (const ag of globalAgents) {
      writeTextAtomic(path.join(coreDir, "agents", `${ag.name}.md`), ag.content, { writePolicy });
    }

    let finalHooksJson = ir.hooks.globalHooksJson ? structuredClone(ir.hooks.globalHooksJson) : null;
    for (const script of ir.hooks.scriptsToCopy.filter((s) => s.scope === "global")) {
      if (fs.existsSync(script.sourcePath)) {
        const buf = fs.readFileSync(script.sourcePath);
        writeTextAtomic(path.join(coreDir, script.targetRelPath), buf.toString("utf8"), {
          mode: 0o755,
          writePolicy,
        });
      }
    }
    if (ir.permissions.globalHookGuards.length > 0) {
      writeTextAtomic(
        path.join(coreDir, "scripts/hook-io.mjs"),
        buildFailOpenIoHelperSource(),
        { mode: 0o644, writePolicy },
      );
      writeTextAtomic(
        path.join(coreDir, "scripts/permission-guard.mjs"),
        buildPermissionGuardScriptSource(ir.permissions.globalHookGuards),
        { mode: 0o755, writePolicy },
      );
      finalHooksJson = mergePermissionGuardIntoHooksJson(finalHooksJson, {
        groupName: "migrated-claude-permission-guard",
        scriptRelPath: "./scripts/permission-guard.mjs",
      });
    }
    if (finalHooksJson && Object.keys(finalHooksJson).length > 0) {
      writeJsonAtomic(path.join(coreDir, "hooks.json"), finalHooksJson, { writePolicy });
    }

    if (splitSecretMcps) {
      if (hasSecretFree) {
        writeJsonAtomic(
          path.join(coreDir, "mcp_config.json"),
          { mcpServers: ir.mcps.secretFreeGlobal },
          { mode: 0o600, writePolicy },
        );
      }
    } else if (hasSecretFree || hasSecretBearing) {
      writeJsonAtomic(
        path.join(coreDir, "mcp_config.json"),
        {
          mcpServers: {
            ...ir.mcps.secretFreeGlobal,
            ...ir.mcps.secretBearingGlobal,
          },
        },
        { mode: 0o600, writePolicy },
      );
    }

    writeTextAtomic(path.join(coreDir, "assets/logo.svg"), buildMigratedLogoSvg("#38BDF8"), {
      writePolicy,
    });
    writeJsonAtomic(
      path.join(coreDir, "plugin.json"),
      {
        name: safeCoreName,
        displayName: "Migrated Claude Kit",
        version: PLUGIN_VERSION,
        description:
          "Migrated Claude Code rules, materialized skills, converted subagents, memory archive, and secret-free MCP servers for Google Antigravity.",
        logo: "assets/logo.svg",
        license: "MIT",
        category: "Developer Tools",
      },
      { writePolicy },
    );
    writeTextAtomic(
      path.join(coreDir, "README.md"),
      `# ${safeCoreName}\n\nGenerated by \`antigravity-migrate-kit\` \`v${PLUGIN_VERSION}\` from local Claude Code configuration.\n`,
      { writePolicy },
    );
    emittedPlugins.push({
      name: safeCoreName,
      dir: coreDir,
      role: "core (rules, agents, hooks, memory archive, secret-free MCPs)",
      startsDisabled: !splitSecretMcps && hasSecretBearing,
      skills: coreSkillsMeta,
    });
  }

  if (splitSecretMcps && hasSecretBearing) {
    ensureDirSafe(pluginsRoot, writePolicy);
    emittedPlugins.push(
      emitSecretMcpPlugin({
        pluginsRoot,
        pluginName: safeMcpName,
        displayName: "Migrated Claude MCP Secrets",
        description:
          "Secret-bearing MCP servers migrated from Claude Code using Antigravity per-server variables[] (configure via /plugin).",
        servers: ir.mcps.secretBearingGlobal,
        writePolicy,
      }),
    );
  }

  for (const bundle of ir.isolatedPluginBundles || []) {
    const bRules = bundle.rules?.globalRules || [];
    const bSkills = bundle.skillsAndCommands?.skills || [];
    const bAgents = bundle.agents?.agents || [];
    const bHooks = bundle.hooks?.globalHooksJson || null;
    const bSecretFree = bundle.mcps?.secretFreeGlobal || {};
    const bSecretBearing = bundle.mcps?.secretBearingGlobal || {};
    const bHasSecretFree = Object.keys(bSecretFree).length > 0;
    const bHasSecretBearing = Object.keys(bSecretBearing).length > 0;
    const bHasCoreMcps = bHasSecretFree || (!splitSecretMcps && bHasSecretBearing);

    const hasMainBundleContent =
      bRules.length > 0 ||
      bSkills.length > 0 ||
      bAgents.length > 0 ||
      Boolean(bHooks) ||
      bHasCoreMcps;

    if (hasMainBundleContent) {
      ensureDirSafe(pluginsRoot, writePolicy);
      const bDir = path.join(pluginsRoot, bundle.name);
      ensureDirSafe(bDir, writePolicy);

      for (const r of bRules) {
        writeTextAtomic(path.join(bDir, r.targetRelPath), r.content, { writePolicy });
      }

      const bSkillsMeta = emitSkillsIntoPluginDir(
        bDir,
        bSkills,
        `plugins/${bundle.name}`,
        copyStats,
        writePolicy,
      );

      for (const ag of bAgents) {
        writeTextAtomic(path.join(bDir, "agents", `${ag.name}.md`), ag.content, { writePolicy });
      }

      for (const script of bundle.hooks?.scriptsToCopy || []) {
        if (fs.existsSync(script.sourcePath)) {
          const buf = fs.readFileSync(script.sourcePath);
          writeTextAtomic(path.join(bDir, script.targetRelPath), buf.toString("utf8"), {
            mode: 0o755,
            writePolicy,
          });
        }
      }
      if (bHooks && Object.keys(bHooks).length > 0) {
        writeJsonAtomic(path.join(bDir, "hooks.json"), bHooks, { writePolicy });
      }

      if (splitSecretMcps) {
        if (bHasSecretFree) {
          writeJsonAtomic(
            path.join(bDir, "mcp_config.json"),
            { mcpServers: bSecretFree },
            { mode: 0o600, writePolicy },
          );
        }
      } else if (bHasSecretFree || bHasSecretBearing) {
        writeJsonAtomic(
          path.join(bDir, "mcp_config.json"),
          { mcpServers: { ...bSecretFree, ...bSecretBearing } },
          { mode: 0o600, writePolicy },
        );
      }

      const meta = bundle.manifestMeta || {};
      const manifestObj = {
        name: bundle.name,
        displayName: meta.displayName || bundle.name,
        version: meta.version || PLUGIN_VERSION,
        description: meta.description || `Migrated from Claude Code plugin "${bundle.pluginId}".`,
        logo: "assets/logo.svg",
        ...(meta.author ? { author: meta.author } : {}),
        ...(meta.homepage ? { homepage: meta.homepage } : {}),
        ...(meta.repository ? { repository: meta.repository } : {}),
        license: meta.license || "MIT",
        ...(meta.keywords ? { keywords: meta.keywords } : {}),
        category: meta.category || "Developer Tools",
      };

      writeTextAtomic(path.join(bDir, "assets/logo.svg"), buildMigratedLogoSvg("#22C55E"), {
        writePolicy,
      });
      writeJsonAtomic(path.join(bDir, "plugin.json"), manifestObj, { writePolicy });
      writeTextAtomic(
        path.join(bDir, "README.md"),
        `# ${bundle.name}\n\nMigrated from Claude Code plugin \`${bundle.pluginId}\` by \`antigravity-migrate-kit\` \`v${PLUGIN_VERSION}\`.\n`,
        { writePolicy },
      );

      emittedPlugins.push({
        name: bundle.name,
        dir: bDir,
        role: `migrated Claude v2 plugin (${bundle.pluginId})`,
        startsDisabled: !splitSecretMcps && bHasSecretBearing,
        skills: bSkillsMeta,
      });
    }

    if (splitSecretMcps && bHasSecretBearing) {
      ensureDirSafe(pluginsRoot, writePolicy);
      emittedPlugins.push(
        emitSecretMcpPlugin({
          pluginsRoot,
          pluginName: bundle.mcpName,
          displayName: `${bundle.manifestMeta?.displayName || bundle.name} MCP Secrets`,
          description: `Secret-bearing MCP servers migrated from Claude Code plugin "${bundle.pluginId}" using per-server variables[].`,
          servers: bSecretBearing,
          writePolicy,
        }),
      );
    }
  }

  const scopedAiQueue = [];
  for (const item of ir.aiQueue) {
    if (item.bundlePluginName) {
      scopedAiQueue.push({
        ...item,
        targetRelPath: `plugins/${item.bundlePluginName}/${item.targetRelPath}`,
      });
    } else if (item.scope === "global") {
      const isSkillItem = item.kind === "skill" || item.kind === "command-as-skill";
      const targetRelPath =
        isSkillItem && skillsTarget === "standalone"
          ? item.targetRelPath
          : `plugins/${safeCoreName}/${item.targetRelPath}`;
      scopedAiQueue.push({ ...item, targetRelPath });
    } else if (
      item.scope === "project" &&
      skillsTarget === "standalone" &&
      (item.kind === "skill" || item.kind === "command-as-skill")
    ) {
      scopedAiQueue.push({
        ...item,
        targetRelPath: `project-skills/${item.name}/SKILL.md`,
      });
    }
  }
  writeJsonAtomic(path.join(stagingDir, "ai-queue.json"), scopedAiQueue, { writePolicy });

  if (ir.permissions.hasCliPatch) {
    writeJsonAtomic(
      path.join(stagingDir, "cli-settings-patch.json"),
      ir.permissions.cliSettingsPatch,
      { writePolicy },
    );
  }
  if (stagedProjectMemory.projects.length > 0) {
    writeJsonAtomic(
      path.join(stagingDir, "project-memory-overlays.json"),
      stagedProjectMemory,
      { writePolicy },
    );
  }

  const setupMd = buildSetupChecklistMarkdown(
    ir,
    emittedPlugins,
    standaloneEmitted.emittedSkills,
    workspaceEmitted.emittedSkills,
    { splitSecretMcps },
  );
  writeTextAtomic(path.join(stagingDir, "MIGRATION_SETUP.md"), setupMd, { writePolicy });

  const stagingManifest = {
    version: PLUGIN_VERSION,
    mode: "plugin-bundle",
    skillsTarget,
    pluginsTarget,
    projectDir: ir.discovery.projectDir || null,
    createdAt: new Date().toISOString(),
    plugins: emittedPlugins.map((p) => ({
      name: p.name,
      relDir: path.relative(stagingDir, p.dir),
      role: p.role,
      startsDisabled: p.startsDisabled,
      skills: p.skills || [],
    })),
    standaloneSkills: standaloneEmitted.emittedSkills,
    workspaceSkills: workspaceEmitted.emittedSkills,
    hasCliSettingsPatch: ir.permissions.hasCliPatch,
    hasProjectMemoryOverlays: stagedProjectMemory.projects.length > 0,
    aiQueueCount: scopedAiQueue.length,
    memoryArchive,
    copyStats,
  };
  writeJsonAtomic(path.join(stagingDir, "staging-manifest.json"), stagingManifest, { writePolicy });

  const smokeWorkspacePlugins = [];
  const smokeWorkspaceSkills = [];
  if (prepareSmokeWorkspace && smokeWorkspace) {
    if (emittedPlugins.length > 0) {
      const wsPluginsRoot = path.join(smokeWorkspace, ".agents/plugins");
      ensureDirSafe(wsPluginsRoot, writePolicy);
      for (const ep of emittedPlugins) {
        const dst = path.join(wsPluginsRoot, ep.name);
        safeCopyDirectoryMaterialized(ep.dir, dst, { writePolicy });
        smokeWorkspacePlugins.push(dst);
      }
    }
    if (standaloneEmitted.emittedSkills.length > 0) {
      const wsSkillsRoot = path.join(smokeWorkspace, ".agents/skills");
      ensureDirSafe(wsSkillsRoot, writePolicy);
      for (const sk of standaloneEmitted.emittedSkills) {
        const src = path.resolve(stagingDir, sk.relDir);
        const dst = path.join(wsSkillsRoot, sk.name);
        safeCopyDirectoryMaterialized(src, dst, { writePolicy });
        smokeWorkspaceSkills.push(dst);
      }
    }
  }

  return {
    stagingDir,
    emittedPlugins,
    emittedStandaloneSkills: standaloneEmitted.emittedSkills,
    emittedWorkspaceSkills: workspaceEmitted.emittedSkills,
    stagingManifest,
    smokeWorkspacePlugins,
    smokeWorkspaceSkills,
  };
}
