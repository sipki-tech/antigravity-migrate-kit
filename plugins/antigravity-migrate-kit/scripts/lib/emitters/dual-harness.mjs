// Non-destructive Dual-Harness emitter:
// - For Claude plugin repos (.claude-plugin/plugin.json): emits .antigravity-plugin/plugin.json
//   AND plugin-root components (skills/, rules/, agents/, hooks.json, mcp_config.json, scripts/)
//   because installed Antigravity plugins ONLY load components from plugin root, never .agents/!
// - For standard workspace repos: emits .agents/{rules,skills,agents,hooks.json,mcp_config.json,scripts/}
//   and root AGENTS.md (if absent).
// Guarantees ZERO modifications to .claude/, .claude-plugin/, CLAUDE.md, or .mcp.json.

import fs from "node:fs";
import path from "node:path";
import { PLUGIN_VERSION } from "../constants.mjs";
import {
  ensureDirSafe,
  readTextUtf8,
  removePathSafe,
  safeCopyDirectoryMaterialized,
  slugifyKebab,
  writeJsonAtomic,
  writeTextAtomic,
} from "../fs-safe.mjs";
import { parseJsonc } from "../parsers/jsonc.mjs";
import { rewriteAuxiliarySkillDocs } from "../sources/claude/skills.mjs";
import {
  buildFailOpenIoHelperSource,
  buildPermissionGuardScriptSource,
  mergePermissionGuardIntoHooksJson,
} from "./hook-templates.mjs";

const CLAUDE_PROTECTED_PREFIXES = [
  ".claude/",
  ".claude-plugin/",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".mcp.json",
];

function assertNotClaudePath(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  for (const p of CLAUDE_PROTECTED_PREFIXES) {
    if (norm === p || norm.startsWith(p)) {
      throw new Error(
        `DUAL-HARNESS INVARIANT VIOLATION: Refusing to emit Claude-owned path "${relPath}"`,
      );
    }
  }
}

export function emitDualHarnessOverlay(ir, { stagingDir, projectDir, writePolicy = {} }) {
  const overlayDir = path.join(stagingDir, "dual-harness");
  if (fs.existsSync(overlayDir)) removePathSafe(overlayDir, writePolicy);
  ensureDirSafe(overlayDir, writePolicy);
  const emittedFiles = [];
  const gitExcludeLines = [];

  const writeRel = (relPath, content, opts = {}) => {
    assertNotClaudePath(relPath);
    writeTextAtomic(path.join(overlayDir, relPath), content, { ...opts, writePolicy });
    emittedFiles.push(relPath);
  };

  const writeRelJson = (relPath, data, opts = {}) => {
    assertNotClaudePath(relPath);
    writeJsonAtomic(path.join(overlayDir, relPath), data, { ...opts, writePolicy });
    emittedFiles.push(relPath);
  };

  const claudePluginManifest = projectDir
    ? path.join(projectDir, ".claude-plugin/plugin.json")
    : null;
  const isPluginRepo = Boolean(claudePluginManifest && fs.existsSync(claudePluginManifest));

  // Installed Antigravity plugins read from root; workspace repos read from `.agents/`.
  const compPrefix = isPluginRepo ? "" : ".agents/";

  if (isPluginRepo) {
    const raw = parseJsonc(readTextUtf8(claudePluginManifest), claudePluginManifest);
    const name = slugifyKebab(raw.name || path.basename(projectDir));
    const displayName = String(raw.displayName || raw.name || name)
      .replace(/^Antigravity\s+/i, "")
      .trim();

    const normalizeHttpsUrl = (val) => {
      if (typeof val !== "string") return null;
      const trimmed = val.trim().replace(/^git\+https:\/\//i, "https://");
      return /^https:\/\//i.test(trimmed) ? trimmed : null;
    };

    const safeHomepage = normalizeHttpsUrl(raw.homepage);
    let safeRepository = null;
    if (typeof raw.repository === "string") {
      safeRepository = normalizeHttpsUrl(raw.repository);
    } else if (raw.repository && typeof raw.repository === "object") {
      const safeRepoUrl = normalizeHttpsUrl(raw.repository.url);
      if (safeRepoUrl) {
        safeRepository = {
          type: typeof raw.repository.type === "string" ? raw.repository.type : "git",
          url: safeRepoUrl,
        };
      }
    }

    let safeAuthor = null;
    if (typeof raw.author === "string" && raw.author.trim()) {
      safeAuthor = raw.author.trim();
    } else if (raw.author && typeof raw.author === "object" && typeof raw.author.name === "string" && raw.author.name.trim()) {
      safeAuthor = { name: raw.author.name.trim() };
      const safeAuthorUrl = normalizeHttpsUrl(raw.author.url);
      if (safeAuthorUrl) safeAuthor.url = safeAuthorUrl;
    }

    writeRelJson(".antigravity-plugin/plugin.json", {
      name,
      displayName: displayName || name,
      version: typeof raw.version === "string" ? raw.version : PLUGIN_VERSION,
      description: String(
        raw.description || `Dual-harness Antigravity manifest for ${name}.`,
      ).slice(0, 200),
      logo: "assets/antigravity-logo.svg",
      ...(safeAuthor ? { author: safeAuthor } : {}),
      ...(raw.license ? { license: raw.license } : {}),
      ...(safeHomepage ? { homepage: safeHomepage } : {}),
      ...(safeRepository ? { repository: safeRepository } : {}),
    });
    writeRel(
      "assets/antigravity-logo.svg",
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><rect x="24" y="24" width="208" height="208" rx="44" fill="#0F172A"/><polygon points="128,60 192,128 128,196 64,128" fill="none" stroke="#38BDF8" stroke-width="12"/></svg>\n`,
    );
  }

  // 2. Project rules (plugin repo -> rules/AGENTS.md & rules/*.md; workspace -> AGENTS.md & .agents/rules/*.md)
  for (const r of ir.rules.projectRules) {
    if (isPluginRepo) {
      const destRel =
        r.targetRelPath === "AGENTS.md"
          ? "rules/AGENTS.md"
          : r.targetRelPath.replace(/^\.agents\//, "");
      writeRel(destRel, r.content);
      if (r.gitExclude) gitExcludeLines.push(destRel);
    } else {
      if (
        r.targetRelPath === "AGENTS.md" &&
        projectDir &&
        fs.existsSync(path.join(projectDir, "AGENTS.md"))
      ) {
        continue;
      }
      writeRel(r.targetRelPath, r.content);
      if (r.gitExclude) gitExcludeLines.push(r.targetRelPath);
    }
  }

  // 3. Project skills & commands-as-skills
  for (const sk of ir.skillsAndCommands.skills.filter((s) => s.scope === "project")) {
    const relSkillDir = `${compPrefix}skills/${sk.name}`;
    assertNotClaudePath(relSkillDir);
    const dstDir = path.join(overlayDir, relSkillDir);
    ensureDirSafe(dstDir, writePolicy);
    if (sk.sourceDir) {
      safeCopyDirectoryMaterialized(sk.sourceDir, dstDir, {
        writePolicy,
        skipRelativePaths: new Set(["SKILL.md"]),
        skipDotEntries: true,
      });
      if (typeof sk.rewriteAuxiliaryText === "function") {
        rewriteAuxiliarySkillDocs(dstDir, sk.rewriteAuxiliaryText, writePolicy);
      }
      const collectCopied = (dir, relBase) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          const rel = `${relBase}/${ent.name}`;
          if (ent.isDirectory()) collectCopied(full, rel);
          else if (ent.isFile() && !emittedFiles.includes(rel)) emittedFiles.push(rel);
        }
      };
      collectCopied(dstDir, relSkillDir);
    }
    writeRel(`${relSkillDir}/SKILL.md`, sk.skillMdContent);
    for (const ref of sk.generatedReferences || []) {
      writeRel(`${relSkillDir}/references/${ref.fileName}`, ref.content);
    }
  }

  // 4. Project agents
  for (const ag of ir.agents.agents.filter((a) => a.scope === "project")) {
    writeRel(`${compPrefix}agents/${ag.name}.md`, ag.content);
  }

  // 5. Project hooks & team-shared permission guard
  // NOTE: Antigravity executes hook commands with cwd = directory containing hooks.json!
  // So scriptRelPath is ALWAYS `./scripts/permission-guard.mjs` relative to hooks.json!
  let projHooks = ir.hooks.projectHooksJson ? structuredClone(ir.hooks.projectHooksJson) : null;
  for (const script of ir.hooks.scriptsToCopy.filter((s) => s.scope === "project")) {
    if (fs.existsSync(script.sourcePath)) {
      const buf = fs.readFileSync(script.sourcePath);
      writeRel(`${compPrefix}${script.targetRelPath}`, buf.toString("utf8"), { mode: 0o755 });
    }
  }
  if (ir.permissions.projectHookGuards.length > 0) {
    writeRel(`${compPrefix}scripts/hook-io.mjs`, buildFailOpenIoHelperSource(), { mode: 0o644 });
    writeRel(
      `${compPrefix}scripts/permission-guard.mjs`,
      buildPermissionGuardScriptSource(ir.permissions.projectHookGuards),
      { mode: 0o755 },
    );
    projHooks = mergePermissionGuardIntoHooksJson(projHooks, {
      groupName: "dual-harness-permission-guard",
      scriptRelPath: "./scripts/permission-guard.mjs",
    });
  }
  if (projHooks && Object.keys(projHooks).length > 0) {
    writeRelJson(`${compPrefix}hooks.json`, projHooks);
  }

  // 6. Workspace .mcp.json
  if (ir.mcps.workspaceMcpConfig) {
    writeRelJson(`${compPrefix}mcp_config.json`, ir.mcps.workspaceMcpConfig, { mode: 0o600 });
  }

  // Emit or merge staging-relative ai-queue.json (supports --mode both without duplicate entries on re-stage!).
  const projectAiQueue = ir.aiQueue
    .filter((item) => item.scope === "project")
    .map((item) => ({
      ...item,
      targetRelPath: `dual-harness/${compPrefix}${item.targetRelPath}`,
    }));
  const aiQueuePath = path.join(stagingDir, "ai-queue.json");
  if (fs.existsSync(aiQueuePath)) {
    const existingQueue = JSON.parse(readTextUtf8(aiQueuePath));
    const mergedMap = new Map();
    for (const item of [...(Array.isArray(existingQueue) ? existingQueue : []), ...projectAiQueue]) {
      const key = `${item.kind || ""}::${item.targetRelPath || ""}::${item.sourcePath || ""}`;
      if (!mergedMap.has(key)) mergedMap.set(key, item);
    }
    writeJsonAtomic(aiQueuePath, Array.from(mergedMap.values()), { writePolicy });
  } else {
    writeJsonAtomic(aiQueuePath, projectAiQueue, { writePolicy });
  }

  writeJsonAtomic(
    path.join(stagingDir, "dual-harness-manifest.json"),
    {
      version: PLUGIN_VERSION,
      mode: "dual-harness",
      isPluginRepo,
      componentRootRel: isPluginRepo ? "dual-harness" : "dual-harness/.agents",
      projectDir: projectDir || null,
      emittedFiles,
      gitExcludeLines,
      aiQueueCount: projectAiQueue.length,
    },
    { writePolicy },
  );

  return {
    overlayDir,
    isPluginRepo,
    emittedFiles,
    gitExcludeLines,
  };
}
