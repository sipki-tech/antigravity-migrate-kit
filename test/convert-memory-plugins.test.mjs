import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { discoverClaudeEnvironment } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/discover.mjs";
import { convertClaudeAutoMemory } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/memory.mjs";
import { encodeClaudeCwd } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/path-resolver.mjs";
import { discoverAndParseClaudePluginsV2 } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/plugins-v2.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("auto-memory and installed_plugins.json v2 converters", () => {
  const sb = createTestSandbox("memory-plugins-");
  after(() => sb.cleanup());

  it("parses nested metadata.type & top-level type, filters stale projects, dedupes user prefs, skips MEMORY.md", () => {
    const repoA = path.join(sb.root, "repos/alpha-app");
    fs.mkdirSync(repoA, { recursive: true });
    const encA = encodeClaudeCwd(repoA);
    const memDir = path.join(sb.claudeDir, "projects", encA, "memory");

    sb.writeJson(sb.claudeJson, { projects: { [repoA]: { mcpServers: {} } } });
    sb.writeFile(path.join(memDir, "MEMORY.md"), "- [Missing](orphan.md)\n- [User](user1.md)\n");
    sb.writeFile(
      path.join(memDir, "user1.md"),
      "---\nname: Tone\ndescription: Short replies\nmetadata:\n  type: user\n  modified: 2026-11-20T00:00:00Z\n---\nAlways keep answers concise.\n",
    );
    sb.writeFile(
      path.join(memDir, "user2-dup.md"),
      "---\nname: Tone Dup\ntype: user\n---\nAlways keep answers concise.\n",
    );
    sb.writeFile(
      path.join(memDir, "fb1.md"),
      "---\nname: No Mocks\ndescription: Use real DB in integration tests\nmetadata:\n  type: feedback\n  modified: 2026-11-25T00:00:00Z\n---\nNever mock Postgres.\n",
    );
    sb.writeFile(
      path.join(memDir, "stale-proj.md"),
      "---\nname: Old Sprint\ndescription: 2024 sprint\nmetadata:\n  type: project\n  modified: 2024-01-01T00:00:00Z\n---\nOld sprint goal.\n",
    );

    const disc = discoverClaudeEnvironment({ sourceHome: sb.sourceHome });
    const res = convertClaudeAutoMemory(disc, {
      memoryMaxAgeDays: 180,
      nowMs: Date.parse("2026-11-28T00:00:00Z"),
    });

    assert.equal(res.stats.memoryIndexFilesSkipped, 1);
    assert.equal(res.orphanIndexRefs.length, 1);
    assert.equal(res.stats.nestedMetadataCount, 3);
    assert.equal(res.stats.topLevelTypeCount, 1);
    assert.equal(res.stats.staleSkipped, 1);
    assert.equal(res.userPreferencesRule.rawCount, 2);
    assert.equal(res.userPreferencesRule.dedupedCount, 1);
    assert.equal(res.routedEntries.length, 1);
    assert.equal(res.routedEntries[0].type, "feedback");
    assert.equal(res.routedEntries[0].resolvedProjectPath, repoA);
  });

  it("parses installed_plugins.json v2, flags LSP plugins, and extracts portable plugin components", () => {
    const lspDir = path.join(sb.claudeDir, "plugins/cache/official/gopls-lsp/1.0.0");
    const customDir = path.join(sb.claudeDir, "plugins/cache/custom/helper/1.0.0");
    sb.writeFile(path.join(lspDir, "README.md"), "Go LSP\n");
    sb.writeJson(path.join(customDir, ".claude-plugin/plugin.json"), { name: "helper" });
    sb.writeFile(
      path.join(customDir, "skills/ping/SKILL.md"),
      "---\nname: ping\ndescription: Ping skill\n---\n# Ping\n",
    );
    sb.writeJson(path.join(sb.claudeDir, "plugins/installed_plugins.json"), {
      version: 2,
      plugins: {
        "gopls-lsp@claude-plugins-official": [{ scope: "user", version: "1.0.0", installPath: lspDir }],
        "helper@custom": [{ scope: "user", version: "1.0.0", installPath: customDir }],
      },
    });
    sb.writeJson(path.join(sb.claudeDir, "settings.json"), {
      enabledPlugins: {
        "gopls-lsp@claude-plugins-official": true,
        "helper@custom": true,
      },
    });

    const disc = discoverClaudeEnvironment({ sourceHome: sb.sourceHome });
    const res = discoverAndParseClaudePluginsV2(disc);
    assert.equal(res.plugins.find((p) => p.id.startsWith("gopls-lsp")).status, "UNSUPPORTED_LSP");
    assert.equal(res.plugins.find((p) => p.id.startsWith("helper")).status, "PORTABLE");
    assert.equal(res.extraSkillDirs.length, 1);
  });
});
