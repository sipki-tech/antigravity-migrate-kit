import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { emitStandaloneSkills } from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/standalone-skills.mjs";
import { discoverClaudeEnvironment } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/discover.mjs";
import { buildClaudeMigrationIr } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/index.mjs";
import {
  convertClaudeRules,
  expandBraceGlob,
} from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/rules.mjs";
import { convertClaudeSkillsAndCommands } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/skills.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("rules, skills, and commands converters", () => {
  const sb = createTestSandbox("rules-skills-");
  after(() => sb.cleanup());

  it("expands nested {a,b} brace globs into flat Antigravity CSV globs", () => {
    const out = expandBraceGlob("src/**/*.{ts,tsx}");
    assert.deepEqual(out, ["src/**/*.ts", "src/**/*.tsx"]);
    const nested = expandBraceGlob("{apps,libs}/**/*.{js,mjs}");
    assert.equal(nested.length, 4);
    assert.ok(nested.every((p) => !p.includes("{") && !p.includes("}")));
  });

  it("converts global CLAUDE.md, project CLAUDE.local.md, subdir CLAUDE.md, and nested rules/", () => {
    sb.writeFile(path.join(sb.claudeDir, "CLAUDE.md"), "# Global Instructions\nUse strict types.\n");
    sb.writeFile(path.join(sb.projectDir, "CLAUDE.md"), "# Repo Rules\n");
    sb.writeFile(path.join(sb.projectDir, "CLAUDE.local.md"), "# Personal local notes\n");
    sb.writeFile(path.join(sb.projectDir, "packages/api/CLAUDE.md"), "# API package rules\n");
    sb.writeFile(
      path.join(sb.projectDir, ".claude/rules/frontend/react.md"),
      "---\npaths:\n  - src/**/*.{ts,tsx}\n---\nAlways use functional components.\n",
    );

    const disc = discoverClaudeEnvironment({
      sourceHome: sb.sourceHome,
      projectDir: sb.projectDir,
    });
    const res = convertClaudeRules(disc);
    assert.equal(res.globalRules.length, 1);
    assert.equal(res.globalRules[0].targetRelPath, "rules/AGENTS.md");
    assert.equal(res.globalRules[0].isPlainAgentsMd, true);

    const localRule = res.projectRules.find((r) => r.targetRelPath === ".agents/rules/local.md");
    assert.ok(localRule);
    assert.equal(localRule.gitExclude, true);

    const subRule = res.projectRules.find((r) => r.globs === "packages/api/**");
    assert.ok(subRule);

    const reactRule = res.projectRules.find((r) => r.targetRelPath === ".agents/rules/frontend-react.md");
    assert.ok(reactRule);
    assert.equal(reactRule.trigger, "glob");
    assert.equal(reactRule.globs, "src/**/*.ts, src/**/*.tsx");
  });

  it("converts skills, commands, symlinks (materialize vs skip-shared), and context: fork", () => {
    // Shared skill inside ~/.agents/skills + symlink inside ~/.claude/skills
    fs.mkdirSync(path.join(sb.claudeDir, "skills"), { recursive: true });
    const sharedDir = path.join(sb.sharedAgentsSkills, "shared-ux");
    sb.writeFile(
      path.join(sharedDir, "SKILL.md"),
      "---\nname: shared-ux\ndescription: UX helper\n---\n# UX\n",
    );
    fs.symlinkSync(sharedDir, path.join(sb.claudeDir, "skills/shared-ux"));
    // Broken symlink + non-dir pin file
    fs.symlinkSync("/nonexistent/target/broken", path.join(sb.claudeDir, "skills/broken-link"));
    sb.writeFile(path.join(sb.claudeDir, "skills/.pins.txt"), "pin1\n");

    // Skill with user-invocable: false & context: fork & >19.5KB body
    const huge = "line of reference text\n".repeat(1200);
    sb.writeFile(
      path.join(sb.claudeDir, "skills/big-fork/SKILL.md"),
      `---\nname: Big Fork\ndescription: Heavy analyzer\nuser-invocable: false\ncontext: fork\nallowed-tools: Read, Grep\n---\n# Big\n\n## Goal\nDo work.\n\n## Big Ref\n${huge}`,
    );

    // Nested command -> slash-only skill
    sb.writeFile(
      path.join(sb.claudeDir, "commands/ops/deploy.md"),
      "---\ndescription: Deploy app\nargument-hint: <env>\n---\nDeploy to $0 with !`git rev-parse HEAD`.\n",
    );

    const disc = discoverClaudeEnvironment({ sourceHome: sb.sourceHome });

    const mat = convertClaudeSkillsAndCommands(disc, { symlinksMode: "materialize" });
    assert.ok(mat.skills.some((s) => s.name === "shared-ux" && s.isSymlink));
    const big = mat.skills.find((s) => s.name === "big-fork");
    assert.ok(big);
    assert.equal(big.frontmatter["disable-slash-command"], true);
    assert.equal(big.wasSplit, true);
    assert.ok(big.finalBodyBytes <= 19_500);
    assert.equal(mat.synthesizedAgents.length, 1);
    assert.equal(mat.synthesizedAgents[0].name, "big-fork-worker");

    const deployCmd = mat.skills.find((s) => s.name === "ops-deploy");
    assert.ok(deployCmd);
    assert.equal(deployCmd.frontmatter["disable-model-invocation"], true);
    assert.match(deployCmd.skillMdContent, /## Input Parameters/);
    assert.ok(mat.aiQueue.some((q) => q.name === "ops-deploy"));
    assert.ok(mat.skipped.some((s) => s.reason === "BROKEN_SYMLINK"));
    assert.ok(mat.skipped.some((s) => s.reason === "NON_DIRECTORY_FILE"));

    // skip-shared mode should skip the ~/.agents/skills symlink
    const skipShared = convertClaudeSkillsAndCommands(disc, { symlinksMode: "skip-shared" });
    assert.equal(skipShared.skills.some((s) => s.name === "shared-ux"), false);
    assert.ok(skipShared.skipped.some((s) => s.reason === "SKIP_SHARED_AGENTS_SYMLINK"));
  });

  it("rewrites self-skill ${CLAUDE_PLUGIN_ROOT} paths, loads both CLAUDE.md & .claude/CLAUDE.md, and guards workspace @includes", () => {
    const subSb = createTestSandbox("rules-skills-v020-");
    try {
      subSb.writeFile(
        path.join(subSb.projectDir, "CLAUDE.md"),
        "# Root Rules\nSee @~/outside.md and @../escape.md and @./local.md.\n",
      );
      subSb.writeFile(path.join(subSb.projectDir, "local.md"), "# Local doc\n");
      subSb.writeFile(path.join(subSb.projectDir, ".claude/CLAUDE.md"), "# Dot Claude Rules\n");
      subSb.writeFile(
        path.join(subSb.claudeDir, "skills/ui-pro/SKILL.md"),
        "---\nname: ui-pro\ndescription: UI tool\nallowed-tools: Read, Bash\n---\nRun python3 ${CLAUDE_PLUGIN_ROOT}/.claude/skills/ui-pro/scripts/search.py\n",
      );

      const disc = discoverClaudeEnvironment({
        sourceHome: subSb.sourceHome,
        projectDir: subSb.projectDir,
      });
      const rulesRes = convertClaudeRules(disc);
      assert.ok(rulesRes.projectRules.some((r) => r.targetRelPath === "AGENTS.md"));
      assert.ok(rulesRes.projectRules.some((r) => r.targetRelPath === ".agents/rules/claude-dot-claude.md"));
      const rootRule = rulesRes.projectRules.find((r) => r.targetRelPath === "AGENTS.md");
      assert.doesNotMatch(rootRule.content, /@\[outside\.md\]/);
      assert.doesNotMatch(rootRule.content, /@\[escape\.md\]/);
      assert.match(rootRule.content, /@\[local\.md\]\(\.\/local\.md\)/);

      const skRes = convertClaudeSkillsAndCommands(disc);
      const uiSkill = skRes.skills.find((s) => s.name === "ui-pro");
      assert.ok(uiSkill);
      assert.match(uiSkill.skillMdContent, /python3 scripts\/search\.py/);
      // allowed-tools WITHOUT context: fork must NOT synthesize a spurious -worker agent!
      assert.equal(skRes.synthesizedAgents.length, 0);
    } finally {
      subSb.cleanup();
    }
  });

  it("resolves ~/.agents/skills overlap by content identity, skips synced, preserves existing Gemini skills, and rewrites cross-skill paths in SKILL.md + references/*.md only", () => {
    const ovSb = createTestSandbox("overlap-rewrite-");
    try {
      // 1. Identical non-symlink copy of unslop -> skipped under skip-shared & routed to ~/.agents/skills/unslop
      const unslopMd = "---\nname: unslop\ndescription: Polish UI\n---\n# Unslop\nClean layout.\n";
      ovSb.writeFile(path.join(ovSb.sharedAgentsSkills, "unslop/SKILL.md"), unslopMd);
      ovSb.writeFile(path.join(ovSb.claudeDir, "skills/unslop/SKILL.md"), `\uFEFF${unslopMd.replace(/\n/g, "\r\n")}`);

      // 2. Oversized unrelated skill in ~/.agents/skills/ -> triggers SHARED_SKILL_OVER_24KB during global scan
      ovSb.writeFile(
        path.join(ovSb.sharedAgentsSkills, "giant-shared/SKILL.md"),
        `---\nname: giant-shared\ndescription: Huge\n---\n${"x".repeat(25_000)}\n`,
      );

      // 3. Distinct non-symlink seo -> NEVER skipped, renamed to claude-seo, cross-skill paths rewritten
      ovSb.writeFile(
        path.join(ovSb.sharedAgentsSkills, "seo/SKILL.md"),
        "---\nname: seo\ndescription: Generic SEO skill in agents\n---\n# Agents SEO\n",
      );
      ovSb.writeFile(
        path.join(ovSb.claudeDir, "skills/seo/SKILL.md"),
        `---\nname: seo\ndescription: Deep SEO suite\n---\nRun "$HOME/.claude/skills/seo/bin/claude-seo" and "${ovSb.sourceHome}/.claude/skills/seo/check" and ~/.claude/skills/unslop/SKILL.md\n`,
      );
      ovSb.writeFile(
        path.join(ovSb.claudeDir, "skills/seo/references/guide.md"),
        "Invoke $HOME/.claude/skills/seo/bin/claude-seo --audit\n",
      );
      ovSb.writeFile(
        path.join(ovSb.claudeDir, "skills/seo/scripts/helper.py"),
        'DEFAULT_PATH = "$HOME/.claude/skills/seo/bin/claude-seo"\n',
      );

      // 4. Built-in ~/.claude/skills/synced without SKILL.md -> SKIP_CLAUDE_SYNCED_BUILTIN_CACHE
      fs.mkdirSync(path.join(ovSb.claudeDir, "skills/synced/nested"), { recursive: true });

      // 5. Pre-existing unrelated ~/.gemini/config/skills/skill-creator -> disambiguated, never clobbered
      ovSb.writeFile(
        path.join(ovSb.existingGemini, "config/skills/skill-creator/SKILL.md"),
        "---\nname: skill-creator\ndescription: Built-in Gemini skill creator\n---\n# Gemini Original\n",
      );
      ovSb.writeFile(
        path.join(ovSb.claudeDir, "skills/skill-creator/SKILL.md"),
        "---\nname: skill-creator\ndescription: Claude custom skill creator\n---\n# Claude Custom\n",
      );

      // 6. External repo symlink (outside ~/.agents/skills/) -> materialized even under skip-shared
      const extRepoSkill = path.join(ovSb.root, "ext-repo/ext-tool");
      ovSb.writeFile(
        path.join(extRepoSkill, "SKILL.md"),
        "---\nname: ext-tool\ndescription: External repo skill\n---\n# Ext\n",
      );
      fs.symlinkSync(extRepoSkill, path.join(ovSb.claudeDir, "skills/ext-tool"));

      const disc = discoverClaudeEnvironment({ sourceHome: ovSb.sourceHome });
      const res = convertClaudeSkillsAndCommands(disc, {
        symlinksMode: "skip-shared",
        skillsTarget: "standalone",
        slashOnlySkills: ["ext-*"],
      });

      assert.ok(res.skipped.some((s) => s.name === "unslop" && s.reason === "SKIP_SHARED_AGENTS_IDENTICAL_COPY"));
      assert.ok(res.skipped.some((s) => s.name === "synced" && s.reason === "SKIP_CLAUDE_SYNCED_BUILTIN_CACHE"));
      assert.equal(res.warnings.filter((w) => w.code === "SHARED_SKILLS_SKIPPED_SUMMARY").length, 1);
      assert.ok(res.warnings.some((w) => w.code === "SHARED_SKILL_OVER_24KB" && w.name === "giant-shared"));
      assert.ok(res.warnings.some((w) => w.code === "SKILL_RENAMED_SHARED_COLLISION" && w.renamedTo === "claude-seo"));
      assert.ok(
        res.warnings.some(
          (w) => w.code === "SKILL_COLLIDES_EXISTING_GEMINI_SKILL" && w.renamedTo === "claude-skill-creator",
        ),
      );
      assert.equal(res.skillRenameMap.seo, "claude-seo");
      assert.equal(res.externalRepoSymlinksMaterialized.length, 1);
      assert.equal(res.externalRepoSymlinksMaterialized[0].name, "ext-tool");

      const seoSk = res.skills.find((s) => s.name === "claude-seo");
      assert.ok(seoSk);
      assert.match(seoSk.skillMdContent, /"\$HOME\/\.gemini\/config\/skills\/claude-seo\/bin\/claude-seo"/);
      assert.match(seoSk.skillMdContent, /"\$HOME\/\.gemini\/config\/skills\/claude-seo\/check"/);
      assert.match(seoSk.skillMdContent, /~\/\.agents\/skills\/unslop\/SKILL\.md/);

      const extSk = res.skills.find((s) => s.name === "ext-tool");
      assert.equal(extSk.frontmatter["disable-model-invocation"], true);
      assert.equal(extSk.explicitSlashOnly, true);
      assert.equal(extSk.sourceHadDisableModelInvocation, false);

      // Emit standalone skills & verify references/guide.md rewritten while scripts/helper.py stays untouched
      const outDir = path.join(ovSb.root, "staged-out");
      emitStandaloneSkills(res.skills, {
        stagingDir: outDir,
        subDir: "skills",
        writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [ovSb.root] },
      });
      const guideText = fs.readFileSync(path.join(outDir, "skills/claude-seo/references/guide.md"), "utf8");
      const pyText = fs.readFileSync(path.join(outDir, "skills/claude-seo/scripts/helper.py"), "utf8");
      assert.match(guideText, /\$HOME\/\.gemini\/config\/skills\/claude-seo\/bin\/claude-seo/);
      assert.match(pyText, /\$HOME\/\.claude\/skills\/seo\/bin\/claude-seo/, "code files must not be modified");
    } finally {
      ovSb.cleanup();
    }
  });

  it("prevents standalone re-run duplication, rewrites foreign homes & globs, isolates global/project routes, disambiguates colliding commands, and queues only residual path signals", () => {
    const regSb = createTestSandbox("audit-blockers-skills-");
    try {
      // Blocker 1: Re-running migration on a skill that was already migrated (path-rewritten + >19.5KB split)
      const hugeRef = "detailed checklist item\n".repeat(1200);
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/big-migrated/SKILL.md"),
        `---\nname: big-migrated\ndescription: Large checklist skill\n---\n# Big Migrated\n\n## Goal\nRun "$HOME/.claude/skills/big-migrated/bin/run".\n\n## Huge Ref\n${hugeRef}`,
      );
      // First pass emits into ~/.gemini/config/skills/big-migrated
      const disc1 = discoverClaudeEnvironment({ sourceHome: regSb.sourceHome });
      const res1 = convertClaudeSkillsAndCommands(disc1, { skillsTarget: "standalone" });
      const firstSkill = res1.skills.find((s) => s.name === "big-migrated");
      assert.equal(firstSkill.wasSplit, true);
      regSb.writeFile(
        path.join(regSb.existingGemini, "config/skills/big-migrated/SKILL.md"),
        firstSkill.skillMdContent,
      );
      // Second pass WITHOUT backup receipt must STILL recognize same skill and NOT duplicate to claude-big-migrated!
      const disc2 = discoverClaudeEnvironment({ sourceHome: regSb.sourceHome });
      const res2 = convertClaudeSkillsAndCommands(disc2, { skillsTarget: "standalone" });
      assert.ok(res2.skills.some((s) => s.name === "big-migrated"));
      assert.equal(res2.skills.some((s) => s.name === "claude-big-migrated"), false);
      assert.equal(res2.warnings.some((w) => w.code === "SKILL_COLLIDES_EXISTING_GEMINI_SKILL" && w.originalName === "big-migrated"), false);

      // Blocker 1(a): Backup receipt managedMigrateKitSkills also marks skill as managed even if body changed
      regSb.writeFile(
        path.join(regSb.existingGemini, "config/skills/managed-skill/SKILL.md"),
        "---\nname: managed-skill\ndescription: Previous version description\n---\n# Old Version\n",
      );
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/managed-skill/SKILL.md"),
        "---\nname: managed-skill\ndescription: Updated version description\n---\n# New Version\n",
      );
      const receiptPath = regSb.writeJson(
        path.join(regSb.sourceHome, ".antigravity-migrate-backups/2026-12-26/migration-manifest.json"),
        {
          version: "2",
          rolledBackAt: null,
          skills: [
            {
              name: "managed-skill",
              scope: "standalone",
              dstSkillDir: path.join(regSb.existingGemini, "config/skills/managed-skill"),
            },
          ],
        },
      );
      regSb.writeJson(path.join(regSb.sourceHome, ".antigravity-migrate-backups/latest.json"), {
        timestamp: "2026-12-26",
        receiptPath,
      });

      // Blocker 2 + NIT 15: Foreign home paths, globs, $VAR, clean post-rewrite aiQueue, and residual stale path signal
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/foreign-paths/SKILL.md"),
        '---\nname: foreign-paths\ndescription: Foreign home & glob rewrites\n---\nRun /Users/alice/.claude/skills/foreign-paths/run.sh and /home/ci/.claude/skills/foreign-paths/check and ls ~/.claude/skills/* and cat "$HOME/.claude/skills/$SKILL/SKILL.md" and ${CLAUDE_SKILL_DIR}/local.sh\n',
      );
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/residual-stale/SKILL.md"),
        "---\nname: residual-stale\ndescription: Residual stale path\n---\nUri file:///Users/alice/.claude/skills/x/a.md\n",
      );

      // WARN 5: Project skill with same name must NOT overwrite global route when rewriting global skill
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/shared-name/SKILL.md"),
        "---\nname: shared-name\ndescription: Global skill\n---\n# Global\n",
      );
      regSb.writeFile(
        path.join(regSb.claudeDir, "skills/global-caller/SKILL.md"),
        "---\nname: global-caller\ndescription: Calls global shared-name\n---\nUse ~/.claude/skills/shared-name/run.sh\n",
      );
      regSb.writeFile(
        path.join(regSb.projectDir, ".claude/skills/shared-name/SKILL.md"),
        "---\nname: shared-name\ndescription: Project override\n---\n# Project\n",
      );
      regSb.writeFile(
        path.join(regSb.projectDir, ".claude/skills/project-caller/SKILL.md"),
        "---\nname: project-caller\ndescription: Calls project shared-name\n---\nUse ~/.claude/skills/shared-name/run.sh\n",
      );

      // WARN 7: Global command colliding with unrelated pre-existing ~/.gemini/config/skills/deploy
      regSb.writeFile(
        path.join(regSb.existingGemini, "config/skills/deploy/SKILL.md"),
        "---\nname: deploy\ndescription: Existing Gemini deploy skill\n---\n# Gemini Deploy\n",
      );
      regSb.writeFile(
        path.join(regSb.claudeDir, "commands/deploy.md"),
        "---\ndescription: Claude deploy command\n---\nDeploy service.\n",
      );

      const disc3 = discoverClaudeEnvironment({
        sourceHome: regSb.sourceHome,
        projectDir: regSb.projectDir,
      });
      const res3 = convertClaudeSkillsAndCommands(disc3, { skillsTarget: "standalone" });

      assert.ok(res3.skills.some((s) => s.name === "managed-skill"));
      assert.equal(res3.skills.some((s) => s.name === "claude-managed-skill"), false);

      const foreign = res3.skills.find((s) => s.name === "foreign-paths");
      assert.match(foreign.skillMdContent, /\$HOME\/\.gemini\/config\/skills\/foreign-paths\/run\.sh/);
      assert.match(foreign.skillMdContent, /\$HOME\/\.gemini\/config\/skills\/foreign-paths\/check/);
      assert.match(foreign.skillMdContent, /~\/\.gemini\/config\/skills\/\*/);
      assert.match(foreign.skillMdContent, /"\$HOME\/\.gemini\/config\/skills\/\$SKILL\/SKILL\.md"/);
      assert.equal(
        res3.aiQueue.some((q) => q.name === "foreign-paths"),
        false,
        "resolved path vars must not needlessly queue in ai-queue.json",
      );

      const residualItem = res3.aiQueue.find((q) => q.name === "residual-stale");
      assert.ok(residualItem, "residual stale path must queue in ai-queue.json");
      assert.ok(residualItem.signals.includes("stale-claude-skill-path"));

      const globalCaller = res3.skills.find((s) => s.name === "global-caller");
      assert.match(globalCaller.skillMdContent, /~\/\.gemini\/config\/skills\/shared-name\/run\.sh/);
      const projectCaller = res3.skills.find((s) => s.name === "project-caller");
      assert.match(projectCaller.skillMdContent, /\.agents\/skills\/shared-name\/run\.sh/);

      assert.ok(res3.skills.some((s) => s.name === "claude-deploy" && s.kind === "command-as-skill"));
      assert.ok(
        res3.warnings.some(
          (w) => w.code === "SKILL_COLLIDES_EXISTING_GEMINI_SKILL" && w.renamedTo === "claude-deploy",
        ),
      );
    } finally {
      regSb.cleanup();
    }
  });

  it("matches --slash-only-skills against finalName only, rewrites renamed sibling paths, and rewrites agent skill paths & preloadSkills", () => {
    const dfSb = createTestSandbox("dogfood-fixes-");
    try {
      // Disambiguate seo-audit -> claude-seo-audit while keeping seo-technical -> seo-technical
      dfSb.writeFile(
        path.join(dfSb.sharedAgentsSkills, "seo-audit/SKILL.md"),
        "---\nname: seo-audit\ndescription: Shared agents SEO audit.\n---\n# Shared\n",
      );
      dfSb.writeFile(
        path.join(dfSb.claudeDir, "skills/seo-audit/SKILL.md"),
        "---\nname: seo-audit\ndescription: Claude SEO audit.\n---\n# Claude SEO Audit\n",
      );
      dfSb.writeFile(
        path.join(dfSb.claudeDir, "skills/seo-technical/SKILL.md"),
        "---\nname: seo-technical\ndescription: SEO technical sub-skill.\n---\nSee ../seo-audit/references/core.md and skills/seo-audit/scripts/check.py\n",
      );
      dfSb.writeFile(
        path.join(dfSb.claudeDir, "agents/seo-worker.md"),
        '---\nname: seo-worker\ndescription: Runs SEO checks.\nskills: seo-audit, seo-technical\ntools: Read, Bash\n---\nRun "$HOME/.claude/skills/seo-audit/bin/check" and inspect skills/seo-audit/references/core.md and skills/seo-technical/scripts/lint.py.\n',
      );

      const ir = buildClaudeMigrationIr({
        sourceHome: dfSb.sourceHome,
        slashOnlySkills: ["seo-*"],
      });

      const claudeSeoAudit = ir.skillsAndCommands.skills.find((s) => s.name === "claude-seo-audit");
      const seoTech = ir.skillsAndCommands.skills.find((s) => s.name === "seo-technical");
      assert.ok(claudeSeoAudit);
      assert.ok(seoTech);
      assert.equal(
        claudeSeoAudit.frontmatter["disable-model-invocation"],
        undefined,
        "disambiguated claude-seo-audit must NOT match seo-*",
      );
      assert.equal(claudeSeoAudit.explicitSlashOnly, false);
      assert.equal(seoTech.frontmatter["disable-model-invocation"], true);
      assert.equal(seoTech.explicitSlashOnly, true);

      assert.match(seoTech.skillMdContent, /\.\.\/claude-seo-audit\/references\/core\.md/);
      assert.match(seoTech.skillMdContent, /\.\.\/claude-seo-audit\/scripts\/check\.py/);

      const worker = ir.agents.agents.find((a) => a.name === "seo-worker");
      assert.ok(worker);
      assert.deepEqual(worker.frontmatter.preloadSkills, ["claude-seo-audit", "seo-technical"]);
      assert.match(worker.content, /"\$HOME\/\.gemini\/config\/skills\/claude-seo-audit\/bin\/check"/);
      assert.match(worker.content, /~\/\.gemini\/config\/skills\/claude-seo-audit\/references\/core\.md/);
      assert.match(worker.content, /~\/\.gemini\/config\/skills\/seo-technical\/scripts\/lint\.py/);
    } finally {
      dfSb.cleanup();
    }
  });
});
