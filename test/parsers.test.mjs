import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { composeMarkdown, splitFrontmatter, stripInlineYamlComment } from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/frontmatter.mjs";
import { parseJsonc, parseStrictJson } from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/jsonc.mjs";
import {
  detectSemanticPortSignals,
  rewriteAtIncludes,
  splitOversizedMarkdown,
  stripHtmlCommentsOutsideFences,
} from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/markdown.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("parsers: jsonc, frontmatter, markdown", () => {
  const sb = createTestSandbox("parsers-");
  after(() => sb.cleanup());

  it("strips UTF-8 BOM, // comments, /* comments */, and trailing commas without breaking strings", () => {
    const raw = `\uFEFF{\n  // comment\n  "url": "https://example.com//not-a-comment",\n  /* block */\n  "arr": [1, 2,],\n}\n`;
    const parsed = parseJsonc(raw, "test.jsonc");
    assert.equal(parsed.url, "https://example.com//not-a-comment");
    assert.deepEqual(parsed.arr, [1, 2]);
    assert.throws(() => parseStrictJson(raw, "strict.json"), /BOM/);
  });

  it("parses nested YAML metadata.type, multiline descriptions, and inline # comments on CSV tools", () => {
    const md = `---
name: seo-google
description: >-
  Technical SEO specialist for Google Search.
  Handles structured data and indexing.
model: sonnet
tools: Read, Write, Bash, Glob, Grep # comment about tools
metadata:
  type: feedback
  modified: 2026-11-20T12:00:00Z
---

Body text here.
`;
    const parsed = splitFrontmatter(md);
    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.data.name, "seo-google");
    assert.equal(parsed.data.tools, "Read, Write, Bash, Glob, Grep");
    assert.equal(parsed.data.metadata.type, "feedback");
    assert.equal(parsed.data.metadata.modified, "2026-11-20T12:00:00Z");
    assert.match(parsed.data.description, /Technical SEO specialist/);
    // Preserves URL hash anchors when # is not preceded by whitespace.
    assert.equal(
      stripInlineYamlComment("https://example.com/docs#section # trailing comment"),
      "https://example.com/docs#section",
    );

    const recomposed = composeMarkdown({ trigger: "glob", globs: "src/**/*.ts, src/**/*.tsx" }, "Hello");
    assert.match(recomposed, /globs: "src\/\*\*\/\*\.ts, src\/\*\*\/\*\.tsx"/);
  });

  it("rewrites @path includes safely while ignoring emails, @scope/pkg, and code fences", () => {
    const inc = sb.writeFile("docs/guide.md", "---\ntitle: x\n---\nIncluded body");
    const md = [
      "See @./docs/guide.md for rules.",
      "Contact dev@example.com or install @google/genai.",
      "```bash",
      "cat @./docs/guide.md",
      "```",
      "Inline `@./docs/guide.md` stays untouched.",
    ].join("\n");
    const res = rewriteAtIncludes(md, { baseDir: sb.root });
    assert.deepEqual(res.rewrittenPaths, ["./docs/guide.md"]);
    assert.match(res.body, /@\[guide\.md\]\(\.\/docs\/guide\.md\)/);
    assert.match(res.body, /dev@example\.com/);
    assert.match(res.body, /@google\/genai/);
    assert.match(res.body, /cat @\.\/docs\/guide\.md/);
    assert.ok(res.expandedBytes > res.bodyBytes);
    assert.ok(inc);
  });

  it("strips HTML comments outside code fences only", () => {
    const md = "Hello <!-- hidden --> world\n```html\n<!-- kept -->\n```\n";
    const out = stripHtmlCommentsOutsideFences(md);
    assert.doesNotMatch(out, /hidden/);
    assert.match(out, /<!-- kept -->/);
  });

  it("losslessly splits >19.5 KB skill body into references/*.md respecting code fences", () => {
    const bigBlock = "x".repeat(4500);
    const body = [
      "# Giant Skill",
      "",
      "## Goal",
      "Keep workflow crisp.",
      "",
      "## Reference Table A",
      "```bash\n# not a heading inside fence\n## also not a heading\n```\n" + bigBlock,
      "",
      "## Reference Table B",
      bigBlock,
      "",
      "## Reference Table C",
      bigBlock,
      "",
      "## Reference Table D",
      bigBlock,
      "",
      "## Reference Table E",
      bigBlock,
    ].join("\n");

    const res = splitOversizedMarkdown(body, { maxBytes: 12_000 });
    assert.equal(res.wasSplit, true);
    assert.ok(res.finalBytes <= 12_000, `Expected <= 12000 B, got ${res.finalBytes}`);
    assert.ok(res.references.length >= 2);
    assert.match(res.body, /## Bundled References/);
    assert.match(res.body, /## Goal/);
    // Ensure code fence inside extracted reference remained intact.
    const combinedRefs = res.references.map((r) => r.content).join("\n") + res.body;
    assert.match(combinedRefs, /# not a heading inside fence/);
    assert.match(combinedRefs, /## also not a heading/);
  });

  it("detects semantic port signals (!cmd, $ARGUMENTS, Claude tools)", () => {
    const body = "Run !`git status` with $ARGUMENTS and call WebFetch.\n```\n!`ignored`\n```";
    const sigs = detectSemanticPortSignals(body);
    assert.ok(sigs.includes("shell-preinjection-inline"));
    assert.ok(sigs.includes("claude-positional-arguments"));
    assert.ok(sigs.includes("claude-tool-prose-reference"));
  });

  it("handles empty frontmatter before horizontal rules, quotes '- ' YAML scalars, and splits huge H2 core sections at H3", () => {
    const emptyFm = "---\n---\n\n# Heading\n\n---\n\nSecond section\n";
    const parsed = splitFrontmatter(emptyFm);
    assert.equal(parsed.hasFrontmatter, true);
    assert.deepEqual(parsed.data, {});
    assert.match(parsed.body, /# Heading/);
    assert.match(parsed.body, /Second section/);

    const composed = composeMarkdown({ description: "- leading dash value" }, "Body");
    assert.match(composed, /description: "- leading dash value"/);

    // Huge core section `## The run` (> maxBytes) splits cleanly at `### ` sub-headings and fits <= maxBytes
    const bigStep = "Detailed step guidance.\n".repeat(400);
    const md = [
      "# Design Skill",
      "",
      "## The run",
      "### 1. Plan",
      "Keep planning short.",
      "### 2. Heavy Build",
      bigStep,
      "### 3. Polish",
      "Check final pixels.",
      "",
      "## Appendix",
      bigStep,
    ].join("\n");
    const split = splitOversizedMarkdown(md, { maxBytes: 8_000 });
    assert.equal(split.wasSplit, true);
    assert.ok(split.finalBytes <= 8_000, `expected <= 8000 B, got ${split.finalBytes}`);
    assert.match(split.body, /### 1\. Plan/);
    assert.match(split.body, /### 3\. Polish/);
    assert.ok(split.references.some((r) => /2-heavy-build/i.test(r.fileName)));
  });
});
