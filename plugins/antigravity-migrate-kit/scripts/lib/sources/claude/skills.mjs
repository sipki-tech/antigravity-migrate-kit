import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CORE_PLUGIN_NAME, LIMITS, STALE_CLAUDE_SKILL_PATH_RE } from "../../constants.mjs";
import {
  isPathInside,
  readTextUtf8,
  slugifyKebab,
  statFollowingSymlink,
  stripBom,
  writeTextAtomic,
} from "../../fs-safe.mjs";
import { composeMarkdown, splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { detectSemanticPortSignals, splitOversizedMarkdown } from "../../parsers/markdown.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

function escapeRegExp(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileSimpleGlobToRegExp(rawGlob) {
  const s = String(rawGlob || "").trim();
  if (!s) return null;
  const collapsed = s.replace(/\*+/g, "*");
  const escaped = collapsed
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesAnySkillGlob(name, compiledGlobs = []) {
  if (!name || !compiledGlobs.length) return false;
  return compiledGlobs.some((re) => re.test(String(name)));
}

export function compareSkillMdIdentity(pathA, pathB) {
  if (!pathA || !pathB) return false;
  try {
    if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return false;
    const normA = stripBom(fs.readFileSync(pathA, "utf8")).replace(/\r\n/g, "\n").trim();
    const normB = stripBom(fs.readFileSync(pathB, "utf8")).replace(/\r\n/g, "\n").trim();
    return normA === normB;
  } catch {
    return false;
  }
}

function formatSkillDestinationPath(prefix, route, fallbackLocation, fallbackPluginName, ref) {
  if (route) {
    if (route.location === "shared-agents") {
      return `${prefix}/.agents/skills/${route.finalName}`;
    }
    if (route.location === "project") {
      return `.agents/skills/${route.finalName}`;
    }
    if (route.location === "plugin" && route.pluginName) {
      return `${prefix}/.gemini/config/plugins/${route.pluginName}/skills/${route.finalName}`;
    }
    return `${prefix}/.gemini/config/skills/${route.finalName}`;
  }

  if (fallbackLocation === "plugin" && fallbackPluginName) {
    return `${prefix}/.gemini/config/plugins/${fallbackPluginName}/skills/${ref}`;
  }
  if (fallbackLocation === "project") {
    return `.agents/skills/${ref}`;
  }
  return `${prefix}/.gemini/config/skills/${ref}`;
}

export function rewriteClaudePathVars(text, kebabNameOrOpts = null) {
  const opts =
    typeof kebabNameOrOpts === "string"
      ? { kebabName: kebabNameOrOpts, finalName: kebabNameOrOpts }
      : kebabNameOrOpts || {};

  const origName = opts.kebabName || null;
  const finalName = opts.finalName || origName;
  const skillRouteMap = opts.skillRouteMap instanceof Map ? opts.skillRouteMap : new Map();
  const sourceHome = opts.sourceHome ? path.resolve(opts.sourceHome).replace(/\/+$/, "") : null;
  const defaultLocation = opts.defaultLocation || "standalone";
  const defaultPluginName = opts.defaultPluginName || null;
  const isAgentBody = Boolean(opts.isAgentBody);

  let out = String(text || "")
    .replace(/\$\{CLAUDE_SKILL_DIR\}\//g, "")
    .replace(/\$\{CLAUDE_SKILL_DIR\}/g, ".");

  out = out.replace(
    /\$\{CLAUDE_PLUGIN_ROOT\}\/(?:\.claude\/)?skills\/([A-Za-z0-9._-]+)(\/)?/g,
    (full, ref, slash) => {
      const refKebab = slugifyKebab(ref, ref);
      if (
        (origName && (ref === origName || refKebab === origName)) ||
        (finalName && (ref === finalName || refKebab === finalName))
      ) {
        return slash ? "" : ".";
      }
      const route = skillRouteMap.get(ref) || skillRouteMap.get(refKebab);
      if (route) {
        const dest = formatSkillDestinationPath(
          "$HOME",
          route,
          defaultLocation,
          defaultPluginName,
          ref,
        );
        return `${dest}${slash || ""}`;
      }
      return `../../skills/${ref}${slash || ""}`;
    },
  );

  out = out
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/\.claude\/(skills|agents|rules|scripts|references)\//g, "../../$1/")
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}\//g, "../../")
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "../..")
    .replace(/\$\{CLAUDE_PROJECT_DIR\}\//g, "")
    .replace(/\$\{CLAUDE_PROJECT_DIR\}/g, ".");

  const homeAlts = [
    "\\$\\{HOME\\}",
    "\\$HOME",
    "~",
    "\\/Users\\/[^/\\s\"'`]+",
    "\\/home\\/[^/\\s\"'`]+",
  ];
  if (sourceHome) {
    const literalHomes = [sourceHome];
    try {
      const realHome = fs.realpathSync(sourceHome).replace(/\/+$/, "");
      if (realHome && realHome !== sourceHome) literalHomes.push(realHome);
    } catch {
      // Ignore if sourceHome does not exist on disk.
    }
    literalHomes.sort((a, b) => b.length - a.length);
    for (const h of literalHomes) {
      homeAlts.unshift(escapeRegExp(h));
    }
  }
  const homePrefixPattern = `(${homeAlts.join("|")})`;

  const normalizeHomePrefix = (matchedPrefix) => {
    if (matchedPrefix === "$HOME" || matchedPrefix === "${HOME}" || matchedPrefix === "~") {
      return matchedPrefix;
    }
    return "$HOME";
  };

  const skillRefRe = new RegExp(
    `(^|[^A-Za-z0-9_/.])${homePrefixPattern}\\/\\.claude\\/skills\\/([A-Za-z0-9._-]+)(?=\\/|$|[\\s"'\`)>\\]};,:])`,
    "g",
  );
  out = out.replace(skillRefRe, (_full, lead, rawPrefix, ref) => {
    const outPrefix = normalizeHomePrefix(rawPrefix);
    const refKebab = slugifyKebab(ref, ref);
    const route = skillRouteMap.get(ref) || skillRouteMap.get(refKebab) || null;
    const dest = formatSkillDestinationPath(
      outPrefix,
      route,
      defaultLocation,
      defaultPluginName,
      ref,
    );
    return `${lead}${dest}`;
  });

  const bareSkillsDirRe = new RegExp(
    `(^|[^A-Za-z0-9_/.])${homePrefixPattern}\\/\\.claude\\/skills(\\/)?(?=$|[\\s"'\`)>\\]};,:*$])`,
    "g",
  );
  out = out.replace(bareSkillsDirRe, (_full, lead, rawPrefix, slash) => {
    const outPrefix = normalizeHomePrefix(rawPrefix);
    let baseDir;
    if (defaultLocation === "plugin" && defaultPluginName) {
      baseDir = `${outPrefix}/.gemini/config/plugins/${defaultPluginName}/skills`;
    } else if (defaultLocation === "project") {
      baseDir = ".agents/skills";
    } else {
      baseDir = `${outPrefix}/.gemini/config/skills`;
    }
    return `${lead}${baseDir}${slash || ""}`;
  });

  out = out.replace(
    /\.\.\/([A-Za-z0-9._-]+)\/(references|scripts|bin|extensions|assets)\//g,
    (full, orig, sub) => {
      const origKebab = slugifyKebab(orig, orig);
      const route = skillRouteMap.get(orig) || skillRouteMap.get(origKebab);
      if (route && route.finalName && route.finalName !== orig) {
        return `../${route.finalName}/${sub}/`;
      }
      return full;
    },
  );

  out = out.replace(
    /(?:^|(?<=[\s"'`(]))skills\/([A-Za-z0-9._-]+)\/(references|scripts|bin|extensions|assets)\//g,
    (full, orig, sub) => {
      const origKebab = slugifyKebab(orig, orig);
      const route = skillRouteMap.get(orig) || skillRouteMap.get(origKebab);
      if (!route || !route.finalName) return full;
      if (isAgentBody) {
        if (route.location === "shared-agents") {
          return `~/.agents/skills/${route.finalName}/${sub}/`;
        }
        if (route.location === "project") {
          return `.agents/skills/${route.finalName}/${sub}/`;
        }
        if (route.location === "plugin") {
          return `../skills/${route.finalName}/${sub}/`;
        }
        return `~/.gemini/config/skills/${route.finalName}/${sub}/`;
      }
      if (
        route.finalName !== orig ||
        defaultLocation === "standalone" ||
        defaultLocation === "plugin"
      ) {
        if (route.location === "shared-agents") {
          return `~/.agents/skills/${route.finalName}/${sub}/`;
        }
        if (route.location === "project") {
          return `.agents/skills/${route.finalName}/${sub}/`;
        }
        if (route.location === "plugin" && defaultLocation !== "plugin" && route.pluginName) {
          return `~/.gemini/config/plugins/${route.pluginName}/skills/${route.finalName}/${sub}/`;
        }
        if (route.location === "standalone" && defaultLocation === "plugin") {
          return `~/.gemini/config/skills/${route.finalName}/${sub}/`;
        }
        return `../${route.finalName}/${sub}/`;
      }
      return full;
    },
  );

  return out;
}

export function rewriteAuxiliarySkillDocs(destSkillDir, rewriteFn, writePolicy = {}) {
  const rewrittenFiles = [];
  if (!destSkillDir || typeof rewriteFn !== "function" || !fs.existsSync(destSkillDir)) {
    return { rewrittenCount: 0, rewrittenFiles };
  }

  const walk = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        if (rel === "SKILL.md") continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext !== ".md" && ext !== ".txt") continue;
        const raw = readTextUtf8(full);
        const updated = rewriteFn(raw);
        if (updated !== raw) {
          writeTextAtomic(full, updated, { writePolicy });
          rewrittenFiles.push(rel);
        }
      }
    }
  };

  walk(destSkillDir, "");
  return { rewrittenCount: rewrittenFiles.length, rewrittenFiles };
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

function allocateDisambiguatedName(baseName, usedNamesSet, forbiddenSets = []) {
  const base = slugifyKebab(baseName, "claude-skill");
  const isTaken = (cand) =>
    usedNamesSet.has(cand) || forbiddenSets.some((s) => s && s.has(cand));
  if (!isTaken(base)) return base;
  let n = 2;
  while (isTaken(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function scanSharedAgentsDirectory(sharedAgentsDir, { emitOversizeWarnings = true, warnings = [] } = {}) {
  const byKebab = new Map();
  if (!sharedAgentsDir || !fs.existsSync(sharedAgentsDir)) return byKebab;

  let entries;
  try {
    entries = fs.readdirSync(sharedAgentsDir).sort((a, b) => a.localeCompare(b));
  } catch {
    return byKebab;
  }

  const warnedOversize = new Set();
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const full = path.join(sharedAgentsDir, name);
    const info = statFollowingSymlink(full);
    if (!info || !info.stat.isDirectory()) continue;

    const skillMd = path.join(info.realPath, "SKILL.md");
    const entryKebab = slugifyKebab(name, name);
    let declaredKebab = entryKebab;

    if (fs.existsSync(skillMd)) {
      try {
        const parsed = splitFrontmatter(readTextUtf8(skillMd));
        if (parsed.data.name) {
          declaredKebab = slugifyKebab(parsed.data.name, entryKebab);
        }
        if (emitOversizeWarnings) {
          const bodyBytes = Buffer.byteLength(parsed.body, "utf8");
          if (bodyBytes > LIMITS.MAX_FILE_BYTES && !warnedOversize.has(declaredKebab)) {
            warnedOversize.add(declaredKebab);
            warnings.push({
              code: "SHARED_SKILL_OVER_24KB",
              sourcePath: skillMd,
              name: declaredKebab,
              bytes: bodyBytes,
              message: `Shared skill "${declaredKebab}" in ~/.agents/skills/ is ${bodyBytes} B (> 24,000 B Antigravity truncation cap). Split it into references/ to prevent silent truncation.`,
            });
          }
        }
      } catch {
        // Non-fatal.
      }
    }

    const record = { dir: info.realPath, skillMd, dirName: name, declaredKebab };
    if (!byKebab.has(entryKebab)) byKebab.set(entryKebab, record);
    if (!byKebab.has(declaredKebab)) byKebab.set(declaredKebab, record);
  }

  return byKebab;
}

function stripMigrateKitAutoWrappers(body) {
  return String(body || "")
    .replace(/^##\s+Isolated Execution[\s\S]*?(?=\n##\s|\n#\s|$)/i, "")
    .replace(/^##\s+Input Parameters[\s\S]*?(?=\n##\s|\n#\s|$)/i, "")
    .replace(/\n##\s+Bundled References[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isSameMigratedSkillOnRerun(
  sourceSkillMdPath,
  existingGeminiSkillMdPath,
  { sourceParsed, origName, finalName, sourceHome, managedSet },
) {
  if (managedSet && managedSet.has(finalName)) return true;
  if (compareSkillMdIdentity(sourceSkillMdPath, existingGeminiSkillMdPath)) return true;
  if (!existingGeminiSkillMdPath || !fs.existsSync(existingGeminiSkillMdPath)) return false;

  try {
    const existingParsed = splitFrontmatter(readTextUtf8(existingGeminiSkillMdPath));
    const expectedDesc = buildDescription(sourceParsed.data, origName).replace(/\s+/g, " ").trim();
    const existingDesc = String(existingParsed.data.description || "").replace(/\s+/g, " ").trim();
    if (!expectedDesc || expectedDesc !== existingDesc) return false;

    const previewBody = rewriteClaudePathVars(sourceParsed.body, {
      kebabName: origName,
      finalName,
      sourceHome,
      defaultLocation: "standalone",
    });
    const normSrc = stripMigrateKitAutoWrappers(previewBody);
    const normExt = stripMigrateKitAutoWrappers(existingParsed.body);
    if (!normSrc || !normExt) return normSrc === normExt;
    if (normSrc === normExt) return true;

    const prefixLen = Math.min(256, normSrc.length, normExt.length);
    return prefixLen > 0 && normSrc.slice(0, prefixLen) === normExt.slice(0, prefixLen);
  } catch {
    return false;
  }
}

export function convertClaudeSkillsAndCommands(
  discovery,
  {
    symlinksMode = "skip-shared",
    skillsTarget = "standalone",
    pluginName = DEFAULT_CORE_PLUGIN_NAME,
    maxSkillBytes = LIMITS.SAFE_SKILL_SPLIT_BYTES,
    slashOnlySkills = [],
    extraSkillDirs = [],
    extraCommandDirs = [],
    scanSharedAgentsOversize = true,
    initialSkillRouteMap = null,
  } = {},
) {
  const safePluginName = slugifyKebab(pluginName, DEFAULT_CORE_PLUGIN_NAME);
  const compiledSlashGlobs = (Array.isArray(slashOnlySkills) ? slashOnlySkills : [])
    .map((g) => compileSimpleGlobToRegExp(g))
    .filter(Boolean);

  const skills = [];
  const synthesizedAgents = [];
  const skipped = [];
  const warnings = [];
  const aiQueue = [];
  const seenNames = new Map();
  const usedGlobalNames = new Set();
  const globalSkillRouteMap = new Map(initialSkillRouteMap instanceof Map ? initialSkillRouteMap : []);
  const projectSkillRouteMap = new Map();
  const skillRenameMap = {};
  const externalRepoSymlinksMaterialized = [];
  const skippedSharedNames = [];
  const candidates = [];

  const sharedAgentsDir = discovery.antigravityTarget?.sharedAgentsSkillsDir || null;
  const sharedAgentsByKebab = scanSharedAgentsDirectory(sharedAgentsDir, {
    emitOversizeWarnings: Boolean(scanSharedAgentsOversize),
    warnings,
  });

  const existingGeminiSkillSet = new Set(
    discovery.antigravityTarget?.existingGeminiSkills ||
      discovery.antigravityTarget?.existingSkills ||
      [],
  );
  const existingGeminiSkillsDir =
    discovery.antigravityTarget?.existingGeminiSkillsDir ||
    (discovery.antigravityTarget?.geminiDir
      ? path.join(discovery.antigravityTarget.geminiDir, "config/skills")
      : null);
  const managedMigrateKitSkillSet = new Set(
    discovery.antigravityTarget?.managedMigrateKitSkills || [],
  );

  const registerRoute = (scope, keys, route) => {
    const targetMap = scope === "project" ? projectSkillRouteMap : globalSkillRouteMap;
    for (const k of keys) {
      if (k) targetMap.set(k, route);
    }
  };

  const collectSkillsFromDir = (skillsDir, scope, originLabel) => {
    if (!skillsDir || !fs.existsSync(skillsDir)) return;
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      if (entry.name === ".trash" || entry.name === ".DS_Store") continue;
      const fullPath = path.join(skillsDir, entry.name);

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

      const skillMdPath = path.join(resolvedPath, "SKILL.md");

      if (entry.name === "synced" && !fs.existsSync(skillMdPath)) {
        skipped.push({
          scope,
          name: entry.name,
          sourcePath: fullPath,
          reason: "SKIP_CLAUDE_SYNCED_BUILTIN_CACHE",
          note: "Claude Code built-in synced skills cache directory (no root SKILL.md).",
        });
        continue;
      }

      const isSharedAgentsSymlink =
        isSymlink && sharedAgentsDir && isPathInside(resolvedPath, sharedAgentsDir);

      if (isSharedAgentsSymlink && symlinksMode === "skip-shared") {
        let origKebab = slugifyKebab(entry.name, entry.name);
        if (fs.existsSync(skillMdPath)) {
          try {
            const p = splitFrontmatter(readTextUtf8(skillMdPath));
            if (p.data.name) origKebab = slugifyKebab(p.data.name, origKebab);
          } catch {
            // Keep folder slug.
          }
        }
        const sharedDirName = path.basename(resolvedPath);
        skipped.push({
          scope,
          name: origKebab,
          sourcePath: fullPath,
          reason: "SKIP_SHARED_AGENTS_SYMLINK",
          note: "Already present in ~/.agents/skills/ (loaded by agy CLI 1.5.16+, NOT App 2.0/IDE).",
        });
        skippedSharedNames.push(origKebab);
        registerRoute(scope, [origKebab, entry.name, slugifyKebab(entry.name)], {
          location: "shared-agents",
          finalName: sharedDirName,
          pluginName: null,
        });
        continue;
      }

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
      const entryKebab = slugifyKebab(entry.name, entry.name);
      const origKebab = slugifyKebab(parsed.data.name || entry.name, entryKebab);

      const sharedMatch =
        scope === "global" && !isSharedAgentsSymlink
          ? sharedAgentsByKebab.get(origKebab) || sharedAgentsByKebab.get(entryKebab) || null
          : null;

      let finalName = origKebab;
      let wasDisambiguatedForShared = false;

      if (sharedMatch) {
        const isIdentical = compareSkillMdIdentity(skillMdPath, sharedMatch.skillMd);
        if (isIdentical && symlinksMode === "skip-shared") {
          skipped.push({
            scope,
            name: origKebab,
            sourcePath: fullPath,
            reason: "SKIP_SHARED_AGENTS_IDENTICAL_COPY",
            note: "Identical SKILL.md already present in ~/.agents/skills/ (skipped under --symlinks skip-shared).",
          });
          skippedSharedNames.push(origKebab);
          registerRoute(scope, [origKebab, entry.name, entryKebab], {
            location: "shared-agents",
            finalName: sharedMatch.dirName,
            pluginName: null,
          });
          continue;
        }
        if (!isIdentical) {
          finalName = allocateDisambiguatedName(`claude-${origKebab}`, usedGlobalNames, [
            sharedAgentsByKebab,
            skillsTarget === "standalone" ? existingGeminiSkillSet : null,
          ]);
          wasDisambiguatedForShared = true;
          skillRenameMap[origKebab] = finalName;
          warnings.push({
            code: "SKILL_RENAMED_SHARED_COLLISION",
            sourcePath: fullPath,
            originalName: origKebab,
            renamedTo: finalName,
            message: `Skill "${origKebab}" differs from ~/.agents/skills/${sharedMatch.dirName}; kept both by renaming migrated copy to "${finalName}".`,
          });
        }
      }

      if (
        scope === "global" &&
        skillsTarget === "standalone" &&
        existingGeminiSkillsDir &&
        existingGeminiSkillSet.has(finalName)
      ) {
        const existingSkillMd = path.join(existingGeminiSkillsDir, finalName, "SKILL.md");
        if (
          !isSameMigratedSkillOnRerun(skillMdPath, existingSkillMd, {
            sourceParsed: parsed,
            origName: origKebab,
            finalName,
            sourceHome: discovery.sourceHome,
            managedSet: managedMigrateKitSkillSet,
          })
        ) {
          const priorName = finalName;
          const candidateBase = finalName.startsWith("claude-") ? finalName : `claude-${origKebab}`;
          finalName = allocateDisambiguatedName(candidateBase, usedGlobalNames, [
            sharedAgentsByKebab,
            existingGeminiSkillSet,
          ]);
          skillRenameMap[origKebab] = finalName;
          warnings.push({
            code: "SKILL_COLLIDES_EXISTING_GEMINI_SKILL",
            sourcePath: fullPath,
            originalName: priorName,
            renamedTo: finalName,
            message: `Pre-existing unrelated skill at ~/.gemini/config/skills/${priorName} preserved; renamed migrated copy to "${finalName}".`,
          });
        }
      }

      const collisionKey = `${scope}:${finalName}`;
      if (seenNames.has(collisionKey)) {
        warnings.push({
          code: "SKILL_NAME_COLLISION",
          sourcePath: fullPath,
          message: `Duplicate skill name "${finalName}" (keeping first from ${seenNames.get(collisionKey)}).`,
        });
        continue;
      }
      seenNames.set(collisionKey, originLabel);
      if (scope === "global") usedGlobalNames.add(finalName);

      if ((sharedMatch && !wasDisambiguatedForShared) || (isSharedAgentsSymlink && symlinksMode === "materialize")) {
        warnings.push({
          code: "OVERLAP_AGENTS_SKILLS",
          sourcePath: fullPath,
          name: finalName,
          message: `Skill "${finalName}" overlaps ~/.agents/skills/${finalName}; materialized copy is co-loaded alongside ~/.agents/skills/ in CLI and adds App 2.0/IDE support.`,
        });
      } else if (isSymlink && !isSharedAgentsSymlink) {
        externalRepoSymlinksMaterialized.push({
          name: finalName,
          originalName: entry.name,
          sourcePath: fullPath,
          target: symlinkTarget,
          resolvedPath,
        });
        warnings.push({
          code: "EXTERNAL_SYMLINK_MATERIALIZED",
          sourcePath: fullPath,
          name: finalName,
          message: `Materialized external symlink "${entry.name}" as real files (zero symlinks emitted).`,
        });
      }

      const targetLocation =
        scope === "project" ? "project" : skillsTarget === "plugin" ? "plugin" : "standalone";
      const targetPluginName = targetLocation === "plugin" ? safePluginName : null;

      registerRoute(scope, [origKebab, finalName, entry.name, entryKebab], {
        location: targetLocation,
        finalName,
        pluginName: targetPluginName,
      });

      candidates.push({
        kind: "skill",
        scope,
        origin: originLabel,
        origKebab,
        finalName,
        targetLocation,
        targetPluginName,
        sourceDir: resolvedPath,
        sourcePath: skillMdPath,
        isSymlink,
        isSharedAgentsSymlink,
        parsed,
      });
    }
  };

  const collectCommandsFromDir = (commandsDir, scope, originLabel) => {
    if (!commandsDir || !fs.existsSync(commandsDir)) return;
    for (const cmd of walkCommands(commandsDir)) {
      assertPathNotHardBlocked(cmd.full);
      const raw = readTextUtf8(cmd.full);
      const parsed = splitFrontmatter(raw);
      const origFlatName = slugifyKebab(cmd.rel.replace(/\.md$/i, "").replace(/\//g, "-"));
      let finalName = origFlatName;

      if (scope === "global") {
        if (sharedAgentsByKebab.has(finalName)) {
          finalName = allocateDisambiguatedName(`claude-${origFlatName}`, usedGlobalNames, [
            sharedAgentsByKebab,
            skillsTarget === "standalone" ? existingGeminiSkillSet : null,
          ]);
          skillRenameMap[origFlatName] = finalName;
          warnings.push({
            code: "SKILL_RENAMED_SHARED_COLLISION",
            sourcePath: cmd.full,
            originalName: origFlatName,
            renamedTo: finalName,
            message: `Command "${origFlatName}" collides with ~/.agents/skills/${origFlatName}; renamed migrated slash-only skill to "${finalName}".`,
          });
        }
        if (
          skillsTarget === "standalone" &&
          existingGeminiSkillsDir &&
          existingGeminiSkillSet.has(finalName)
        ) {
          const existingSkillMd = path.join(existingGeminiSkillsDir, finalName, "SKILL.md");
          if (
            !isSameMigratedSkillOnRerun(cmd.full, existingSkillMd, {
              sourceParsed: parsed,
              origName: origFlatName,
              finalName,
              sourceHome: discovery.sourceHome,
              managedSet: managedMigrateKitSkillSet,
            })
          ) {
            const priorName = finalName;
            const candidateBase = finalName.startsWith("claude-")
              ? finalName
              : `claude-${origFlatName}`;
            finalName = allocateDisambiguatedName(candidateBase, usedGlobalNames, [
              sharedAgentsByKebab,
              existingGeminiSkillSet,
            ]);
            skillRenameMap[origFlatName] = finalName;
            warnings.push({
              code: "SKILL_COLLIDES_EXISTING_GEMINI_SKILL",
              sourcePath: cmd.full,
              originalName: priorName,
              renamedTo: finalName,
              message: `Pre-existing unrelated skill at ~/.gemini/config/skills/${priorName} preserved; renamed migrated command to "${finalName}".`,
            });
          }
        }
      }

      const collisionKey = `${scope}:${finalName}`;
      if (seenNames.has(collisionKey)) {
        warnings.push({
          code: "COMMAND_SKILL_COLLISION",
          sourcePath: cmd.full,
          message: `Command "${finalName}" collides with an existing skill name; keeping first.`,
        });
        continue;
      }
      seenNames.set(collisionKey, originLabel);
      if (scope === "global") usedGlobalNames.add(finalName);

      const targetLocation =
        scope === "project" ? "project" : skillsTarget === "plugin" ? "plugin" : "standalone";
      const targetPluginName = targetLocation === "plugin" ? safePluginName : null;

      registerRoute(scope, [origFlatName, finalName], {
        location: targetLocation,
        finalName,
        pluginName: targetPluginName,
      });

      candidates.push({
        kind: "command-as-skill",
        scope,
        origin: originLabel,
        origKebab: origFlatName,
        finalName,
        targetLocation,
        targetPluginName,
        sourceDir: null,
        sourcePath: cmd.full,
        isSymlink: false,
        isSharedAgentsSymlink: false,
        parsed,
      });
    }
  };

  if (discovery.claudeDirExists) {
    collectSkillsFromDir(path.join(discovery.claudeDir, "skills"), "global", "~/.claude/skills");
    collectCommandsFromDir(path.join(discovery.claudeDir, "commands"), "global", "~/.claude/commands");
  }

  if (discovery.projectDir) {
    collectSkillsFromDir(path.join(discovery.projectDir, ".claude/skills"), "project", ".claude/skills");
    collectCommandsFromDir(path.join(discovery.projectDir, ".claude/commands"), "project", ".claude/commands");
  }

  for (const extra of extraSkillDirs) {
    collectSkillsFromDir(extra.dir, extra.scope || "global", extra.origin || extra.dir);
  }
  for (const extra of extraCommandDirs) {
    collectCommandsFromDir(extra.dir, extra.scope || "global", extra.origin || extra.dir);
  }

  if (skippedSharedNames.length > 0) {
    warnings.push({
      code: "SHARED_SKILLS_SKIPPED_SUMMARY",
      count: skippedSharedNames.length,
      names: skippedSharedNames,
      message: `Skipped ${skippedSharedNames.length} skill(s) already identical in ~/.agents/skills/ (${skippedSharedNames.join(", ")}); agy CLI 1.5.16+ reads ~/.agents/skills/ directly (App 2.0 & IDE may need --symlinks materialize).`,
    });
  }

  const projectMergedRouteMap = new Map([...globalSkillRouteMap, ...projectSkillRouteMap]);

  for (const cand of candidates) {
    const { parsed, finalName, origKebab, scope, sourcePath, sourceDir } = cand;
    const isCommand = cand.kind === "command-as-skill";
    const routeMapForCand = scope === "project" ? projectMergedRouteMap : globalSkillRouteMap;

    const sourceHadDisableModelInvocation = isCommand
      ? true
      : parsed.data["disable-model-invocation"] === true;
    const explicitSlashOnly = isCommand ? false : matchesAnySkillGlob(finalName, compiledSlashGlobs);

    const fm = {
      name: finalName,
      description: buildDescription(parsed.data, finalName),
    };
    if (isCommand || sourceHadDisableModelInvocation || explicitSlashOnly) {
      fm["disable-model-invocation"] = true;
    }
    if (!isCommand && (parsed.data["user-invocable"] === false || parsed.data["disable-slash-command"] === true)) {
      fm["disable-slash-command"] = true;
    }

    const companionAgentName = maybeSynthesizeForkWorker(parsed.data, {
      scope,
      sourcePath,
      kebabName: finalName,
      synthesizedAgents,
      warnings,
    });

    const rewriteAuxiliaryText = (inputText) =>
      rewriteClaudePathVars(inputText, {
        kebabName: origKebab,
        finalName,
        skillRouteMap: routeMapForCand,
        sourceHome: discovery.sourceHome,
        defaultLocation: cand.targetLocation,
        defaultPluginName: cand.targetPluginName,
      });

    const rewrittenBody = rewriteAuxiliaryText(parsed.body);
    let body = prependForkDelegationNote(rewrittenBody, companionAgentName);

    const hasArgHints = isCommand
      ? Boolean(parsed.data["argument-hint"]) || /\$ARGUMENTS\b|\$[0-9]\b/.test(body)
      : Boolean(parsed.data["argument-hint"]) ||
        Boolean(parsed.data.arguments) ||
        /\$ARGUMENTS\b|\$[0-9]\b/.test(body);

    if (hasArgHints && !/^##\s+Input Parameters/m.test(body)) {
      const hint = parsed.data["argument-hint"]
        ? `Expected arguments: \`${parsed.data["argument-hint"]}\`.`
        : isCommand
          ? `Extract any arguments provided after \`/${finalName}\` from the user message.`
          : "Extract any arguments provided after the slash command from the user message.";
      body = `## Input Parameters\n\n${hint}\n\n${body.trimStart()}`;
    }

    const existingRefs = new Set();
    if (sourceDir) {
      const refsDir = path.join(sourceDir, "references");
      if (fs.existsSync(refsDir) && fs.statSync(refsDir).isDirectory()) {
        for (const rf of fs.readdirSync(refsDir)) existingRefs.add(rf);
      }
    }

    const splitRes = splitOversizedMarkdown(body, {
      maxBytes: maxSkillBytes,
      existingRefFiles: existingRefs,
    });

    if (!isCommand && splitRes.wasSplit) {
      warnings.push({
        code: "SKILL_SPLIT_FOR_24KB_CAP",
        sourcePath,
        name: finalName,
        originalBytes: splitRes.originalBytes,
        finalBytes: splitRes.finalBytes,
        extractedRefs: splitRes.references.map((r) => r.fileName),
        message: `Losslessly split "${finalName}" (${splitRes.originalBytes} B -> ${splitRes.finalBytes} B) into ${splitRes.references.length} file(s) under references/.`,
      });
    }

    const semanticSignals = detectSemanticPortSignals(rewrittenBody);
    if (STALE_CLAUDE_SKILL_PATH_RE.test(rewrittenBody)) {
      semanticSignals.push("stale-claude-skill-path");
    }
    if (!isCommand && parsed.data.hooks) semanticSignals.push("skill-scoped-hooks");
    if (companionAgentName) {
      semanticSignals.push(isCommand ? "command-context-fork" : "skill-context-fork");
    }

    if (semanticSignals.length > 0) {
      aiQueue.push({
        kind: cand.kind,
        scope,
        name: finalName,
        targetRelPath: `skills/${finalName}/SKILL.md`,
        sourcePath,
        signals: semanticSignals,
      });
    }

    skills.push({
      scope,
      origin: cand.origin,
      kind: cand.kind,
      name: finalName,
      originalName: origKebab,
      targetLocation: cand.targetLocation,
      targetPluginName: cand.targetPluginName,
      sourceDir,
      sourcePath,
      isSymlink: cand.isSymlink,
      isSharedAgentsSymlink: cand.isSharedAgentsSymlink,
      sourceHadDisableModelInvocation,
      explicitSlashOnly,
      wasSplit: splitRes.wasSplit,
      originalBodyBytes: splitRes.originalBytes,
      finalBodyBytes: splitRes.finalBytes,
      frontmatter: fm,
      skillMdContent: composeMarkdown(fm, splitRes.body),
      generatedReferences: splitRes.references,
      companionAgentName,
      semanticSignals,
      rewriteAuxiliaryText,
    });
  }

  return {
    skills,
    synthesizedAgents,
    skipped,
    warnings,
    aiQueue,
    skillRouteMap: globalSkillRouteMap,
    projectSkillRouteMap,
    skillRenameMap,
    externalRepoSymlinksMaterialized,
  };
}
