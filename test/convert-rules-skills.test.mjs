import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { discoverClaudeEnvironment } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/discover.mjs";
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
});
