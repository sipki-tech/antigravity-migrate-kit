// Memory router emitter:
// 1. Zero-token-cost on-demand archive inside migrated plugin (skills/migrated-memory/references/<repo>/)
// 2. Optional per-project .agents/rules/claude-*.md + .git/info/exclude patches staged safely in projectOverlaysDir

import path from "node:path";
import { ensureDirSafe, slugifyKebab, writeTextAtomic } from "../fs-safe.mjs";
import { composeMarkdown } from "../parsers/frontmatter.mjs";

export function emitMemoryArchiveIntoPlugin(pluginDir, memoryIr, writePolicy = {}) {
  const entries = memoryIr?.routedEntries || [];
  if (entries.length === 0) return { emitted: false, fileCount: 0 };

  const skillDir = path.join(pluginDir, "skills/migrated-memory");
  const refsRoot = path.join(skillDir, "references");
  ensureDirSafe(refsRoot, writePolicy);

  const byProject = new Map();
  for (const item of entries) {
    const key = item.projectSlug || "general";
    if (!byProject.has(key)) {
      byProject.set(key, {
        slug: key,
        resolvedPath: item.resolvedProjectPath,
        exists: item.projectExists,
        items: [],
      });
    }
    byProject.get(key).items.push(item);
  }

  const indexLines = [
    "# Migrated Claude Code Auto-Memory Index",
    "",
    "Zero-token-cost reference archive migrated from `~/.claude/projects/*/memory/`.",
    "Read only the specific project files relevant to your current workspace via `read_file`.",
    "",
  ];

  let fileCount = 0;
  for (const [slug, group] of Array.from(byProject.entries()).sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const projRefDir = path.join(refsRoot, slug);
    ensureDirSafe(projRefDir, writePolicy);
    const label = group.resolvedPath ? `\`${group.resolvedPath}\`` : `*(unresolved: ${slug})*`;
    indexLines.push(`## ${slug} (${label})`);
    indexLines.push("");

    const usedNames = new Set();
    for (const item of group.items) {
      let base = `${slugifyKebab(item.type, "note")}-${slugifyKebab(path.basename(item.fileName, ".md"), "item")}`;
      let fname = `${base}.md`;
      let n = 2;
      while (usedNames.has(fname)) {
        fname = `${base}-${n}.md`;
        n += 1;
      }
      usedNames.add(fname);

      const doc = [
        `# ${item.name}`,
        "",
        `- **Type:** ${item.type}`,
        `- **Project:** ${group.resolvedPath || item.encodedProject}`,
        `- **Modified:** ${item.modifiedIso}`,
        `- **Summary:** ${item.description}`,
        "",
        item.body || item.description,
        "",
      ].join("\n");

      writeTextAtomic(path.join(projRefDir, fname), doc, { writePolicy });
      fileCount += 1;
      indexLines.push(`- \`references/${slug}/${fname}\` — [${item.type}] ${item.description}`);
    }
    indexLines.push("");
  }

  writeTextAtomic(path.join(refsRoot, "INDEX.md"), `${indexLines.join("\n").trimEnd()}\n`, {
    writePolicy,
  });

  const skillMd = composeMarkdown(
    {
      name: "migrated-memory",
      description:
        "Look up migrated Claude Code auto-memory notes (feedback, active project context, external references) archived by repository. Use when the user asks about past project decisions, preferences, or feedback carried over from Claude Code. Don't use for unrelated coding tasks.",
    },
    [
      "# migrated-memory — on-demand Claude Code memory archive",
      "",
      "## Goal",
      "",
      "Surface relevant historical feedback, project architecture constraints, and external references migrated from Claude Code without paying any always-on context token cost.",
      "",
      "## Instructions",
      "",
      "1. Read `references/INDEX.md` inside this skill directory using `read_file`.",
      "2. Find the section matching the current repository or topic.",
      "3. Read only the 1–3 relevant files under `references/<project-slug>/` with `read_file`.",
      "4. Verify facts against the current codebase before acting on historical project notes.",
      "",
      "## Constraints",
      "",
      "- Never load unrelated project folders into context.",
      "- Treat historical `project` notes as advisory until verified against current files.",
    ].join("\n"),
  );

  writeTextAtomic(path.join(skillDir, "SKILL.md"), skillMd, { writePolicy });

  return { emitted: true, fileCount, projectCount: byProject.size };
}

/**
 * Stages per-project .agents/rules/claude-*.md overlays + .git/info/exclude entries
 * inside projectOverlaysDir (never touches real repos during stage/sandbox).
 */
export function stageProjectMemoryPatches(projectOverlaysDir, memoryIr, writePolicy = {}) {
  const entries = (memoryIr?.routedEntries || []).filter(
    (e) => e.resolvedProjectPath && e.projectExists,
  );
  if (entries.length === 0) return { projects: [] };

  const byRepo = new Map();
  for (const item of entries) {
    if (!byRepo.has(item.resolvedProjectPath)) {
      byRepo.set(item.resolvedProjectPath, {
        repoPath: item.resolvedProjectPath,
        slug: item.projectSlug,
        references: [],
        rules: [],
      });
    }
    const bucket = byRepo.get(item.resolvedProjectPath);
    if (item.type === "reference") bucket.references.push(item);
    else bucket.rules.push(item);
  }

  const manifestProjects = [];
  for (const [repoPath, group] of byRepo.entries()) {
    const overlayRoot = path.join(projectOverlaysDir, group.slug);
    const rulesDir = path.join(overlayRoot, ".agents/rules");
    ensureDirSafe(rulesDir, writePolicy);
    const files = [];

    const usedNames = new Set();
    for (const r of group.rules) {
      let base = `claude-${slugifyKebab(r.type, "note")}-${slugifyKebab(path.basename(r.fileName, ".md"), "item")}`;
      let fname = `${base}.md`;
      let n = 2;
      while (usedNames.has(fname)) {
        fname = `${base}-${n}.md`;
        n += 1;
      }
      usedNames.add(fname);
      const md = composeMarkdown(
        {
          trigger: "model_decision",
          description: r.description,
        },
        `# ${r.name}\n\n${r.body || r.description}\n`,
      );
      writeTextAtomic(path.join(rulesDir, fname), md, { writePolicy });
      files.push(`.agents/rules/${fname}`);
    }

    if (group.references.length > 0) {
      const refBody = [
        "# External References (Migrated from Claude Code)",
        "",
        ...group.references.map((ref) => `## ${ref.name}\n\n${ref.body || ref.description}\n`),
      ].join("\n");
      const refMd = composeMarkdown(
        {
          trigger: "model_decision",
          description: `External trackers, dashboards, and docs referenced in ${group.slug}.`,
        },
        refBody,
      );
      writeTextAtomic(path.join(rulesDir, "claude-external-references.md"), refMd, { writePolicy });
      files.push(".agents/rules/claude-external-references.md");
    }

    manifestProjects.push({
      repoPath,
      overlayDir: overlayRoot,
      slug: group.slug,
      files,
    });
  }

  return { projects: manifestProjects };
}
