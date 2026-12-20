import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { mergeCliSettingsPermissions } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/cli-settings.mjs";
import { runAgy } from "../plugins/antigravity-migrate-kit/scripts/lib/sandbox.mjs";
import { runThreeGateVerification } from "../plugins/antigravity-migrate-kit/scripts/lib/verify/validate-gate.mjs";
import { CLI_PATH, createTestSandbox, PLUGIN_ROOT } from "./helpers/sandbox.mjs";

function runCliSubprocess(args, extraEnv = {}) {
  const env = { ...process.env, MIGRATE_KIT_TEST_MODE: "1", ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
}

describe("lifecycle e2e: isolated sandbox stage -> verify -> apply -> rollback & agy validate", () => {
  const sb = createTestSandbox("lifecycle-e2e-");
  after(() => sb.cleanup());

  it("validates our own antigravity-migrate-kit plugin payload with all 3 gates (0 errors, 0 warnings)", () => {
    const res = runThreeGateVerification(PLUGIN_ROOT, {
      singlePluginDir: true,
      strictWarnings: true,
      targetHome: path.join(sb.root, "validate-home"),
    });
    assert.equal(res.ok, true, JSON.stringify(res, null, 2));
    assert.equal(res.errorCount, 0);
    assert.equal(res.warningCount, 0);
    assert.equal(res.gates.gate3SecretLeakGate.leaks.length, 0);
  });

  it("refuses bare apply without --sandbox/--live and refuses symlinked settings.json (#1275)", () => {
    const bare = runCliSubprocess(["apply", sb.sandboxOut]);
    assert.notEqual(bare.status, 0);
    assert.match(bare.stderr, /SAFETY BLOCK/);

    const realSettings = sb.writeJson(path.join(sb.root, "real-settings.json"), {});
    const symSettings = path.join(sb.root, "sym-settings.json");
    fs.symlinkSync(realSettings, symSettings);
    assert.throws(
      () =>
        mergeCliSettingsPermissions(symSettings, { allow: ["mcp(pencil/*)"] }, {
          writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [sb.root] },
        }),
      /SYMLINK REFUSAL/,
    );
  });

  it("runs complete isolated audit -> stage -> verify -> apply --sandbox -> agy plugin list -> rollback -> idempotent rollback", () => {
    // Populate realistic synthetic Claude home
    sb.writeFile(path.join(sb.claudeDir, "CLAUDE.md"), "# User Rules\nAlways write tests.\n");
    sb.writeFile(
      path.join(sb.claudeDir, "skills/hello-skill/SKILL.md"),
      "---\nname: hello-skill\ndescription: Greets users cleanly.\n---\n# Hello\nSay hi.\n",
    );
    sb.writeFile(
      path.join(sb.claudeDir, "agents/seo-test.md"),
      "---\nname: seo-test\ndescription: SEO checker.\nmodel: sonnet\nmaxTurns: 15\ntools: Read, Glob, Grep, WebSearch # comment\n---\nAudit SEO.\n",
    );
    sb.writeJson(path.join(sb.claudeDir, "settings.json"), {
      permissions: { allow: ["mcp__pencil", "Bash(git status *)"] },
    });
    sb.writeJson(sb.claudeJson, {
      oauthAccount: { emailAddress: "blocked@example.com" },
      mcpServers: {
        cloudflare: { type: "http", url: "https://mcp.cloudflare.com/mcp" },
        social: {
          type: "http",
          url: "https://social.example.com/mcp",
          headers: { Authorization: ["Bearer", "synthetic_token_abc123456789"].join(" ") },
        },
      },
    });
    // Blocked file must never break audit or get copied!
    sb.writeFile(path.join(sb.claudeDir, ".credentials.json"), '{"accessToken":"never-read"}');

    // 1. Audit
    const auditRes = runCliSubprocess(["audit", "--source-home", sb.sourceHome, "--json"]);
    assert.equal(auditRes.status, 0, auditRes.stderr);
    const auditObj = JSON.parse(auditRes.stdout);
    assert.equal(auditObj.agents.total, 1);
    assert.ok(auditObj.source.topEntries.hardBlocked.includes(".credentials.json"));

    // 2. Stage into isolated sandbox
    const stageRes = runCliSubprocess([
      "stage",
      "--source-home",
      sb.sourceHome,
      "--sandbox",
      sb.sandboxOut,
      "--prepare-smoke-workspace",
      "--json",
    ]);
    assert.equal(stageRes.status, 0, stageRes.stderr);
    const stagingDir = path.join(sb.sandboxOut, "staging");

    // 3. Verify all 3 gates (read-only verify must NOT create <sandbox>/home!)
    const sandboxHome = path.join(sb.sandboxOut, "home");
    const verifyRes = runCliSubprocess(["verify", stagingDir, "--sandbox", sb.sandboxOut, "--json"]);
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    assert.equal(fs.existsSync(sandboxHome), false, "read-only verify must not create <sandbox>/home");
    const verifyObj = JSON.parse(verifyRes.stdout);
    assert.equal(verifyObj.ok, true);
    assert.equal(verifyObj.pluginsChecked, 2);
    assert.equal(verifyObj.gates.gate3SecretLeakGate.leaks.length, 0);
    if (process.platform !== "win32") {
      const mcpMode = fs.statSync(path.join(stagingDir, "claude-mcp/mcp_config.json")).mode & 0o777;
      assert.equal(mcpMode, 0o600, "emitted mcp_config.json must have 0600 permissions");
    }

    // 4. Apply inside isolated sandbox (HOME=<sandbox>/home — 0 bytes in real ~/.gemini!)
    const applyRes = runCliSubprocess([
      "apply",
      stagingDir,
      "--sandbox",
      sb.sandboxOut,
      "--apply-cli-settings",
      "--json",
    ]);
    assert.equal(applyRes.status, 0, applyRes.stdout + applyRes.stderr);
    const applyObj = JSON.parse(applyRes.stdout);
    assert.equal(applyObj.ok, true);
    assert.equal(applyObj.mode, "sandbox");
    assert.equal(applyObj.installedPlugins.length, 2);

    const mergedSettingsPath = path.join(sandboxHome, ".gemini/antigravity-cli/settings.json");
    assert.ok(fs.existsSync(mergedSettingsPath));
    const mergedSettings = JSON.parse(fs.readFileSync(mergedSettingsPath, "utf8"));
    assert.ok(mergedSettings.permissions.allow.includes("mcp(pencil/*)"));
    assert.ok(mergedSettings.permissions.allow.includes("command(git status)"));

    // Check isolated `HOME=<sandbox>/home agy plugin list --json` when agy is available!
    const listProbe = runAgy(["plugin", "list", "--json"], { targetHome: sandboxHome });
    if (listProbe.available) {
      assert.equal(listProbe.status, 0, listProbe.stderr);
      const listArr = JSON.parse(listProbe.stdout);
      const names = listArr.map((p) => p.name);
      assert.ok(names.includes("claude-kit"), `Expected claude-kit in ${names}`);
      assert.ok(names.includes("claude-mcp"), `Expected claude-mcp in ${names}`);
    }

    // 5. Rollback dry-run -> rollback -> idempotent second rollback
    const rbDry = runCliSubprocess(["rollback", "latest", "--sandbox", sb.sandboxOut, "--dry-run", "--json"]);
    assert.equal(rbDry.status, 0, rbDry.stderr);
    assert.equal(JSON.parse(rbDry.stdout).driftedItems.length, 0);

    const rb1 = runCliSubprocess(["rollback", "latest", "--sandbox", sb.sandboxOut, "--json"]);
    assert.equal(rb1.status, 0, rb1.stderr);
    assert.equal(JSON.parse(rb1.stdout).ok, true);
    assert.equal(fs.existsSync(path.join(sandboxHome, ".gemini/config/plugins/claude-kit")), false);

    const rb2 = runCliSubprocess(["rollback", "latest", "--sandbox", sb.sandboxOut, "--json"]);
    assert.equal(rb2.status, 0, rb2.stderr);
    assert.equal(JSON.parse(rb2.stdout).alreadyRolledBack, true);
  });
});
