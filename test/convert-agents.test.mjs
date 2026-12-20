import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NATIVE_AGENT_TOOLS } from "../plugins/antigravity-migrate-kit/scripts/lib/constants.mjs";
import { splitFrontmatter } from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/frontmatter.mjs";
import { convertSingleAgent } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/agents.mjs";

describe("agents converter: 19 native tools, model tiers, seo-*.md shapes, reserved names", () => {
  it("converts real seo-*.md shape (CSV tools + inline #, model: sonnet, Grep/Glob, WebFetch, maxTurns)", () => {
    const raw = `---
name: seo-google
description: Technical SEO auditor.
model: sonnet
maxTurns: 20
tools: WebSearch, WebFetch, Read, Write, Bash, Glob, Grep # inline yaml comment
---

Analyze the site using WebFetch and Grep.
`;
    const parsed = splitFrontmatter(raw);
    const out = convertSingleAgent({
      scope: "global",
      sourcePath: "/fake/seo-google.md",
      rawName: "seo-google",
      data: parsed.data,
      body: parsed.body,
    });

    assert.equal(out.frontmatter.model, "inherit");
    assert.equal(out.frontmatter.mainAgent, false);
    assert.equal(out.frontmatter.subagent, true);
    assert.equal(out.frontmatter.inheritMcp, false);
    assert.equal(out.frontmatter.commandExecutionPolicy, "sandbox");
    assert.ok(Array.isArray(out.frontmatter.tools));
    assert.equal(out.frontmatter.tools.includes("grep_search"), false);
    assert.ok(out.frontmatter.tools.includes("run_command"));
    assert.ok(out.frontmatter.tools.includes("invoke_subagent"));
    assert.deepEqual(out.frontmatter.agents, ["browser"]);
    for (const t of out.frontmatter.tools) {
      assert.ok(NATIVE_AGENT_TOOLS.has(t), `Tool ${t} must be in 19 native tools`);
    }
    assert.match(out.content, /20 turns max/);
  });

  it("handles mcp__dataforseo__* wildcard, reserved agent name, haiku -> flash_lite, and plan mode", () => {
    const out = convertSingleAgent({
      scope: "global",
      sourcePath: "/fake/research.md",
      rawName: "research",
      data: {
        name: "research",
        description: "MCP researcher",
        model: "haiku",
        permissionMode: "plan",
        tools: "Read, Write, Edit, mcp__dataforseo__*",
      },
      body: "Research keywords.",
    });

    assert.equal(out.name, "claude-research");
    assert.equal(out.frontmatter.model, "flash_lite");
    assert.equal(out.frontmatter.inheritMcp, true);
    assert.ok(out.frontmatter.tools.includes("call_mcp_tool"));
    // plan mode strips write_file and edit_file!
    assert.equal(out.frontmatter.tools.includes("write_file"), false);
    assert.equal(out.frontmatter.tools.includes("edit_file"), false);
  });

  it("expands omitted Claude tools into explicit working set (preventing Antigravity read-only inversion)", () => {
    const out = convertSingleAgent({
      scope: "global",
      sourcePath: "/fake/general.md",
      rawName: "general",
      data: { name: "general", description: "General coder", model: "opus" },
      body: "Code cleanly.",
    });
    assert.equal(out.frontmatter.model, "inherit"); // never pro!
    assert.ok(out.frontmatter.tools.includes("write_file"));
    assert.ok(out.frontmatter.tools.includes("edit_file"));
    assert.ok(out.frontmatter.tools.includes("run_command"));
  });

  it("maps scoped Claude tools (Bash(...), Read(...)) with constraint notes instead of dropping", () => {
    const out = convertSingleAgent({
      scope: "global",
      sourcePath: "/fake/scoped.md",
      rawName: "scoped",
      data: {
        name: "scoped",
        description: "Scoped agent",
        tools: "Read(src/**), Bash(git status *), WebFetch(domain:example.com)",
        disallowedTools: "Bash(rm -rf *)",
      },
      body: "Inspect repo.",
    });
    assert.ok(out.frontmatter.tools.includes("read_file"));
    assert.ok(out.frontmatter.tools.includes("run_command"));
    assert.ok(out.frontmatter.tools.includes("invoke_subagent"));
    assert.ok(out.findings.includes("SCOPED_TOOL_WIDENED:Bash"));
    assert.ok(out.findings.includes("DISALLOWED_SCOPED_TOOL_NOTED:Bash"));
    assert.match(out.content, /Bash\(git status \*\)/);
    assert.match(out.content, /Bash\(rm -rf \*\)/);
  });
});
