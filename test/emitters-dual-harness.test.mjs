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
});
