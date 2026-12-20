// Plugin bundle emitter: generates claude-kit (+ optional claude-mcp
// when MCP servers require variables[]), MIGRATION_SETUP.md, ai-queue.json, and
// optional workspace/.agents/plugins/ smoke-test copy.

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
import {
  buildFailOpenIoHelperSource,
  buildPermissionGuardScriptSource,
  mergePermissionGuardIntoHooksJson,
} from "./hook-templates.mjs";
import { emitMemoryArchiveIntoPlugin, stageProjectMemoryPatches } from "./memory-router.mjs";

function buildMigratedLogoSvg(accent = "#38BDF8") {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Migrated Claude Bundle">
  <rect x="24" y="24" width="208" height="208" rx="44" fill="#0F172A" stroke="#334155" stroke-width="4"/>
  <circle cx="96" cy="128" r="36" fill="none" stroke="#F59E0B" stroke-width="10"/>
  <path d="M126 128 H172 M158 114 L174 128 L158 142" fill="none" stroke="${accent}" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;
}

function buildSetupChecklistMarkdown(ir, emittedPlugins, { splitSecretMcps }) {
  const lines = [
    "# Migration Setup Checklist (`MIGRATION_SETUP.md`)",
    "",
    "> **Zero-Secret Guarantee:** This file contains ONLY variable names and locations — never secret values.",
    "",
    "## Emitted Antigravity Plugins",
    "",
    ...emittedPlugins.map(
      (p) =>
        `- **\`${p.name}\`** (${p.role}) — ${p.startsDisabled ? "Installs as `needs setup` until variables are entered in `/plugin`" : "Installs **enabled immediately**"}`,
    ),
    "",
  ];

  if (ir.mcps.variableChecklist.length > 0) {
    lines.push("## Required Secret Variables (Enter via `/plugin` -> OS Keychain)");
    lines.push("");
    lines.push("| Variable Name | Target Plugin | MCP Server | Redacted From |");
    lines.push("|---|---|---|---|");
    for (const item of ir.mcps.variableChecklist) {
      lines.push(
        `| \`${item.variable}\` | \`${splitSecretMcps ? item.targetPlugin : emittedPlugins[0].name}\` | \`${item.server}\` | ${item.redactedFields.join(", ") || item.sourceLabel} |`,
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
  const coreDir = path.join(stagingDir, safeCoreName);
  const mcpDir = path.join(stagingDir, safeMcpName);
  if (fs.existsSync(coreDir)) removePathSafe(coreDir, writePolicy);
  if (fs.existsSync(mcpDir)) removePathSafe(mcpDir, writePolicy);
  ensureDirSafe(coreDir, writePolicy);

  // 1. Rules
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

  // 2. Skills & commands-as-skills
  const copyStats = {
    copiedSupportFiles: 0,
    skippedBrokenSymlinks: [],
    skippedCycles: [],
    skippedHardBlocked: [],
  };
  for (const sk of ir.skillsAndCommands.skills.filter((s) => s.scope === "global")) {
    const destSkillDir = path.join(coreDir, "skills", sk.name);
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
    }

    writeTextAtomic(path.join(destSkillDir, "SKILL.md"), sk.skillMdContent, { writePolicy });
    for (const ref of sk.generatedReferences || []) {
      writeTextAtomic(path.join(destSkillDir, "references", ref.fileName), ref.content, {
        writePolicy,
      });
    }
  }

  // 3. Memory archive & optional project overlays
  let memoryArchive = { emitted: false, fileCount: 0, projectCount: 0 };
  if (memoryMode === "plugin-bundle" || memoryMode === "both") {
    memoryArchive = emitMemoryArchiveIntoPlugin(coreDir, ir.memory, writePolicy);
  }

  let stagedProjectMemory = { projects: [] };
  if ((memoryMode === "project-excluded" || memoryMode === "both") && projectOverlaysDir) {
    stagedProjectMemory = stageProjectMemoryPatches(projectOverlaysDir, ir.memory, writePolicy);
  }

  // 4. Agents
  for (const ag of ir.agents.agents.filter((a) => a.scope === "global")) {
    writeTextAtomic(path.join(coreDir, "agents", `${ag.name}.md`), ag.content, { writePolicy });
  }

  // 5. Global hooks only (never leak project-scoped hook scripts into global plugin!)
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

  // 6. MCP configs
  const hasSecretFree = Object.keys(ir.mcps.secretFreeGlobal).length > 0;
  const hasSecretBearing = Object.keys(ir.mcps.secretBearingGlobal).length > 0;
  const emittedPlugins = [];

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
    role: "core (rules, skills, agents, hooks, memory archive, secret-free MCPs)",
    startsDisabled: !splitSecretMcps && hasSecretBearing,
  });

  if (splitSecretMcps && hasSecretBearing) {
    ensureDirSafe(mcpDir, writePolicy);
    writeTextAtomic(path.join(mcpDir, "assets/logo.svg"), buildMigratedLogoSvg("#F59E0B"), {
      writePolicy,
    });
    writeJsonAtomic(
      path.join(mcpDir, "mcp_config.json"),
      { mcpServers: ir.mcps.secretBearingGlobal },
      { mode: 0o600, writePolicy },
    );
    writeJsonAtomic(
      path.join(mcpDir, "plugin.json"),
      {
        name: safeMcpName,
        displayName: "Migrated Claude MCP Secrets",
        version: PLUGIN_VERSION,
        description:
          "Secret-bearing MCP servers migrated from Claude Code using Antigravity per-server variables[] (configure via /plugin).",
        logo: "assets/logo.svg",
        license: "MIT",
        category: "Developer Tools",
      },
      { writePolicy },
    );
    writeTextAtomic(
      path.join(mcpDir, "README.md"),
      `# ${safeMcpName}\n\nContains MCP servers requiring user variables. Configure secrets securely via \`/plugin\` -> OS Keychain.\n`,
      { writePolicy },
    );
    emittedPlugins.push({
      name: safeMcpName,
      dir: mcpDir,
      role: "secret-bearing MCP servers (variables[] -> /plugin Keychain)",
      startsDisabled: true,
    });
  }

  // 7. Staging metadata artifacts with exact staging-relative paths for commandExecutionPolicy: off subagents!
  const scopedAiQueue = ir.aiQueue
    .filter((item) => item.scope === "global")
    .map((item) => ({
      ...item,
      targetRelPath: `${safeCoreName}/${item.targetRelPath}`,
    }));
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

  const setupMd = buildSetupChecklistMarkdown(ir, emittedPlugins, { splitSecretMcps });
  writeTextAtomic(path.join(stagingDir, "MIGRATION_SETUP.md"), setupMd, { writePolicy });

  const stagingManifest = {
    version: PLUGIN_VERSION,
    mode: "plugin-bundle",
    createdAt: new Date().toISOString(),
    plugins: emittedPlugins.map((p) => ({
      name: p.name,
      relDir: path.relative(stagingDir, p.dir),
      role: p.role,
      startsDisabled: p.startsDisabled,
    })),
    hasCliSettingsPatch: ir.permissions.hasCliPatch,
    hasProjectMemoryOverlays: stagedProjectMemory.projects.length > 0,
    aiQueueCount: scopedAiQueue.length,
    memoryArchive,
    copyStats,
  };
  writeJsonAtomic(path.join(stagingDir, "staging-manifest.json"), stagingManifest, { writePolicy });

  let smokeWorkspacePlugins = [];
  if (prepareSmokeWorkspace && smokeWorkspace) {
    const wsPluginsRoot = path.join(smokeWorkspace, ".agents/plugins");
    ensureDirSafe(wsPluginsRoot, writePolicy);
    for (const ep of emittedPlugins) {
      const dst = path.join(wsPluginsRoot, ep.name);
      safeCopyDirectoryMaterialized(ep.dir, dst, { writePolicy });
      smokeWorkspacePlugins.push(dst);
    }
  }

  return {
    stagingDir,
    emittedPlugins,
    stagingManifest,
    smokeWorkspacePlugins,
  };
}
