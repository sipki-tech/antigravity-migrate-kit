// Rules converter: CLAUDE.md, CLAUDE.local.md, subdir CLAUDE.md, .claude/rules/**/*.md
// -> Antigravity AGENTS.md & rules/*.md with brace expansion, @path rewrite,
// collision-safe slugs, separate global/project budgets, and 20k-token budget tracking.

import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../../constants.mjs";
import { estimateTokens, readTextUtf8, slugifyKebab, statFollowingSymlink } from "../../fs-safe.mjs";
import { composeMarkdown, splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { rewriteAtIncludes, stripHtmlCommentsOutsideFences } from "../../parsers/markdown.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

export function expandBraceGlob(pattern, maxExpansions = 256) {
  const results = [String(pattern || "").trim()];
  const findInnermostBrace = (str) => {
    let open = -1;
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] === "{") open = i;
      else if (str[i] === "}" && open !== -1) return { open, close: i };
    }
    return null;
  };

  while (true) {
    const idx = results.findIndex((p) => findInnermostBrace(p) !== null);
    if (idx === -1) break;
    const cur = results.splice(idx, 1)[0];
    const span = findInnermostBrace(cur);
    const prefix = cur.slice(0, span.open);
    const suffix = cur.slice(span.close + 1);
    const alts = cur.slice(span.open + 1, span.close).split(",");
    for (const alt of alts) {
      if (results.length >= maxExpansions) break;
      results.push(`${prefix}${alt.trim()}${suffix}`);
    }
    if (results.length >= maxExpansions) break;
  }

  return Array.from(new Set(results.filter(Boolean)));
}

export function normalizeClaudePathsToAntigravityGlobs(pathsField) {
  const list = Array.isArray(pathsField)
    ? pathsField
    : typeof pathsField === "string"
      ? [pathsField]
      : [];
  const expanded = [];
  let hadBraces = false;
  for (const item of list) {
    const s = String(item || "").trim();
    if (!s) continue;
    if (s.includes("{") && s.includes("}")) hadBraces = true;
    expanded.push(...expandBraceGlob(s));
  }
  return {
    globsString: Array.from(new Set(expanded)).join(", "),
    hadBraces,
    count: expanded.length,
  };
}

function walkMarkdownFiles(dir, relPrefix = "", out = [], visitedDirs = new Set()) {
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
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dirInfo.realPath, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const info = statFollowingSymlink(full);
    if (!info) continue;
    if (info.stat.isDirectory()) {
      walkMarkdownFiles(info.realPath, rel, out, visitedDirs);
    } else if (info.stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ full: info.realPath, rel });
    }
  }
  visitedDirs.delete(dirKey);
  return out;
}

function findSubdirClaudeMds(projectDir, maxDepth = 4) {
  const found = [];
  const visitedDirs = new Set();
  const walk = (dir, relBase, depth) => {
    if (depth > maxDepth) return;
    const dirInfo = statFollowingSymlink(dir);
    if (!dirInfo || !dirInfo.stat.isDirectory()) return;
    const dirKey = `${dirInfo.stat.dev}:${dirInfo.stat.ino}`;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = fs.readdirSync(dirInfo.realPath, { withFileTypes: true });
    } catch {
      visitedDirs.delete(dirKey);
      return;
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "build"
      ) {
        continue;
      }
      const full = path.join(dirInfo.realPath, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const info = statFollowingSymlink(full);
      if (info && info.stat.isDirectory()) {
        const subClaude = path.join(info.realPath, "CLAUDE.md");
        const subInfo = statFollowingSymlink(subClaude);
        if (subInfo && subInfo.stat.isFile()) {
          found.push({ full: subInfo.realPath, subdirRel: rel });
        }
        walk(info.realPath, rel, depth + 1);
      }
    }
    visitedDirs.delete(dirKey);
  };
  walk(projectDir, "", 1);
  return found;
}

function processRuleBody(rawBody, { baseDir, homeDir, workspaceScoped = false, workspaceRoot = null }) {
  const noHtmlComments = stripHtmlCommentsOutsideFences(rawBody);
  return rewriteAtIncludes(noHtmlComments, { baseDir, homeDir, workspaceScoped, workspaceRoot });
}

export function convertClaudeRules(discovery, opts = {}) {
  const globalRules = [];
  const projectRules = [];
  const warnings = [];
  // Reserve headroom for rules/user-preferences.md (up to 4 KB ~ 1,150 tokens) in global budget.
  const reservedUserPrefTokens = Math.ceil(LIMITS.MAX_USER_PREFS_BYTES / 3.5);
  let globalAlwaysOnTokens = 0;
  let projectAlwaysOnTokens = 0;

  // Case-insensitive slug registry per scope (protects APFS rules/AGENTS.md & foo/bar vs foo-bar).
  const usedGlobalRelPaths = new Set(["rules/agents.md", "rules/gemini.md", "rules/user-preferences.md"]);
  const usedProjectRelPaths = new Set([".agents/rules/agents.md", ".agents/rules/gemini.md"]);

  const allocateUniqueRulePath = (dirPrefix, rawSlug, usedSet) => {
    let base = slugifyKebab(rawSlug, "rule");
    if (base === "agents" || base === "gemini") base = `claude-${base}`;
    let cand = `${dirPrefix}/${base}.md`;
    let n = 2;
    while (usedSet.has(cand.toLowerCase())) {
      cand = `${dirPrefix}/${base}-${n}.md`;
      n += 1;
    }
    usedSet.add(cand.toLowerCase());
    return cand;
  };

  const trackAndBuildRule = ({
    scope,
    sourcePath,
    targetRelPath,
    isPlainAgentsMd,
    frontmatter,
    rawBody,
    baseDir,
    gitExclude = false,
  }) => {
    const processed = processRuleBody(rawBody, {
      baseDir,
      homeDir: discovery.sourceHome,
      workspaceScoped: scope === "project",
      workspaceRoot: scope === "project" ? discovery.projectDir : null,
    });
    if (processed.blockedIncludes.length > 0) {
      warnings.push({
        code: "RULE_BLOCKED_CREDENTIAL_INCLUDE",
        sourcePath,
        blockedIncludes: processed.blockedIncludes,
        message: `Removed ${processed.blockedIncludes.length} blocked credential @include reference(s).`,
      });
    }
    if (processed.outsideWorkspaceIncludes?.length > 0) {
      warnings.push({
        code: "RULE_INCLUDE_OUTSIDE_WORKSPACE",
        sourcePath,
        outsideWorkspaceIncludes: processed.outsideWorkspaceIncludes,
        message: `Kept ${processed.outsideWorkspaceIncludes.length} external @include reference(s) as plain text (Antigravity 1.5.32+ blocks workspace @[...] includes outside repo root).`,
      });
    }

    const finalFm = frontmatter ? { ...frontmatter } : null;
    let finalBody = processed.body.trim();

    if (processed.expandedBytes > LIMITS.MAX_FILE_BYTES) {
      const externalBloat = processed.bodyBytes <= 23_500;
      warnings.push({
        code: "RULE_OVER_24KB",
        sourcePath,
        expandedBytes: processed.expandedBytes,
        message: externalBloat
          ? `Rule exceeds 24,000 B after expanding @[label](path) includes (${processed.expandedBytes} B); consider replacing large @includes with read_file instructions.`
          : `Rule exceeds 24,000 B (${processed.expandedBytes} B); truncated safely at line boundary.`,
      });
      if (!externalBloat) {
        const lines = finalBody.split("\n");
        let acc = "";
        for (const l of lines) {
          if (Buffer.byteLength(`${acc}${l}\n`, "utf8") > 23_500) break;
          acc += `${l}\n`;
        }
        finalBody = `${acc.trimEnd()}\n\n<!-- Truncated by antigravity-migrate-kit at Antigravity 24KB limit; move reference bulk to a skill references/ folder. -->`;
      }
    }

    const estTokens = estimateTokens(finalBody);
    const scopeBudgetUsed =
      scope === "global" ? globalAlwaysOnTokens + reservedUserPrefTokens : projectAlwaysOnTokens;

    if (isPlainAgentsMd || finalFm?.trigger === "always_on") {
      if (!isPlainAgentsMd && scopeBudgetUsed + estTokens > LIMITS.SAFE_ALWAYS_ON_TOKENS) {
        warnings.push({
          code: "RULE_DEMOTED_BUDGET",
          sourcePath,
          estTokens,
          message: `Demoted rule to trigger: model_decision to stay below Antigravity's 20,000-token budget (#1254).`,
        });
        finalFm.trigger = "model_decision";
        if (!finalFm.description) {
          finalFm.description = `Migrated from ${path.basename(sourcePath)}; apply when relevant.`;
        }
      } else if (scope === "global") {
        globalAlwaysOnTokens += estTokens;
      } else {
        projectAlwaysOnTokens += estTokens;
      }
    }

    const content = isPlainAgentsMd ? `${finalBody}\n` : composeMarkdown(finalFm, finalBody);

    const record = {
      scope,
      sourcePath,
      targetRelPath,
      isPlainAgentsMd,
      trigger: isPlainAgentsMd ? "always_on" : finalFm.trigger,
      globs: finalFm?.globs || null,
      rewrittenAtIncludes: processed.rewrittenPaths,
      bytes: Buffer.byteLength(content, "utf8"),
      expandedBytes: processed.expandedBytes,
      estTokens,
      gitExclude,
      content,
    };

    if (scope === "global") globalRules.push(record);
    else projectRules.push(record);
  };

  const buildRuleFrontmatter = (data, sourcePath) => {
    const fm = {};
    if (data.paths !== undefined && data.paths !== null) {
      const { globsString, hadBraces } = normalizeClaudePathsToAntigravityGlobs(data.paths);
      if (globsString) {
        fm.trigger = "glob";
        fm.globs = globsString;
        if (hadBraces) {
          warnings.push({
            code: "GLOB_BRACES_EXPANDED",
            sourcePath,
            message: `Expanded {a,b} braces into flat CSV globs: "${globsString}".`,
          });
        }
        return fm;
      }
      warnings.push({
        code: "EMPTY_RULE_PATHS_FALLBACK",
        sourcePath,
        message: `Empty paths: array in ${path.basename(sourcePath)}; falling back to trigger: model_decision.`,
      });
      fm.trigger = "model_decision";
      fm.description = String(data.description || `Migrated rule from ${path.basename(sourcePath)}.`);
      return fm;
    }
    if (data.description) {
      fm.trigger = "model_decision";
      fm.description = String(data.description);
      return fm;
    }
    fm.trigger = "always_on";
    return fm;
  };

  // 1. Global ~/.claude/CLAUDE.md + ~/.claude/rules/**/*.md
  if (discovery.claudeDirExists) {
    const globalClaudeMd = path.join(discovery.claudeDir, "CLAUDE.md");
    if (fs.existsSync(globalClaudeMd)) {
      assertPathNotHardBlocked(globalClaudeMd);
      const parsed = splitFrontmatter(readTextUtf8(globalClaudeMd));
      trackAndBuildRule({
        scope: "global",
        sourcePath: globalClaudeMd,
        targetRelPath: "rules/AGENTS.md",
        isPlainAgentsMd: true,
        frontmatter: null,
        rawBody: parsed.body,
        baseDir: discovery.claudeDir,
      });
    }

    const globalRulesDir = path.join(discovery.claudeDir, "rules");
    for (const file of walkMarkdownFiles(globalRulesDir)) {
      assertPathNotHardBlocked(file.full);
      const parsed = splitFrontmatter(readTextUtf8(file.full));
      const targetRelPath = allocateUniqueRulePath(
        "rules",
        file.rel.replace(/\.md$/i, "").replace(/\//g, "-"),
        usedGlobalRelPaths,
      );
      trackAndBuildRule({
        scope: "global",
        sourcePath: file.full,
        targetRelPath,
        isPlainAgentsMd: false,
        frontmatter: buildRuleFrontmatter(parsed.data, file.full),
        rawBody: parsed.body,
        baseDir: path.dirname(file.full),
      });
    }
  }

  const extraClaudeMds = [
    ...(opts.extraClaudeMdPath ? [opts.extraClaudeMdPath] : []),
    ...(Array.isArray(opts.extraClaudeMdPaths) ? opts.extraClaudeMdPaths : []),
  ];
  for (const extraMd of extraClaudeMds) {
    if (!extraMd || !fs.existsSync(extraMd)) continue;
    assertPathNotHardBlocked(extraMd);
    const parsed = splitFrontmatter(readTextUtf8(extraMd));
    const hasAgentsMd = globalRules.some((r) => r.targetRelPath === "rules/AGENTS.md");
    trackAndBuildRule({
      scope: "global",
      sourcePath: extraMd,
      targetRelPath: hasAgentsMd
        ? allocateUniqueRulePath("rules", "plugin-claude", usedGlobalRelPaths)
        : "rules/AGENTS.md",
      isPlainAgentsMd: !hasAgentsMd,
      frontmatter: hasAgentsMd ? { trigger: "always_on" } : null,
      rawBody: parsed.body,
      baseDir: path.dirname(extraMd),
    });
  }

  const extraRuleDirsList = [
    ...(opts.extraRulesDir ? [opts.extraRulesDir] : []),
    ...(Array.isArray(opts.extraRuleDirs) ? opts.extraRuleDirs : []),
  ];
  for (const extraDir of extraRuleDirsList) {
    if (!extraDir || !fs.existsSync(extraDir)) continue;
    for (const file of walkMarkdownFiles(extraDir)) {
      assertPathNotHardBlocked(file.full);
      const parsed = splitFrontmatter(readTextUtf8(file.full));
      const targetRelPath = allocateUniqueRulePath(
        "rules",
        file.rel.replace(/\.md$/i, "").replace(/\//g, "-"),
        usedGlobalRelPaths,
      );
      trackAndBuildRule({
        scope: "global",
        sourcePath: file.full,
        targetRelPath,
        isPlainAgentsMd: false,
        frontmatter: buildRuleFrontmatter(parsed.data, file.full),
        rawBody: parsed.body,
        baseDir: path.dirname(file.full),
      });
    }
  }

  // 2. Project workspace rules (load BOTH root CLAUDE.md and .claude/CLAUDE.md when both exist!)
  if (discovery.projectDir && fs.existsSync(discovery.projectDir)) {
    const topClaudeMd = path.join(discovery.projectDir, "CLAUDE.md");
    const dotClaudeMd = path.join(discovery.projectDir, ".claude/CLAUDE.md");
    const hasTop = Boolean(statFollowingSymlink(topClaudeMd)?.stat.isFile());
    const hasDot = Boolean(statFollowingSymlink(dotClaudeMd)?.stat.isFile());

    if (hasTop) {
      assertPathNotHardBlocked(topClaudeMd);
      const parsed = splitFrontmatter(readTextUtf8(topClaudeMd));
      trackAndBuildRule({
        scope: "project",
        sourcePath: topClaudeMd,
        targetRelPath: "AGENTS.md",
        isPlainAgentsMd: true,
        frontmatter: null,
        rawBody: parsed.body,
        baseDir: discovery.projectDir,
      });
    }

    if (hasDot) {
      assertPathNotHardBlocked(dotClaudeMd);
      const parsed = splitFrontmatter(readTextUtf8(dotClaudeMd));
      if (!hasTop) {
        trackAndBuildRule({
          scope: "project",
          sourcePath: dotClaudeMd,
          targetRelPath: "AGENTS.md",
          isPlainAgentsMd: true,
          frontmatter: null,
          rawBody: parsed.body,
          baseDir: path.dirname(dotClaudeMd),
        });
      } else {
        const targetRelPath = allocateUniqueRulePath(
          ".agents/rules",
          "claude-dot-claude",
          usedProjectRelPaths,
        );
        trackAndBuildRule({
          scope: "project",
          sourcePath: dotClaudeMd,
          targetRelPath,
          isPlainAgentsMd: false,
          frontmatter: { trigger: "always_on" },
          rawBody: parsed.body,
          baseDir: path.dirname(dotClaudeMd),
        });
      }
    }

    const localClaudeMd = path.join(discovery.projectDir, "CLAUDE.local.md");
    if (fs.existsSync(localClaudeMd)) {
      assertPathNotHardBlocked(localClaudeMd);
      const parsed = splitFrontmatter(readTextUtf8(localClaudeMd));
      const targetRelPath = allocateUniqueRulePath(".agents/rules", "local", usedProjectRelPaths);
      trackAndBuildRule({
        scope: "project",
        sourcePath: localClaudeMd,
        targetRelPath,
        isPlainAgentsMd: false,
        frontmatter: { trigger: "always_on" },
        rawBody: parsed.body,
        baseDir: discovery.projectDir,
        gitExclude: true,
      });
    }

    for (const sub of findSubdirClaudeMds(discovery.projectDir)) {
      assertPathNotHardBlocked(sub.full);
      const parsed = splitFrontmatter(readTextUtf8(sub.full));
      const targetRelPath = allocateUniqueRulePath(
        ".agents/rules",
        `subdir-${sub.subdirRel.replace(/\//g, "-")}`,
        usedProjectRelPaths,
      );
      trackAndBuildRule({
        scope: "project",
        sourcePath: sub.full,
        targetRelPath,
        isPlainAgentsMd: false,
        frontmatter: { trigger: "glob", globs: `${sub.subdirRel}/**` },
        rawBody: parsed.body,
        baseDir: path.dirname(sub.full),
      });
    }

    const projRulesDir = path.join(discovery.projectDir, ".claude/rules");
    for (const file of walkMarkdownFiles(projRulesDir)) {
      assertPathNotHardBlocked(file.full);
      const parsed = splitFrontmatter(readTextUtf8(file.full));
      const targetRelPath = allocateUniqueRulePath(
        ".agents/rules",
        file.rel.replace(/\.md$/i, "").replace(/\//g, "-"),
        usedProjectRelPaths,
      );
      trackAndBuildRule({
        scope: "project",
        sourcePath: file.full,
        targetRelPath,
        isPlainAgentsMd: false,
        frontmatter: buildRuleFrontmatter(parsed.data, file.full),
        rawBody: parsed.body,
        baseDir: path.dirname(file.full),
      });
    }
  }

  return {
    globalRules,
    projectRules,
    alwaysOnTokens: globalAlwaysOnTokens,
    projectAlwaysOnTokens,
    withinSafeBudget:
      globalAlwaysOnTokens <= LIMITS.SAFE_ALWAYS_ON_TOKENS &&
      projectAlwaysOnTokens <= LIMITS.SAFE_ALWAYS_ON_TOKENS,
    warnings,
  };
}
