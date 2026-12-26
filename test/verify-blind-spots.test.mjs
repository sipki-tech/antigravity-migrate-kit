import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { emitDualHarnessOverlay } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/dual-harness.mjs";
import { emitPluginBundle } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/plugin-bundle.mjs";
import { applyStagedMigration } from "../plugins/antigravity-migrate-kit/scripts/lib/lifecycle/apply.mjs";
import { buildAuditSummaryObject } from "../plugins/antigravity-migrate-kit/scripts/lib/lifecycle/report.mjs";
import { detectSemanticPortSignals } from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/markdown.mjs";
import { resolveExecutionContext } from "../plugins/antigravity-migrate-kit/scripts/lib/sandbox.mjs";
import { scanTextForSecrets } from "../plugins/antigravity-migrate-kit/scripts/lib/security/secrets.mjs";
import { buildClaudeMigrationIr } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/index.mjs";
import {
  lintPluginBlindSpots,
  lintStandaloneSkillsRoot,
} from "../plugins/antigravity-migrate-kit/scripts/lib/verify/blind-spots.mjs";
import { runThreeGateVerification } from "../plugins/antigravity-migrate-kit/scripts/lib/verify/validate-gate.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("Gate 2 blind-spot linter catches every agy 1.5.17–1.5.18 trap", () => {
  const sb = createTestSandbox("blind-spots-");
  after(() => sb.cleanup());

  it("flags grep_search, {a,b} globs, type: prompt, Stop loop bug, /sse, ${env:X}, bool background, BOM, symlink, invalid auth.json", () => {
    const badDir = path.join(sb.root, "bad-plugin");
    sb.writeJson(path.join(badDir, "plugin.json"), {
      name: "bad-plugin",
      version: "0.1.0",
      hooks: {}, // forbidden manifest key
    });
    sb.writeFile(
      path.join(badDir, "agents/bad-agent.md"),
      "---\nname: browser\nmodel: sonnet\ntools:\n  - grep_search\n  - Bash\n---\nBad agent\n",
    );
    sb.writeFile(
      path.join(badDir, "rules/globby.md"),
      '---\ntrigger: glob\nglobs: "src/**/*.{ts,tsx}"\n---\nRule\n',
    );
    sb.writeFile(
      path.join(badDir, "rules/agents.md"),
      "Lowercase agents.md without frontmatter fails!\n",
    );
    sb.writeFile(
      path.join(badDir, "skills/oversized/SKILL.md"),
      `\uFEFF---\nname: oversized\ndescription: too big\n---\n${"a".repeat(25_000)}\n`,
    );
    sb.writeFile(
      path.join(badDir, "scripts/stop.mjs"),
      'if (input.terminationReason === "model_stop") console.log(JSON.stringify({ decision: "continue" }));\n',
    );
    sb.writeJson(path.join(badDir, "hooks.json"), {
      g: {
        PreToolUse: [
          { matcher: "*", hooks: [{ type: "prompt", command: "node ${PLUGIN_ROOT}/x.mjs" }] },
        ],
        Stop: [{ type: "command", command: "node ./scripts/stop.mjs" }],
      },
    });
    sb.writeJson(path.join(badDir, "mcp_config.json"), {
      variables: [],
      mcpServers: {
        s1: {
          type: "sse",
          url: "https://example.com/sse",
          command: "${PLUGIN_ROOT}/srv.mjs",
          env: { K: "${env:SECRET}" },
          tools: { t1: { background: false } },
        },
      },
    });
    sb.writeJson(path.join(badDir, "auth.json"), {
      providers: { p1: { type: "magic_unsupported", delivery: "carrier_pigeon" } },
    });
    fs.symlinkSync("/tmp", path.join(badDir, "bad-link"));

    const res = lintPluginBlindSpots(badDir);
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    for (const expected of [
      "SYMLINK_FORBIDDEN",
      "UTF8_BOM_FORBIDDEN",
      "FORBIDDEN_MANIFEST_KEY",
      "AGENT_RESERVED_NAME",
      "AGENT_INVALID_MODEL",
      "AGENT_FORBIDDEN_TOOL",
      "AGENT_UNKNOWN_TOOL",
      "RULE_GLOB_BRACES",
      "RULE_MISSING_TRIGGER",
      "SKILL_EXCEEDS_24KB",
      "HOOK_PROMPT_CRASHES",
      "HOOK_PLUGIN_ROOT_VAR",
      "HOOK_STOP_LOWERCASE_REASON",
      "HOOK_STOP_MISSING_LOOP_GUARD",
      "MCP_ROOT_VARIABLES",
      "MCP_FORBIDDEN_TYPE",
      "MCP_LEGACY_SSE",
      "MCP_PLUGIN_ROOT_IN_COMMAND",
      "MCP_CLAUDE_ENV_SYNTAX",
      "MCP_BACKGROUND_BOOL",
      "AUTH_INVALID_TYPE",
      "AUTH_INVALID_DELIVERY",
    ]) {
      assert.ok(codes.has(expected), `Expected blind-spot linter to catch ${expected}`);
    }
  });

  it("catches agy 1.5.25-1.6.1 traps: MCP prefix >32/>=64/charset, dot/__pycache__, 0644 mcp_config, themes, and auth.json OAuth2", () => {
    const pDir = path.join(sb.root, "agy161-traps");
    sb.writeJson(path.join(pDir, "plugin.json"), {
      name: "demo-p",
      version: "1.0.0",
    });
    sb.writeFile(path.join(pDir, "skills/ok-skill/.gitignore"), "*.log\n");
    sb.writeFile(
      path.join(pDir, "skills/ok-skill/SKILL.md"),
      "---\nname: ok-skill\ndescription: Demo skill.\n---\nBody\n",
    );
    const mcpFile = sb.writeJson(path.join(pDir, "mcp_config.json"), {
      mcpServers: {
        "bad.dot": { url: "https://example.com/mcp" },
        ["x".repeat(25)]: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOK}" } },
        ["y".repeat(55)]: { url: "https://example.com/mcp" },
      },
    });
    if (process.platform !== "win32") fs.chmodSync(mcpFile, 0o644);
    sb.writeJson(path.join(pDir, "auth.json"), {
      providers: {
        p1: {
          type: "oauth2",
          additionalAllowedUnauthenticatedHTTPHosts: [""],
          oauth2: { authorizeUrl: "http://insecure.test/auth", tokenUrl: "https://ok.test/tok" },
        },
      },
    });
    sb.writeFile(path.join(pDir, "themes/README.md"), "# not json\n");

    const res = lintPluginBlindSpots(pDir);
    const errCodes = new Set(res.errors.map((e) => e.code));
    const warnCodes = new Set(res.warnings.map((w) => w.code));
    assert.ok(errCodes.has("MCP_PREFIX_INVALID_CHARSET"));
    assert.ok(errCodes.has("MCP_PREFIX_EXCEEDS_64"));
    assert.ok(errCodes.has("AUTH_INVALID_UNAUTH_HOSTS"));
    assert.ok(errCodes.has("AUTH_INSECURE_OAUTH_URL"));
    assert.ok(warnCodes.has("MCP_PREFIX_EXCEEDS_32"));
    assert.ok(warnCodes.has("BUNDLE_EXCLUDED_DOT_OR_PYCACHE"));
    assert.ok(warnCodes.has("THEME_NON_JSON"));
    if (process.platform !== "win32") {
      assert.ok(warnCodes.has("MCP_PERMISSIONS_TOO_OPEN"));
    }
  });

  it("enforces agy 1.6.4 auth.json strict keys/types/deliveries/optional and root-only agent contextProviders", () => {
    const pDir = path.join(sb.root, "agy164-auth-cp");
    sb.writeJson(path.join(pDir, "plugin.json"), { name: "auth-cp", version: "1.0.0" });
    sb.writeJson(path.join(pDir, "auth.json"), {
      bogusRoot: true,
      providers: {
        p1: { type: "bearer", delivery: "header", apiKey: {}, description: "bad", unknownProp: 1 },
        p2: { type: "basic", delivery: "file" },
        p3: { type: "oauth2", optional: true, domains: ["a.test"] },
        p4: {
          type: "api_key",
          delivery: "env",
          optional: true,
          domains: ["b.test"],
          clis: ["mycli"],
          identity: { field: "email" },
          basicAuthUsers: ["user"],
        },
      },
    });
    sb.writeFile(
      path.join(pDir, "agents/sub-cp.md"),
      "---\nname: sub-cp\ndescription: Subagent with contextProviders.\nsubagent: true\nmainAgent: false\ncontextProviders:\n  - git\ntools:\n  - read_file\n---\nBody\n",
    );

    const res = lintPluginBlindSpots(pDir);
    const errCodes = new Set(res.errors.map((e) => e.code));
    const warnCodes = new Set(res.warnings.map((w) => w.code));
    assert.ok(errCodes.has("AUTH_UNKNOWN_KEY"));
    assert.ok(errCodes.has("AUTH_UNKNOWN_PROVIDER_KEY"));
    assert.ok(errCodes.has("AUTH_INVALID_TYPE"));
    assert.ok(errCodes.has("AUTH_INVALID_DELIVERY"));
    assert.ok(errCodes.has("AUTH_OPTIONAL_ONLY_API_KEY"));
    assert.ok(warnCodes.has("AGENT_CONTEXT_PROVIDERS_ROOT_ONLY"));
    assert.equal(
      res.errors.some((e) => e.message.includes('provider "p4"')),
      false,
      "valid agy 1.6.4 api_key provider fields (clis, identity, basicAuthUsers, optional) must pass",
    );
  });

  it("blocks UNEXPECTED_DISABLE_MODEL_INVOCATION on apply, allows --slash-only-skills, catches MASS_DISABLE_MODEL_INVOCATION & stale paths, and reports 40 KB <skills> budget", () => {
    const dmiSb = createTestSandbox("dmi-budget-");
    try {
      dmiSb.writeFile(
        path.join(dmiSb.claudeDir, "skills/seo-audit/SKILL.md"),
        "---\nname: seo-audit\ndescription: Audit SEO tags.\n---\n# SEO Audit\n",
      );
      dmiSb.writeFile(
        path.join(dmiSb.claudeDir, "skills/normal-helper/SKILL.md"),
        "---\nname: normal-helper\ndescription: Helpful model-invocable skill.\n---\n# Helper\n",
      );

      const ctx = resolveExecutionContext({ sandbox: dmiSb.sandboxOut });
      const ir = buildClaudeMigrationIr({
        sourceHome: dmiSb.sourceHome,
        slashOnlySkills: ["seo-*"],
      });
      emitPluginBundle(ir, { stagingDir: ctx.stagingDir, writePolicy: ctx.writePolicy });

      // 1. Clean verify passes: seo-audit is explicitly slash-only, normal-helper is active
      const cleanVerify = runThreeGateVerification(ctx.stagingDir, { targetHome: ctx.targetHome });
      assert.equal(cleanVerify.ok, true, JSON.stringify(cleanVerify, null, 2));
      assert.equal(cleanVerify.skillsBudget.activeCount, 1);
      assert.equal(cleanVerify.skillsBudget.slashOnlyCount, 1);

      // 2. Tamper with normal-helper (simulate AI porter adding disable-model-invocation: true) -> MUST block apply!
      const helperMdPath = path.join(ctx.stagingDir, "skills/normal-helper/SKILL.md");
      fs.writeFileSync(
        helperMdPath,
        "---\nname: normal-helper\ndescription: Helpful model-invocable skill.\ndisable-model-invocation: true\n---\n# Helper\n",
      );
      const blockedApply = applyStagedMigration(ctx.stagingDir, ctx);
      assert.equal(blockedApply.ok, false);
      assert.equal(blockedApply.blockedByVerification, true);
      const allErrs = blockedApply.verification.gates.gate2BlindSpots.results.flatMap((r) => r.errors);
      assert.ok(allErrs.some((e) => e.code === "UNEXPECTED_DISABLE_MODEL_INVOCATION"));

      // 3. Stale .claude/skills/ path check in lintStandaloneSkillsRoot
      const staleRoot = path.join(dmiSb.root, "stale-skills");
      dmiSb.writeFile(
        path.join(staleRoot, "bad-path/SKILL.md"),
        "---\nname: bad-path\ndescription: Uses old path.\n---\nRun $HOME/.claude/skills/bad-path/run.sh\n",
      );
      const staleRes = lintStandaloneSkillsRoot(staleRoot);
      assert.ok(staleRes.warnings.some((w) => w.code === "SKILL_STALE_CLAUDE_PATH"));

      // 4. MASS_DISABLE_MODEL_INVOCATION when verifying target without staging-manifest.json
      const massRoot = path.join(dmiSb.root, "mass-dmi-skills");
      for (let i = 1; i <= 12; i += 1) {
        const dmiLine = i <= 10 ? "disable-model-invocation: true\n" : "";
        dmiSb.writeFile(
          path.join(massRoot, `sk-${i}/SKILL.md`),
          `---\nname: sk-${i}\ndescription: Skill ${i}\n${dmiLine}---\nBody ${i}\n`,
        );
      }
      const massVerify = runThreeGateVerification(massRoot);
      assert.equal(massVerify.ok, false);
      const massWarns = massVerify.gates.gate2BlindSpots.results.flatMap((r) => r.warnings);
      assert.ok(massWarns.some((w) => w.code === "MASS_DISABLE_MODEL_INVOCATION"));

      // 5. <skills> 40 KB catalog budget overflow in report.mjs and verify (--allow-skills-budget-overflow)
      const budgetSb = createTestSandbox("catalog-budget-");
      try {
        const longDesc = "Detailed skill guidance ".repeat(35).trim();
        for (let i = 1; i <= 55; i += 1) {
          budgetSb.writeFile(
            path.join(budgetSb.claudeDir, `skills/suite-${i}/SKILL.md`),
            `---\nname: suite-${i}\ndescription: ${longDesc}\n---\n# Suite ${i}\n`,
          );
        }
        const bIr = buildClaudeMigrationIr({ sourceHome: budgetSb.sourceHome });
        const summary = buildAuditSummaryObject(bIr);
        assert.equal(summary.skills.budget.withinCatalogBudget, false);
        assert.ok(summary.skills.budget.projectedTotalActiveBytes > 40_000);
        assert.ok(summary.skills.budget.topSuiteContributors.length > 0);
        assert.ok(summary.warnings.some((w) => w.code === "SKILLS_CATALOG_BUDGET_OVERFLOW"));

        const bCtx = resolveExecutionContext({ sandbox: budgetSb.sandboxOut });
        emitPluginBundle(bIr, { stagingDir: bCtx.stagingDir, writePolicy: bCtx.writePolicy });
        const vBlocked = runThreeGateVerification(bCtx.stagingDir, { targetHome: bCtx.targetHome });
        assert.equal(vBlocked.ok, false);
        assert.equal(vBlocked.skillsBudget.withinCatalogBudget, false);
        const bWarns = vBlocked.gates.gate2BlindSpots.results.flatMap((r) => r.warnings);
        assert.ok(bWarns.some((w) => w.code === "STAGED_SKILLS_CATALOG_EXCEEDS_40KB"));

        const vAllowed = runThreeGateVerification(bCtx.stagingDir, {
          targetHome: bCtx.targetHome,
          allowSkillsBudgetOverflow: true,
        });
        assert.equal(vAllowed.ok, true, JSON.stringify(vAllowed, null, 2));
        assert.equal(vAllowed.skillsBudget.allowOverflow, true);
      } finally {
        budgetSb.cleanup();
      }

      // 6. WARN 6 + NIT 13/14: validate-gate scopes dualHarness flag when both manifests exist, and report respects memoryMode + coreGlobalCount
      const bothSb = createTestSandbox("both-verify-scope-");
      try {
        bothSb.writeFile(path.join(bothSb.claudeDir, "CLAUDE.md"), "# Global rule\n");
        bothSb.writeFile(path.join(bothSb.projectDir, "CLAUDE.md"), "# Project rule\n");
        const irOff = buildClaudeMigrationIr({
          sourceHome: bothSb.sourceHome,
          projectDir: bothSb.projectDir,
          memoryMode: "off",
        });
        const sumOff = buildAuditSummaryObject(irOff);
        assert.equal(sumOff.skills.coreGlobalCount, 0);
        assert.equal(sumOff.skills.budget.stagedActiveCount, 0);

        const bothCtx = resolveExecutionContext({ sandbox: bothSb.sandboxOut });
        emitPluginBundle(irOff, { stagingDir: bothCtx.stagingDir, writePolicy: bothCtx.writePolicy });
        emitDualHarnessOverlay(irOff, {
          stagingDir: bothCtx.stagingDir,
          projectDir: bothSb.projectDir,
          writePolicy: bothCtx.writePolicy,
        });

        const vBundleOnly = runThreeGateVerification(bothCtx.stagingDir, {
          dualHarness: false,
          targetHome: bothCtx.targetHome,
        });
        assert.equal(vBundleOnly.ok, true);
        assert.equal(vBundleOnly.pluginsChecked, 1);
        assert.equal(vBundleOnly.workspacesChecked, 0);

        const vDhOnly = runThreeGateVerification(bothCtx.stagingDir, {
          dualHarness: true,
          targetHome: bothCtx.targetHome,
        });
        assert.equal(vDhOnly.ok, true);
        assert.equal(vDhOnly.pluginsChecked, 0);
        assert.equal(vDhOnly.workspacesChecked, 1);
      } finally {
        bothSb.cleanup();
      }
    } finally {
      dmiSb.cleanup();
    }
  });

  it("exempts shell command substitution, doc credential format placeholders, and migrated-memory archive from false positives", () => {
    const fpSb = createTestSandbox("fp-gates-");
    try {
      const envKey = ["PLANE", "TOKEN"].join("_");
      const mozKey = ["MOZ", "API", "KEY"].join("_");
      const okText = [
        `${envKey}=$(security find-generic-password -s app -a tok -w)`,
        `# export ${mozKey}="accessId:secret"`,
      ].join("\n");
      assert.deepEqual(scanTextForSecrets(okText, "SKILL.md"), []);

      const realKey = ["live", "9f8e7d6c5b4a3210"].join("_");
      assert.equal(scanTextForSecrets(`${envKey}="${realKey}"`, "SKILL.md").length, 1);

      const memRoot = path.join(fpSb.root, "mem-skills");
      fpSb.writeFile(
        path.join(memRoot, "migrated-memory/SKILL.md"),
        "---\nname: migrated-memory\ndescription: Historical Claude Code memory archive.\n---\nRead references/p/note.md\n",
      );
      fpSb.writeFile(
        path.join(memRoot, "migrated-memory/references/p/note.md"),
        "# Historical Note\nPreviously stored under ~/.claude/skills/old-skill/.\n",
      );
      const memRes = lintStandaloneSkillsRoot(memRoot);
      assert.equal(memRes.ok, true);
      assert.equal(memRes.warnings.some((w) => w.code === "SKILL_STALE_CLAUDE_PATH"), false);
    } finally {
      fpSb.cleanup();
    }
  });

  it("catches AGENT_STALE_CLAUDE_PATH and positive SKILL_FORBIDDEN_GREP_SEARCH_PROSE while ignoring negative disclaimers", () => {
    const pDir = path.join(sb.root, "agent-stale-grep-prose");
    sb.writeJson(path.join(pDir, "plugin.json"), { name: "stale-grep", version: "1.0.0" });
    sb.writeFile(
      path.join(pDir, "agents/stale-agent.md"),
      '---\nname: stale-agent\ndescription: Agent with stale path.\nsubagent: true\nmainAgent: false\ntools:\n  - read_file\n---\nRun "$HOME/.claude/skills/foo/run.sh".\n',
    );
    sb.writeFile(
      path.join(pDir, "skills/bad-grep/SKILL.md"),
      "---\nname: bad-grep\ndescription: Skill instructing grep_search.\n---\nUse `grep_search` to find all callers.\n",
    );
    sb.writeFile(
      path.join(pDir, "skills/good-disclaimer/SKILL.md"),
      "---\nname: good-disclaimer\ndescription: Skill with negative disclaimer.\n---\nSearch via `run_command` (`rg`) (never `grep_search`).\n```txt\ngrep_search inside fence is fine\n```\n",
    );

    const res = lintPluginBlindSpots(pDir);
    assert.ok(res.warnings.some((w) => w.code === "AGENT_STALE_CLAUDE_PATH"));
    assert.ok(
      res.warnings.some(
        (w) => w.code === "SKILL_FORBIDDEN_GREP_SEARCH_PROSE" && w.file === "skills/bad-grep/SKILL.md",
      ),
    );
    assert.equal(
      res.warnings.some(
        (w) =>
          w.code === "SKILL_FORBIDDEN_GREP_SEARCH_PROSE" &&
          w.file === "skills/good-disclaimer/SKILL.md",
      ),
      false,
      "negative disclaimer and fenced block must not false-trigger",
    );

    assert.ok(detectSemanticPortSignals("Call grep_search on src/.").includes("claude-tool-prose-reference"));
    assert.ok(detectSemanticPortSignals("Use semantic_search to explore.").includes("claude-tool-prose-reference"));
    assert.deepEqual(detectSemanticPortSignals("Run rg via run_command (never grep_search)."), []);
  });
});
