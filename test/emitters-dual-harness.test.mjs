import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { emitDualHarnessOverlay } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/dual-harness.mjs";
import { emitPluginBundle } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/plugin-bundle.mjs";
import { applyStagedMigration } from "../plugins/antigravity-migrate-kit/scripts/lib/lifecycle/apply.mjs";
import { rollbackMigration } from "../plugins/antigravity-migrate-kit/scripts/lib/lifecycle/rollback.mjs";
import { resolveExecutionContext } from "../plugins/antigravity-migrate-kit/scripts/lib/sandbox.mjs";
import { buildClaudeMigrationIr } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/index.mjs";
import { runThreeGateVerification } from "../plugins/antigravity-migrate-kit/scripts/lib/verify/validate-gate.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("emitters: split plugin bundle & non-destructive dual-harness (plugin + workspace)", () => {
  const sb = createTestSandbox("emitters-");
  after(() => sb.cleanup());

  it("splits claude-kit (enabled) and claude-mcp (variables[]) by default", () => {
    sb.writeFile(path.join(sb.claudeDir, "CLAUDE.md"), "# User Global Rules\n");
    const syntheticAuthVal = ["synthetic", "fixture", "987654321"].join("_");
    sb.writeJson(sb.claudeJson, {
      mcpServers: {
        cloudflare: { type: "http", url: "https://mcp.cloudflare.com/mcp" },
        stripe: {
          type: "http",
          url: "https://stripe.example.com/mcp",
          headers: { Authorization: ["Bearer", syntheticAuthVal].join(" ") },
        },
      },
    });

    const ir = buildClaudeMigrationIr({ sourceHome: sb.sourceHome });
    const stagingDir = path.join(sb.sandboxOut, "staging");
    const smokeWs = path.join(sb.sandboxOut, "workspace");
    const out = emitPluginBundle(ir, {
      stagingDir,
      splitSecretMcps: true,
      smokeWorkspace: smokeWs,
      prepareSmokeWorkspace: true,
      writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [sb.root] },
    });

    assert.equal(out.emittedPlugins.length, 2);
    assert.equal(out.emittedPlugins[0].name, "claude-kit");
    assert.equal(out.emittedPlugins[0].startsDisabled, false);
    assert.equal(out.emittedPlugins[1].name, "claude-mcp");
    assert.equal(out.emittedPlugins[1].startsDisabled, true);
    assert.ok(fs.existsSync(path.join(stagingDir, "MIGRATION_SETUP.md")));
    assert.equal(
      fs.readFileSync(path.join(stagingDir, "MIGRATION_SETUP.md"), "utf8").includes(syntheticAuthVal),
      false,
    );
    assert.ok(fs.existsSync(path.join(smokeWs, ".agents/plugins/claude-kit/plugin.json")));
  });

  it("emits plugin-root components for Claude plugin repos and .agents/ for workspace repos, with verify & apply/rollback", () => {
    // 1. Claude Plugin repo -> components emitted at plugin root alongside .antigravity-plugin/plugin.json
    const pluginRepo = path.join(sb.root, "claude-plugin-repo");
    sb.writeJson(path.join(pluginRepo, ".claude-plugin/plugin.json"), {
      name: "demo-plugin",
      version: "1.2.0",
      description: "Dual-harness demo plugin",
    });
    sb.writeFile(path.join(pluginRepo, "CLAUDE.md"), "# Project instructions\n");
    sb.writeJson(path.join(pluginRepo, ".mcp.json"), {
      mcpServers: { docs: { type: "http", url: "https://docs.example.com/mcp" } },
    });

    const irPlugin = buildClaudeMigrationIr({
      sourceHome: sb.sourceHome,
      projectDir: pluginRepo,
      noGlobal: true,
    });
    const dhStagePlugin = path.join(sb.root, "dh-plugin-stage");
    const dhPlugin = emitDualHarnessOverlay(irPlugin, {
      stagingDir: dhStagePlugin,
      projectDir: pluginRepo,
      writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [sb.root] },
    });
    assert.equal(dhPlugin.isPluginRepo, true);
    assert.ok(dhPlugin.emittedFiles.includes(".antigravity-plugin/plugin.json"));
    assert.ok(dhPlugin.emittedFiles.includes("rules/AGENTS.md"));
    assert.ok(dhPlugin.emittedFiles.includes("mcp_config.json"));
    assert.equal(dhPlugin.emittedFiles.some((f) => f.startsWith(".claude") || f === "CLAUDE.md" || f === ".mcp.json"), false);

    const vPlugin = runThreeGateVerification(dhStagePlugin, { dualHarness: true });
    assert.equal(vPlugin.ok, true, JSON.stringify(vPlugin, null, 2));
    assert.equal(vPlugin.pluginsChecked, 1);

    // 2. Non-plugin workspace repo -> emits .agents/ + AGENTS.md + ./scripts/permission-guard.mjs and passes verify + sandbox apply/rollback!
    const wsRepo = path.join(sb.root, "workspace-repo");
    sb.writeFile(path.join(wsRepo, "CLAUDE.md"), "# Workspace rules\n");
    sb.writeJson(path.join(wsRepo, ".claude/settings.json"), {
      permissions: { deny: ["Read(.env.*)"] },
    });
    const wsSandbox = path.join(sb.root, "ws-sandbox");
    const wsCtx = resolveExecutionContext({ sandbox: wsSandbox });
    const irWs = buildClaudeMigrationIr({
      sourceHome: sb.sourceHome,
      projectDir: wsRepo,
      noGlobal: true,
    });
    const dhWs = emitDualHarnessOverlay(irWs, {
      stagingDir: wsCtx.stagingDir,
      projectDir: wsRepo,
      writePolicy: wsCtx.writePolicy,
    });
    assert.equal(dhWs.isPluginRepo, false);
    assert.ok(dhWs.emittedFiles.includes("AGENTS.md"));
    assert.ok(dhWs.emittedFiles.includes(".agents/hooks.json"));
    assert.ok(dhWs.emittedFiles.includes(".agents/scripts/permission-guard.mjs"));
    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(wsCtx.stagingDir, "dual-harness/.agents/hooks.json"), "utf8"),
    );
    assert.equal(
      hooksJson["dual-harness-permission-guard"].PreToolUse[0].hooks[0].command,
      "node ./scripts/permission-guard.mjs",
    );

    const vWs = runThreeGateVerification(wsCtx.stagingDir, { dualHarness: true });
    assert.equal(vWs.ok, true, JSON.stringify(vWs, null, 2));
    assert.equal(vWs.workspacesChecked, 1);

    // Apply & rollback dual-harness overlay inside sandbox
    const applied = applyStagedMigration(wsCtx.stagingDir, wsCtx, { dualHarness: true });
    assert.equal(applied.ok, true);
    assert.ok(applied.dualHarnessFilesApplied > 0);
    assert.ok(fs.existsSync(path.join(wsSandbox, "project-overlays/dual-harness/.agents/hooks.json")));

    const rolledBack = rollbackMigration("latest", wsCtx);
    assert.equal(rolledBack.ok, true);
    assert.equal(fs.existsSync(path.join(wsSandbox, "project-overlays/dual-harness/.agents/hooks.json")), false);
  });

  it("preserves binary files and modes during apply/rollback and scopes --dual-harness when both manifests exist", () => {
    const bothSb = path.join(sb.root, "both-sb");
    const bothCtx = resolveExecutionContext({ sandbox: bothSb });
    const repoDir = path.join(sb.root, "both-repo");
    sb.writeFile(path.join(repoDir, "CLAUDE.md"), "# Both Mode Repo\n");
    const irBoth = buildClaudeMigrationIr({
      sourceHome: sb.sourceHome,
      projectDir: repoDir,
    });
    emitPluginBundle(irBoth, {
      stagingDir: bothCtx.stagingDir,
      writePolicy: bothCtx.writePolicy,
    });
    emitDualHarnessOverlay(irBoth, {
      stagingDir: bothCtx.stagingDir,
      projectDir: repoDir,
      writePolicy: bothCtx.writePolicy,
    });

    // Pre-populate a binary file at target path to prove binary Buffer snapshot & restore + mode preservation
    const targetAgentsMd = path.join(bothSb, "project-overlays/dual-harness/AGENTS.md");
    fs.mkdirSync(path.dirname(targetAgentsMd), { recursive: true });
    const binarySentinel = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
    fs.writeFileSync(targetAgentsMd, binarySentinel, { mode: 0o600 });

    // Apply ONLY dual-harness via --dual-harness flag (must NOT install global plugins!)
    const appliedDhOnly = applyStagedMigration(bothCtx.stagingDir, bothCtx, { dualHarness: true });
    assert.equal(appliedDhOnly.ok, true);
    assert.equal(appliedDhOnly.installedPlugins.length, 0);
    assert.ok(appliedDhOnly.dualHarnessFilesApplied > 0);

    const rolled = rollbackMigration("latest", bothCtx);
    assert.equal(rolled.ok, true);
    assert.deepEqual(fs.readFileSync(targetAgentsMd), binarySentinel);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(targetAgentsMd).mode & 0o777, 0o600);
    }
  });

  it("splits Claude v2 plugins by default with <=20-char MCP shortening vs --plugins-target merge and suppresses empty claude-kit", () => {
    const v2Sb = createTestSandbox("v2-split-");
    try {
      const longMcpPluginDir = path.join(v2Sb.claudeDir, "plugins/cache/org/super-long-enterprise-analytics-kit/1.2.3");
      const skillsOnlyPluginDir = path.join(v2Sb.claudeDir, "plugins/cache/org/super-long-skills-only-companion/2.0.0");

      const synthToken = ["tok", "v2", "split", "9988776655"].join("_");
      v2Sb.writeJson(path.join(longMcpPluginDir, ".claude-plugin/plugin.json"), {
        name: "super-long-enterprise-analytics-kit",
        displayName: "Antigravity Enterprise Analytics",
        version: "1.2.3",
        description: "Analytics plugin with MCP",
        license: "Apache-2.0",
      });
      v2Sb.writeFile(
        path.join(longMcpPluginDir, "skills/query-metrics/SKILL.md"),
        "---\nname: query-metrics\ndescription: Query analytics metrics.\n---\n# Query\n",
      );
      v2Sb.writeJson(path.join(longMcpPluginDir, ".mcp.json"), {
        mcpServers: {
          "analytics-reporting-api": {
            type: "http",
            url: "https://analytics.example.com/mcp",
            headers: { Authorization: ["Bearer", synthToken].join(" ") },
          },
          "public-docs": {
            type: "http",
            url: "https://docs.example.com/mcp",
          },
        },
      });

      v2Sb.writeJson(path.join(skillsOnlyPluginDir, ".claude-plugin/plugin.json"), {
        name: "super-long-skills-only-companion",
        version: "2.0.0",
        description: "Skills-only companion",
      });
      v2Sb.writeFile(
        path.join(skillsOnlyPluginDir, "skills/review-pr/SKILL.md"),
        "---\nname: review-pr\ndescription: Review pull requests.\n---\n# Review\n",
      );

      v2Sb.writeJson(path.join(v2Sb.claudeDir, "plugins/installed_plugins.json"), {
        version: 2,
        plugins: {
          "super-long-enterprise-analytics-kit@org": [
            { scope: "user", version: "1.2.3", installPath: longMcpPluginDir },
          ],
          "super-long-skills-only-companion@org": [
            { scope: "user", version: "2.0.0", installPath: skillsOnlyPluginDir },
          ],
        },
      });
      v2Sb.writeJson(path.join(v2Sb.claudeDir, "settings.json"), {
        enabledPlugins: {
          "super-long-enterprise-analytics-kit@org": true,
          "super-long-skills-only-companion@org": true,
        },
      });

      // Default: --plugins-target split -> 3 plugins (analytics shortened <=20, analytics-mcp <=20, skills-only full kebab), 0 claude-kit!
      const irSplit = buildClaudeMigrationIr({ sourceHome: v2Sb.sourceHome });
      const stageSplit = path.join(v2Sb.root, "stage-split");
      const outSplit = emitPluginBundle(irSplit, {
        stagingDir: stageSplit,
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [v2Sb.root] },
      });

      const names = outSplit.emittedPlugins.map((p) => p.name);
      assert.equal(names.includes("claude-kit"), false, "empty claude-kit must be suppressed");
      assert.ok(names.includes("super-long-skills-only-companion"), "0-MCP plugin keeps full kebab name");
      const mcpBundle = irSplit.isolatedPluginBundles.find((b) => b.pluginId.startsWith("super-long-enterprise"));
      assert.ok(mcpBundle.name.length <= 20, `Expected <=20 chars, got ${mcpBundle.name}`);
      assert.ok(mcpBundle.mcpName.length <= 20, `Expected <=20 chars, got ${mcpBundle.mcpName}`);
      assert.ok(mcpBundle.mcpName.endsWith("-mcp"));

      const mf = JSON.parse(
        fs.readFileSync(path.join(stageSplit, "plugins", mcpBundle.name, "plugin.json"), "utf8"),
      );
      assert.equal(mf.displayName, "Enterprise Analytics");
      assert.equal(mf.version, "1.2.3");
      assert.equal(mf.license, "Apache-2.0");

      const verifySplit = runThreeGateVerification(stageSplit, {
        targetHome: path.join(v2Sb.root, "verify-home"),
      });
      assert.equal(verifySplit.ok, true, JSON.stringify(verifySplit, null, 2));
      assert.equal(verifySplit.pluginsChecked, 3);

      // Legacy fallback: --plugins-target merge combines into claude-kit + claude-mcp
      const irMerge = buildClaudeMigrationIr({
        sourceHome: v2Sb.sourceHome,
        pluginsTarget: "merge",
        skillsTarget: "plugin",
      });
      const stageMerge = path.join(v2Sb.root, "stage-merge");
      const outMerge = emitPluginBundle(irMerge, {
        stagingDir: stageMerge,
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [v2Sb.root] },
      });
      assert.deepEqual(
        outMerge.emittedPlugins.map((p) => p.name).sort(),
        ["claude-kit", "claude-mcp"],
      );
    } finally {
      v2Sb.cleanup();
    }
  });

  it("enforces https-only URLs (normalizing git+https://), imports v2 plugin rules in merge mode, and preserves targetPlugin in MIGRATION_SETUP.md", () => {
    const urlSb = createTestSandbox("https-merge-");
    try {
      const pDir = path.join(urlSb.claudeDir, "plugins/cache/org/tls-demo/1.0.0");
      urlSb.writeJson(path.join(pDir, ".claude-plugin/plugin.json"), {
        name: "tls-demo",
        version: "1.0.0",
        description: "TLS URL test plugin",
        author: { name: "Acme", url: "http://insecure-author.example" },
        homepage: "http://insecure-home.example",
        repository: { type: "git", url: "git+https://github.com/acme/tls-demo.git" },
      });
      urlSb.writeFile(path.join(pDir, "CLAUDE.md"), "# Plugin CLAUDE Rule\n");
      urlSb.writeFile(path.join(pDir, "rules/style.md"), "---\ndescription: Style guide\n---\nBe concise.\n");
      const synthSec = ["v2", "sec", "tok", "1122334455"].join("_");
      urlSb.writeJson(path.join(pDir, ".mcp.json"), {
        mcpServers: {
          api: {
            type: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: ["Bearer", synthSec].join(" ") },
          },
        },
      });
      urlSb.writeJson(path.join(urlSb.claudeDir, "plugins/installed_plugins.json"), {
        version: 2,
        plugins: { "tls-demo@org": [{ scope: "user", version: "1.0.0", installPath: pDir }] },
      });
      urlSb.writeJson(path.join(urlSb.claudeDir, "settings.json"), {
        enabledPlugins: { "tls-demo@org": true },
      });

      // Split mode + --single-plugin (splitSecretMcps: false): verify https normalization + MIGRATION_SETUP targetPlugin
      const irSplit = buildClaudeMigrationIr({
        sourceHome: urlSb.sourceHome,
        splitSecretMcps: false,
      });
      const stageSplit = path.join(urlSb.root, "stage-split");
      emitPluginBundle(irSplit, {
        stagingDir: stageSplit,
        splitSecretMcps: false,
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [urlSb.root] },
      });
      const emittedMf = JSON.parse(
        fs.readFileSync(path.join(stageSplit, "plugins/tls-demo/plugin.json"), "utf8"),
      );
      assert.equal(emittedMf.homepage, undefined, "http:// homepage must be omitted");
      assert.equal(emittedMf.author.url, undefined, "http:// author.url must be omitted");
      assert.equal(emittedMf.repository.url, "https://github.com/acme/tls-demo.git");

      const setupMd = fs.readFileSync(path.join(stageSplit, "MIGRATION_SETUP.md"), "utf8");
      assert.match(setupMd, /\| `tls-demo` \| `api` \|/);

      // Merge mode: v2 plugin CLAUDE.md + rules/style.md MUST be imported into claude-kit/rules/
      const irMerge = buildClaudeMigrationIr({
        sourceHome: urlSb.sourceHome,
        pluginsTarget: "merge",
      });
      const stageMerge = path.join(urlSb.root, "stage-merge");
      emitPluginBundle(irMerge, {
        stagingDir: stageMerge,
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [urlSb.root] },
      });
      assert.ok(fs.existsSync(path.join(stageMerge, "plugins/claude-kit/rules/AGENTS.md")));
      assert.ok(fs.existsSync(path.join(stageMerge, "plugins/claude-kit/rules/style.md")));

      // Dual-harness emitter also omits http:// and normalizes git+https://
      const dhStage = path.join(urlSb.root, "stage-dh");
      const irDh = buildClaudeMigrationIr({
        sourceHome: urlSb.sourceHome,
        projectDir: pDir,
        noGlobal: true,
      });
      emitDualHarnessOverlay(irDh, {
        stagingDir: dhStage,
        projectDir: pDir,
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [urlSb.root] },
      });
      const dhMf = JSON.parse(
        fs.readFileSync(path.join(dhStage, "dual-harness/.antigravity-plugin/plugin.json"), "utf8"),
      );
      assert.equal(dhMf.homepage, undefined);
      assert.equal(dhMf.author.url, undefined);
      assert.equal(dhMf.repository.url, "https://github.com/acme/tls-demo.git");
    } finally {
      urlSb.cleanup();
    }
  });
});
