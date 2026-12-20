// Skills & Commands converter:
// - skills/<name>/SKILL.md -> Antigravity skills/<kebab>/SKILL.md + materialized auxiliary files
// - Lossless >19.5 KB splitting into references/*.md
// - commands/**/*.md -> slash-only skills/<flattened>/SKILL.md (disable-model-invocation: true)
// - user-invocable: false -> disable-slash-command: true
// - context: fork / allowed-tools / model -> companion isolated subagent + delegation wrapper

import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../../constants.mjs";
import { isPathInside, readTextUtf8, slugifyKebab, statFollowingSymlink } from "../../fs-safe.mjs";
import { composeMarkdown, splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { detectSemanticPortSignals, splitOversizedMarkdown } from "../../parsers/markdown.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

function escapeRegExp(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rewriteClaudePathVars(text, kebabName = null) {
  let out = String(text || "")
    .replace(/\$\{CLAUDE_SKILL_DIR\}\//g, "")
    .replace(/\$\{CLAUDE_SKILL_DIR\}/g, ".");

  if (kebabName) {
    const selfSkillRe = new RegExp(
      `\\$\\{CLAUDE_PLUGIN_ROOT\\}\\/(?:\\.claude\\/)?skills\\/${escapeRegExp(kebabName)}\\/`,
      "g",
    );
    out = out.replace(selfSkillRe, "");
  }

  return out
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/\.claude\/(skills|agents|rules|scripts|references)\//g, "../../$1/")
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}\//g, "../../")
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "../..")
    .replace(/\$\{CLAUDE_PROJECT_DIR\}\//g, "")
    .replace(/\$\{CLAUDE_PROJECT_DIR\}/g, ".");
}

function buildDescription(data, fallbackName) {
  const parts = [];
  if (data.description) parts.push(String(data.description).trim());
  if (data.when_to_use) parts.push(String(data.when_to_use).trim());
  if (parts.length > 0) return parts.join(" ");
  return `Migrated Claude Code skill "${fallbackName}".`;
}

function walkCommands(dir, relPrefix = "", out = [], visitedDirs = new Set()) {
  if (!fs.existsSync(dir)) return out;
  const dirInfo = statFollowingSymlink(dir);
  if (!dirInfo || !dirInfo.stat.isDirectory()) return out;
  const dirKey = `${dirInfo.stat.dev}:${dirInfo.stat.ino}`;
  if (visitedDirs.has(dirKey)) return out;
  visitedDirs.add(dirKey);

  const entries = fs.readdirSync(dirInfo.realPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dirInfo.realPath, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const info = statFollowingSymlink(full);
    if (!info) continue;
    if (info.stat.isDirectory()) {
      walkCommands(info.realPath, rel, out, visitedDirs);
    } else if (info.stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ full: info.realPath, rel });
    }
  }
  visitedDirs.delete(dirKey);
  return out;
}

function maybeSynthesizeForkWorker(data, { scope, sourcePath, kebabName, synthesizedAgents, warnings }) {
  if (data.context === "fork") {
    const companionAgentName = `${kebabName}-worker`;
    synthesizedAgents.push({
      scope,
      sourcePath,
      name: companionAgentName,
      fromSkill: kebabName,
      allowedToolsRaw: data["allowed-tools"] || null,
      disallowedToolsRaw: data["disallowed-tools"] || null,
      modelRaw: data.model || "inherit",
      description: `Isolated worker subagent synthesized from Claude skill/command "${kebabName}" (context: fork).`,
    });
    return companionAgentName;
  }

  if (data["allowed-tools"] || data["disallowed-tools"]) {
    warnings.push({
      code: "SKILL_TOOL_RESTRICTIONS_NOTED",
      sourcePath,
      name: kebabName,
      message: `Skill "${kebabName}" declares allowed-tools/disallowed-tools without context: fork; Antigravity skills do not enforce per-skill tool whitelists natively.`,
    });
  }
  return null;
}

function prependForkDelegationNote(body, companionAgentName) {
  if (!companionAgentName) return body;
  const note = [
    "## Isolated Execution (Migrated from Claude `context: fork` / tool restrictions)",
    "",
    `Delegate the execution of this workflow to the isolated subagent \`${companionAgentName}\` via \`invoke_subagent\`, passing the user's request and any input parameters below.`,
    "",
  ].join("\n");
  return `${note}${body.trimStart()}`;
}

export function convertClaudeSkillsAndCommands(
  discovery,
  {
    symlinksMode = "materialize",
    maxSkillBytes = LIMITS.SAFE_SKILL_SPLIT_BYTES,
    extraSkillDirs = [],
    extraCommandDirs = [],
  } = {},
) {
  const skills = [];
  const synthesizedAgents = [];
  const skipped = [];
  const warnings = [];
  const aiQueue = [];
  const seenNames = new Map();

  const sharedAgentsDir = discovery.antigravityTarget?.sharedAgentsSkillsDir || null;
  const sharedSkillSet = new Set(discovery.antigravityTarget?.sharedAgentsSkills || []);

  const processSkillsDir = (skillsDir, scope, originLabel) => {
    if (!skillsDir || !fs.existsSync(skillsDir)) return;
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      if (entry.name === ".trash" || entry.name === ".DS_Store") continue;
      const fullPath = path.join(skillsDir, entry.name);

      // Skip hidden non-directory metadata files (e.g. .skill-pins.txt).
      let lst;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      const isSymlink = lst.isSymbolicLink();
      let symlinkTarget = null;
      let resolvedPath = fullPath;

      if (isSymlink) {
        symlinkTarget = fs.readlinkSync(fullPath);
        try {
          resolvedPath = fs.realpathSync(fullPath);
        } catch {
          skipped.push({
            scope,
            name: entry.name,
            sourcePath: fullPath,
            reason: "BROKEN_SYMLINK",
            symlinkTarget,
          });
          warnings.push({
            code: "BROKEN_SKILL_SYMLINK",
            sourcePath: fullPath,
            message: `Skipped broken skill symlink "${entry.name}" -> ${symlinkTarget}.`,
          });
          continue;
        }
      }

      let st;
      try {
        st = fs.statSync(resolvedPath);
      } catch {
        continue;
      }

      if (!st.isDirectory()) {
        skipped.push({
          scope,
          name: entry.name,
          sourcePath: fullPath,
          reason: "NON_DIRECTORY_FILE",
        });
        continue;
      }

      const isSharedAgentsSymlink =
        isSymlink &&
        sharedAgentsDir &&
        isPathInside(resolvedPath, sharedAgentsDir);

      if (isSharedAgentsSymlink && symlinksMode === "skip-shared") {
        const sharedSkillMd = path.join(resolvedPath, "SKILL.md");
        if (fs.existsSync(sharedSkillMd)) {
          try {
            const sharedParsed = splitFrontmatter(readTextUtf8(sharedSkillMd));
            const sharedBytes = Buffer.byteLength(sharedParsed.body, "utf8");
            if (sharedBytes > LIMITS.MAX_FILE_BYTES) {
              warnings.push({
                code: "SHARED_SKILL_OVER_24KB",
                sourcePath: sharedSkillMd,
                name: entry.name,
                bytes: sharedBytes,
                message: `Skipped shared skill "${entry.name}" in ~/.agents/skills/ is ${sharedBytes} B (> 24,000 B Antigravity truncation cap). Split it into references/ to prevent silent truncation.`,
              });
            }
          } catch {
            // Non-fatal.
          }
        }
        skipped.push({
          scope,
          name: entry.name,
          sourcePath: fullPath,
          reason: "SKIP_SHARED_AGENTS_SYMLINK",
          note: "Already present in ~/.agents/skills/ (loaded by agy CLI 1.5.16+, NOT App 2.0/IDE).",
        });
        warnings.push({
          code: "SHARED_SKILL_SKIPPED_APP_CAVEAT",
          sourcePath: fullPath,
          message: `Skipped symlink "${entry.name}" -> ~/.agents/skills/; App 2.0 & IDE do not globally read ~/.agents/skills/.`,
        });
        continue;
      }

      const skillMdPath = path.join(resolvedPath, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) {
        skipped.push({
          scope,
          name: entry.name,
          sourcePath: fullPath,
          reason: "MISSING_SKILL_MD",
        });
        continue;
      }

      assertPathNotHardBlocked(skillMdPath);
      const raw = readTextUtf8(skillMdPath);
      const parsed = splitFrontmatter(raw);
      const kebabName = slugifyKebab(parsed.data.name || entry.name, slugifyKebab(entry.name));

      // Handle non-symlink overlap with ~/.agents/skills/<kebabName> under --symlinks skip-shared!
      if (!isSharedAgentsSymlink && sharedSkillSet.has(kebabName) && symlinksMode === "skip-shared") {
        const sharedMd = sharedAgentsDir ? path.join(sharedAgentsDir, kebabName, "SKILL.md") : null;
        if (sharedMd && fs.existsSync(sharedMd)) {
          try {
            const sharedParsed = splitFrontmatter(readTextUtf8(sharedMd));
            const sharedBytes = Buffer.byteLength(sharedParsed.body, "utf8");
            if (sharedBytes > LIMITS.MAX_FILE_BYTES) {
              warnings.push({
                code: "SHARED_SKILL_OVER_24KB",
                sourcePath: sharedMd,
                name: kebabName,
                bytes: sharedBytes,
                message: `Skipped overlapping skill "${kebabName}" in ~/.agents/skills/ is ${sharedBytes} B (> 24,000 B Antigravity truncation cap). Split it into references/ to prevent silent truncation.`,
              });
            }
          } catch {
            // Non-fatal.
          }
        }
        skipped.push({
          scope,
          name: kebabName,
          sourcePath: fullPath,
          reason: "SKIP_SHARED_AGENTS_OVERLAP",
          note: "Already present in ~/.agents/skills/ (skipped by --symlinks skip-shared to prevent co-loaded duplicate in CLI).",
        });
        warnings.push({
          code: "SHARED_SKILL_SKIPPED_APP_CAVEAT",
          sourcePath: fullPath,
          message: `Skipped overlapping skill "${kebabName}" (present in ~/.agents/skills/); App 2.0 & IDE do not globally read ~/.agents/skills/.`,
        });
        continue;
      }

      const collisionKey = `${scope}:${kebabName}`;
      if (seenNames.has(collisionKey)) {
        warnings.push({
          code: "SKILL_NAME_COLLISION",
          sourcePath: fullPath,
          message: `Duplicate skill name "${kebabName}" (keeping first from ${seenNames.get(collisionKey)}).`,
        });
        continue;
      }
      seenNames.set(collisionKey, originLabel);

      if (sharedSkillSet.has(kebabName)) {
        warnings.push({
          code: "OVERLAP_AGENTS_SKILLS",
          sourcePath: fullPath,
          name: kebabName,
          message: `Skill "${kebabName}" overlaps ~/.agents/skills/${kebabName}; materialized plugin copy is co-loaded alongside ~/.agents/skills/ in CLI and adds App 2.0/IDE support.`,
        });
      } else if (isSymlink) {
        warnings.push({
          code: "EXTERNAL_SYMLINK_MATERIALIZED",
          sourcePath: fullPath,
          name: kebabName,
          message: `Materialized external symlink "${entry.name}" as real files inside plugin (zero symlinks emitted).`,
        });
      }

      const fm = {
        name: kebabName,
        description: buildDescription(parsed.data, kebabName),
      };
      if (parsed.data["disable-model-invocation"] === true) {
        fm["disable-model-invocation"] = true;
      }
      if (parsed.data["user-invocable"] === false || parsed.data["disable-slash-command"] === true) {
        fm["disable-slash-command"] = true;
      }

      const companionAgentName = maybeSynthesizeForkWorker(parsed.data, {
        scope,
        sourcePath: skillMdPath,
        kebabName,
        synthesizedAgents,
        warnings,
      });

      let body = rewriteClaudePathVars(parsed.body, kebabName);
      body = prependForkDelegationNote(body, companionAgentName);

      const hasArgHints =
        Boolean(parsed.data["argument-hint"]) ||
        Boolean(parsed.data.arguments) ||
        /\$ARGUMENTS\b|\$[0-9]\b/.test(body);
      if (hasArgHints && !/^##\s+Input Parameters/m.test(body)) {
        const hint = parsed.data["argument-hint"]
          ? `Expected arguments: \`${parsed.data["argument-hint"]}\`.`
          : "Extract any arguments provided after the slash command from the user message.";
        body = `## Input Parameters\n\n${hint}\n\n${body.trimStart()}`;
      }

      const existingRefs = new Set();
      const refsDir = path.join(resolvedPath, "references");
      if (fs.existsSync(refsDir) && fs.statSync(refsDir).isDirectory()) {
        for (const rf of fs.readdirSync(refsDir)) existingRefs.add(rf);
      }

      const splitRes = splitOversizedMarkdown(body, {
        maxBytes: maxSkillBytes,
        existingRefFiles: existingRefs,
      });

      if (splitRes.wasSplit) {
        warnings.push({
          code: "SKILL_SPLIT_FOR_24KB_CAP",
          sourcePath: skillMdPath,
          name: kebabName,
          originalBytes: splitRes.originalBytes,
          finalBytes: splitRes.finalBytes,
          extractedRefs: splitRes.references.map((r) => r.fileName),
          message: `Losslessly split "${kebabName}" (${splitRes.originalBytes} B -> ${splitRes.finalBytes} B) into ${splitRes.references.length} file(s) under references/.`,
        });
      }

      const semanticSignals = detectSemanticPortSignals(parsed.body);
      if (parsed.data.hooks) semanticSignals.push("skill-scoped-hooks");
      if (companionAgentName) semanticSignals.push("skill-context-fork");

      if (semanticSignals.length > 0) {
        aiQueue.push({
          kind: "skill",
          scope,
          name: kebabName,
          targetRelPath: `skills/${kebabName}/SKILL.md`,
          sourcePath: skillMdPath,
          signals: semanticSignals,
        });
      }

      skills.push({
        scope,
        origin: originLabel,
        kind: "skill",
        name: kebabName,
        sourceDir: resolvedPath,
        sourcePath: skillMdPath,
        isSymlink,
        isSharedAgentsSymlink,
        wasSplit: splitRes.wasSplit,
        originalBodyBytes: splitRes.originalBytes,
        finalBodyBytes: splitRes.finalBytes,
        frontmatter: fm,
        skillMdContent: composeMarkdown(fm, splitRes.body),
        generatedReferences: splitRes.references,
        companionAgentName,
        semanticSignals,
      });
    }
  };

  const processCommandsDir = (commandsDir, scope, originLabel) => {
    if (!commandsDir || !fs.existsSync(commandsDir)) return;
    for (const cmd of walkCommands(commandsDir)) {
      assertPathNotHardBlocked(cmd.full);
      const raw = readTextUtf8(cmd.full);
      const parsed = splitFrontmatter(raw);
      const flatName = slugifyKebab(cmd.rel.replace(/\.md$/i, "").replace(/\//g, "-"));
      const collisionKey = `${scope}:${flatName}`;
      if (seenNames.has(collisionKey)) {
        warnings.push({
          code: "COMMAND_SKILL_COLLISION",
          sourcePath: cmd.full,
          message: `Command "${flatName}" collides with an existing skill name; keeping first.`,
        });
        continue;
      }
      seenNames.set(collisionKey, originLabel);

      const fm = {
        name: flatName,
        description: buildDescription(parsed.data, flatName),
        "disable-model-invocation": true,
      };
      const companionAgentName = maybeSynthesizeForkWorker(parsed.data, {
        scope,
        sourcePath: cmd.full,
        kebabName: flatName,
        synthesizedAgents,
        warnings,
      });

      let body = rewriteClaudePathVars(parsed.body, flatName);
      body = prependForkDelegationNote(body, companionAgentName);

      if (parsed.data["argument-hint"] || /\$ARGUMENTS\b|\$[0-9]\b/.test(body)) {
        const hint = parsed.data["argument-hint"]
          ? `Expected arguments: \`${parsed.data["argument-hint"]}\`.`
          : `Extract any arguments provided after \`/${flatName}\` from the user message.`;
        body = `## Input Parameters\n\n${hint}\n\n${body.trimStart()}`;
      }
      const splitRes = splitOversizedMarkdown(body, { maxBytes: maxSkillBytes });
      const semanticSignals = detectSemanticPortSignals(parsed.body);
      if (companionAgentName) semanticSignals.push("command-context-fork");
      if (semanticSignals.length > 0) {
        aiQueue.push({
          kind: "command-as-skill",
          scope,
          name: flatName,
          targetRelPath: `skills/${flatName}/SKILL.md`,
          sourcePath: cmd.full,
          signals: semanticSignals,
        });
      }

      skills.push({
        scope,
        origin: originLabel,
        kind: "command-as-skill",
        name: flatName,
        sourceDir: null,
        sourcePath: cmd.full,
        isSymlink: false,
        isSharedAgentsSymlink: false,
        wasSplit: splitRes.wasSplit,
        originalBodyBytes: splitRes.originalBytes,
        finalBodyBytes: splitRes.finalBytes,
        frontmatter: fm,
        skillMdContent: composeMarkdown(fm, splitRes.body),
        generatedReferences: splitRes.references,
        companionAgentName,
        semanticSignals,
      });
    }
  };

  if (discovery.claudeDirExists) {
    processSkillsDir(path.join(discovery.claudeDir, "skills"), "global", "~/.claude/skills");
    processCommandsDir(path.join(discovery.claudeDir, "commands"), "global", "~/.claude/commands");
  }

  if (discovery.projectDir) {
    processSkillsDir(path.join(discovery.projectDir, ".claude/skills"), "project", ".claude/skills");
    processCommandsDir(path.join(discovery.projectDir, ".claude/commands"), "project", ".claude/commands");
  }

  for (const extra of extraSkillDirs) {
    processSkillsDir(extra.dir, extra.scope || "global", extra.origin || extra.dir);
  }
  for (const extra of extraCommandDirs) {
    processCommandsDir(extra.dir, extra.scope || "global", extra.origin || extra.dir);
  }

  return {
    skills,
    synthesizedAgents,
    skipped,
    warnings,
    aiQueue,
  };
}
