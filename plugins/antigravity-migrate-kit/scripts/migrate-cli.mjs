#!/usr/bin/env node

import path from "node:path";
import {
  DEFAULT_CORE_PLUGIN_NAME,
  DEFAULT_MCP_PLUGIN_NAME,
  LIMITS,
  PLUGIN_VERSION,
} from "./lib/constants.mjs";
import { emitDualHarnessOverlay } from "./lib/emitters/dual-harness.mjs";
import { emitPluginBundle } from "./lib/emitters/plugin-bundle.mjs";
import { isMainModule, writeJsonAtomic, writeTextAtomic } from "./lib/fs-safe.mjs";
import { applyStagedMigration } from "./lib/lifecycle/apply.mjs";
import { buildAuditSummaryObject, formatAuditMarkdown } from "./lib/lifecycle/report.mjs";
import { rollbackMigration } from "./lib/lifecycle/rollback.mjs";
import { resolveExecutionContext } from "./lib/sandbox.mjs";
import { buildClaudeMigrationIr } from "./lib/sources/claude/index.mjs";
import { runThreeGateVerification } from "./lib/verify/validate-gate.mjs";

const USAGE = `antigravity-migrate-kit v${PLUGIN_VERSION} — Sandbox-first Claude Code -> Antigravity migrator

Usage:
  migrate-cli.mjs audit [options]
  migrate-cli.mjs plan [options]
  migrate-cli.mjs stage (--sandbox <dir> | --out <dir>) [options]
  migrate-cli.mjs verify <target-dir> [--dual-harness] [--single-plugin-dir] [--allow-skills-budget-overflow] [--json]
  migrate-cli.mjs apply <staging-dir> (--sandbox <dir> | --target-home <dir> | --live) [options]
  migrate-cli.mjs rollback [timestamp|latest] (--sandbox <dir> | --target-home <dir> | --live) [options]

Key Options:
  --sandbox <dir>                 Isolated sandbox root (staging/, home/.gemini/, workspace/, backups/)
  --target-home <dir>             Isolated fake HOME directory (never touches real ~/.gemini)
  --live                          Explicit opt-in to write into real global ~/.gemini (blocked in test mode)
  --source <dir>                  Override Claude config directory (default: ~/.claude or CLAUDE_CONFIG_DIR)
  --source-home <dir>             Override source home directory (for testing)
  --claude-json <path>            Override ~/.claude.json path
  --project <dir>                 Include workspace project directory (.claude/, CLAUDE.md, .mcp.json)
  --claude-plugin <dir>           Convert a single standalone Claude Code plugin directory
  --no-global                     Skip global ~/.claude discovery (project-only)
  --mode <mode>                   plugin-bundle (default) | dual-harness | both
  --skills-target <target>        standalone (default) | plugin
  --plugins-target <target>       split (default) | merge
  --symlinks <mode>               skip-shared (default) | materialize
  --slash-only-skills <globs>     Comma-separated glob patterns (e.g. "seo-*") to mark disable-model-invocation: true
  --allow-skills-budget-overflow  Allow verify/apply when staged active <skills> catalog exceeds 40 KB
  --mcp-dedupe <mode>             auto (default) | name-only | off
  --plugin-name <name>            Core plugin name (default: ${DEFAULT_CORE_PLUGIN_NAME})
  --mcp-plugin-name <name>        Secret-bearing MCP plugin name (default: ${DEFAULT_MCP_PLUGIN_NAME})
  --single-plugin                 Combine secret-bearing MCPs into core plugin (disables plugin until /plugin setup)
  --memory-mode <mode>            plugin-bundle (default) | project-excluded | both | off
  --memory-max-age-days <n>       Project memory staleness cutoff (default: ${LIMITS.DEFAULT_MEMORY_MAX_AGE_DAYS})
  --max-skill-bytes <n>           Target max SKILL.md body bytes before lossless split (default: ${LIMITS.SAFE_SKILL_SPLIT_BYTES})
  --sonnet-tier <tier>            inherit (default) | flash
  --prepare-smoke-workspace       Mirror staged plugins & skills into <sandbox>/workspace/.agents/
  --apply-cli-settings            Merge translated permissions into <target-home>/.gemini/antigravity-cli/settings.json
  --apply-project-memory          Apply staged per-project .agents/rules/ overlays
  --include-disabled-plugins      Include disabled plugins from installed_plugins.json v2
  --no-home-project-mcps          Skip MCP servers under ~/.claude.json#projects["~"]
  --enable-local-bins             Keep non-node Stdio MCP servers enabled if binary exists on PATH
  --dry-run                       Preview without writing
  --force                         Override SHA-256 drift check on rollback
  --out <path>                    Write output artifact/file
  --json                          Output machine-readable JSON
  -h, --help                      Show help
  -v, --version                   Show version
`;

const BOOL_FLAGS = new Set([
  "json",
  "live",
  "dry-run",
  "force",
  "no-global",
  "single-plugin",
  "dual-harness",
  "single-plugin-dir",
  "prepare-smoke-workspace",
  "apply-cli-settings",
  "apply-project-memory",
  "include-disabled-plugins",
  "include-stale-memory",
  "no-home-project-mcps",
  "enable-local-bins",
  "skip-agy-install",
  "allow-skills-budget-overflow",
]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      flags.help = true;
    } else if (tok === "-v" || tok === "--version") {
      flags.version = true;
    } else if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        if (BOOL_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (!next || next.startsWith("--")) {
            throw new Error(`Flag "--${key}" requires a value.`);
          }
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(tok);
    }
  }
  return { command: positionals[0] || null, args: positionals.slice(1), flags };
}

function parsePositiveIntFlag(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Flag "--${name}" must be a positive integer (got "${raw}").`);
  }
  return n;
}

function parseEnumFlag(raw, name, allowed, fallback) {
  if (raw === undefined) return fallback;
  const val = String(raw);
  if (!allowed.includes(val)) {
    throw new Error(`Flag "--${name}" must be one of [${allowed.join(", ")}] (got "${val}").`);
  }
  return val;
}

function parseCsvListFlag(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildIrOptions(flags, { defaultNoGlobal = false, backupDir = null } = {}) {
  return {
    sourceDir: flags.source,
    sourceHome: flags["source-home"],
    claudeJson: flags["claude-json"],
    projectDir: flags.project,
    collisionGeminiDir: flags["collision-gemini"],
    backupDir: backupDir || flags["backup-dir"] || null,
    noGlobal: Boolean(flags["no-global"]) || Boolean(defaultNoGlobal),
    standaloneClaudePluginDir: flags["claude-plugin"],
    skillsTarget: parseEnumFlag(
      flags["skills-target"],
      "skills-target",
      ["standalone", "plugin"],
      "standalone",
    ),
    pluginsTarget: parseEnumFlag(
      flags["plugins-target"],
      "plugins-target",
      ["split", "merge"],
      "split",
    ),
    symlinksMode: parseEnumFlag(
      flags.symlinks,
      "symlinks",
      ["skip-shared", "materialize"],
      "skip-shared",
    ),
    slashOnlySkills: parseCsvListFlag(flags["slash-only-skills"]),
    memoryMode: parseEnumFlag(
      flags["memory-mode"],
      "memory-mode",
      ["plugin-bundle", "project-excluded", "both", "off"],
      "plugin-bundle",
    ),
    mcpDedupe: parseEnumFlag(flags["mcp-dedupe"], "mcp-dedupe", ["auto", "name-only", "off"], "auto"),
    pluginName: flags["plugin-name"] || DEFAULT_CORE_PLUGIN_NAME,
    mcpPluginName: flags["mcp-plugin-name"] || DEFAULT_MCP_PLUGIN_NAME,
    splitSecretMcps: !flags["single-plugin"],
    maxSkillBytes: parsePositiveIntFlag(
      flags["max-skill-bytes"],
      "max-skill-bytes",
      LIMITS.SAFE_SKILL_SPLIT_BYTES,
    ),
    memoryMaxAgeDays: parsePositiveIntFlag(
      flags["memory-max-age-days"],
      "memory-max-age-days",
      LIMITS.DEFAULT_MEMORY_MAX_AGE_DAYS,
    ),
    includeStaleMemory: Boolean(flags["include-stale-memory"]),
    includeDisabledPlugins: Boolean(flags["include-disabled-plugins"]),
    includeHomeProjectMcps: !flags["no-home-project-mcps"],
    enableLocalBins: Boolean(flags["enable-local-bins"]),
    sonnetTier: parseEnumFlag(flags["sonnet-tier"], "sonnet-tier", ["inherit", "flash"], "inherit"),
    scanRoots: parseCsvListFlag(flags["scan-roots"]),
  };
}

export function runCli(argv) {
  const { command, args, flags } = parseCliArgs(argv);

  if (flags.version) {
    process.stdout.write(`${PLUGIN_VERSION}\n`);
    return 0;
  }
  if (flags.help || !command) {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }

  if (command === "audit" || command === "plan") {
    const ir = buildClaudeMigrationIr(buildIrOptions(flags));
    const summary = buildAuditSummaryObject(ir);
    const md = formatAuditMarkdown(summary);

    if (flags.out) {
      const outPath = path.resolve(flags.out);
      const writePolicy = { allowRealHomeWrites: false, allowedWriteRoots: [path.dirname(outPath)] };
      if (outPath.endsWith(".json")) writeJsonAtomic(outPath, summary, { writePolicy });
      else writeTextAtomic(outPath, md, { writePolicy });
    }

    if (flags.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    else process.stdout.write(md);
    return 0;
  }

  if (command === "stage") {
    const ctx = resolveExecutionContext({
      sandbox: flags.sandbox,
      targetHome: flags["target-home"],
      out: flags.out,
      backupDir: flags["backup-dir"],
    });
    if (!ctx.stagingDir) {
      throw new Error("`stage` requires `--sandbox <dir>` or `--out <staging-dir>`.");
    }

    const mode = parseEnumFlag(flags.mode, "mode", ["plugin-bundle", "dual-harness", "both"], "plugin-bundle");
    const irOptions = buildIrOptions(flags, {
      defaultNoGlobal: mode === "dual-harness",
      backupDir: ctx.backupDir,
    });
    const ir = buildClaudeMigrationIr(irOptions);
    const memoryMode = irOptions.memoryMode;
    const result = { mode, stagingDir: ctx.stagingDir };

    if (mode === "plugin-bundle" || mode === "both") {
      result.pluginBundle = emitPluginBundle(ir, {
        stagingDir: ctx.stagingDir,
        pluginName: irOptions.pluginName,
        mcpPluginName: irOptions.mcpPluginName,
        splitSecretMcps: irOptions.splitSecretMcps,
        skillsTarget: irOptions.skillsTarget,
        pluginsTarget: irOptions.pluginsTarget,
        memoryMode,
        projectOverlaysDir: ctx.projectOverlaysDir,
        smokeWorkspace: ctx.smokeWorkspace,
        prepareSmokeWorkspace: Boolean(flags["prepare-smoke-workspace"]),
        writePolicy: ctx.writePolicy,
      });
    }

    if (mode === "dual-harness" || mode === "both") {
      result.dualHarness = emitDualHarnessOverlay(ir, {
        stagingDir: ctx.stagingDir,
        projectDir: ir.discovery.projectDir,
        writePolicy: ctx.writePolicy,
      });
    }

    const summary = buildAuditSummaryObject(ir);
    writeJsonAtomic(path.join(ctx.stagingDir, "migration-report.json"), summary, {
      writePolicy: ctx.writePolicy,
    });
    result.summary = summary;

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`Staged migration into: ${ctx.stagingDir}\n`);
      if (result.pluginBundle) {
        for (const p of result.pluginBundle.emittedPlugins) {
          process.stdout.write(`  - plugin: ${p.name} (${p.role})\n`);
        }
        if (result.pluginBundle.emittedStandaloneSkills.length > 0) {
          process.stdout.write(
            `  - standalone skills: ${result.pluginBundle.emittedStandaloneSkills.length}\n`,
          );
        }
        if (result.pluginBundle.emittedWorkspaceSkills.length > 0) {
          process.stdout.write(
            `  - workspace skills: ${result.pluginBundle.emittedWorkspaceSkills.length}\n`,
          );
        }
      }
      if (result.dualHarness) {
        process.stdout.write(
          `  - dual-harness: ${result.dualHarness.emittedFiles.length} file(s) (isPluginRepo=${result.dualHarness.isPluginRepo})\n`,
        );
      }
      process.stdout.write(`  - ai-queue items: ${summary.aiQueueCount}\n`);
      if (result.pluginBundle) {
        process.stdout.write(`  - setup checklist: ${path.join(ctx.stagingDir, "MIGRATION_SETUP.md")}\n`);
      }
    }
    return 0;
  }

  if (command === "verify") {
    const targetDir = args[0];
    if (!targetDir) throw new Error("`verify` requires <target-dir>.");
    const ctx = resolveExecutionContext({
      sandbox: flags.sandbox,
      targetHome: flags["target-home"],
    });
    const res = runThreeGateVerification(targetDir, {
      dualHarness: Boolean(flags["dual-harness"]),
      singlePluginDir: Boolean(flags["single-plugin-dir"]),
      targetHome: ctx.targetHome,
      allowSkillsBudgetOverflow: Boolean(flags["allow-skills-budget-overflow"]),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const agyNote = res.gate1SkippedAgyAbsent ? " (Gate 1 skipped: agy not on PATH)" : "";
      process.stdout.write(
        `Verify ${res.ok ? "PASS" : "FAIL"}: ${res.pluginsChecked} plugin(s), ${res.standaloneSkillsRootsChecked} skills root(s), ${res.workspacesChecked} workspace(s), ${res.errorCount} error(s), ${res.warningCount} warning(s), ${res.gates.gate3SecretLeakGate.leaks.length} secret leak(s)${agyNote}\n`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === "apply") {
    const stagingDir = args[0] || (flags.sandbox ? path.join(flags.sandbox, "staging") : null);
    if (!stagingDir) throw new Error("`apply` requires <staging-dir>.");
    const ctx = resolveExecutionContext({
      sandbox: flags.sandbox,
      targetHome: flags["target-home"],
      live: Boolean(flags.live),
      backupDir: flags["backup-dir"],
    });
    const res = applyStagedMigration(stagingDir, ctx, {
      applyCliSettings: Boolean(flags["apply-cli-settings"]),
      applyProjectMemory: Boolean(flags["apply-project-memory"]),
      dualHarness: Boolean(flags["dual-harness"]),
      dryRun: Boolean(flags["dry-run"]),
      skipAgyInstall: Boolean(flags["skip-agy-install"]),
      allowSkillsBudgetOverflow: Boolean(flags["allow-skills-budget-overflow"]),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.ok) {
      process.stdout.write("Apply BLOCKED by verification gates.\n");
    } else if (res.dryRun) {
      process.stdout.write(
        `Apply dry-run (${res.mode}): plugins=[${res.plannedPlugins.join(", ")}] skills=[${res.plannedStandaloneSkills.join(", ")}] dualHarnessFiles=${res.plannedDualHarnessFiles.length} target=${res.targetGemini}\n`,
      );
    } else {
      process.stdout.write(
        `Applied (${res.mode}) timestamp=${res.timestamp} into ${res.targetGemini}\nReceipt: ${res.receiptPath}\n`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === "rollback") {
    const targetId = args[0] || "latest";
    const ctx = resolveExecutionContext({
      sandbox: flags.sandbox,
      targetHome: flags["target-home"],
      live: Boolean(flags.live),
      backupDir: flags["backup-dir"],
    });
    const res = rollbackMigration(targetId, ctx, {
      dryRun: Boolean(flags["dry-run"]),
      force: Boolean(flags.force),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.ok) {
      process.stdout.write(`Rollback BLOCKED: ${res.message}\n`);
    } else if (res.alreadyRolledBack) {
      process.stdout.write(`Snapshot ${res.timestamp} was already rolled back at ${res.rolledBackAt}.\n`);
    } else if (res.dryRun) {
      process.stdout.write(`Rollback dry-run for ${res.timestamp}: ${res.plannedActions.join("; ")}\n`);
    } else {
      process.stdout.write(`Rolled back snapshot ${res.timestamp} cleanly.\n`);
    }
    return res.ok ? 0 : 1;
  }

  throw new Error(`Unknown command "${command}". Run with --help.`);
}

if (isMainModule(import.meta.url)) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    process.stderr.write(`Error: ${err?.message || err}\n`);
    process.exit(1);
  }
}
