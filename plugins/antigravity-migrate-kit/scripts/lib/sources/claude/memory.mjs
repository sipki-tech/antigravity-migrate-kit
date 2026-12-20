// Auto-memory converter: ~/.claude/projects/<encoded-cwd>/memory/*.md
// Supports BOTH metadata.type (262/262 empirical files) and top-level type,
// 3-pass <encoded-cwd> resolution, staleness filtering, user-pref dedupe, and MEMORY.md audit.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../../constants.mjs";
import { readTextUtf8, slugifyKebab, statFollowingSymlink } from "../../fs-safe.mjs";
import { splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";
import { createPathResolver } from "./path-resolver.mjs";

function parseTimestampMs(raw) {
  if (!raw) return null;
  if (typeof raw === "number") return raw > 1e12 ? raw : raw * 1000;
  const ms = Date.parse(String(raw));
  return Number.isNaN(ms) ? null : ms;
}

function normalizeForDedupe(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function convertClaudeAutoMemory(
  discovery,
  {
    memoryMaxAgeDays = LIMITS.DEFAULT_MEMORY_MAX_AGE_DAYS,
    includeStale = false,
    scanRoots = [],
    fsRoot = "/",
    nowMs = Date.now(),
  } = {},
) {
  const projectsDir = path.join(discovery.claudeDir, "projects");
  const stats = {
    projectDirsScanned: 0,
    memoryDirsFound: 0,
    memoryIndexFilesSkipped: 0,
    topicFilesTotal: 0,
    byType: { user: 0, feedback: 0, project: 0, reference: 0, unknown: 0 },
    nestedMetadataCount: 0,
    topLevelTypeCount: 0,
    resolvedPass1: 0,
    resolvedPass2: 0,
    unresolvedDirs: 0,
    staleSkipped: 0,
  };

  const userEntries = [];
  const routedEntries = [];
  const staleEntries = [];
  const orphanIndexRefs = [];
  const warnings = [];
  const aiQueue = [];

  if (!discovery.claudeDirExists || !fs.existsSync(projectsDir)) {
    return {
      stats,
      userPreferencesRule: null,
      routedEntries,
      staleEntries,
      orphanIndexRefs,
      warnings,
      aiQueue,
    };
  }

  const knownPaths = [
    ...Object.keys(discovery.claudeJsonSafe?.projects || {}),
    ...(discovery.antigravityTarget?.trustedWorkspaces || []),
    discovery.sourceHome,
  ];
  const resolver = createPathResolver({
    knownPaths,
    scanRoots,
    fsRoot,
    enableBacktracking: true,
  });

  const maxAgeMs = memoryMaxAgeDays * 24 * 60 * 60 * 1000;
  const projDirs = fs
    .readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => Boolean(statFollowingSymlink(path.join(projectsDir, d.name))?.stat.isDirectory()))
    .sort((a, b) => a.name.localeCompare(b.name));

  stats.projectDirsScanned = projDirs.length;
  const allocatedSlugs = new Map();

  const allocateProjectSlug = (resolution, encodedName) => {
    const base = resolution.resolvedPath
      ? slugifyKebab(path.basename(resolution.resolvedPath), slugifyKebab(encodedName))
      : slugifyKebab(encodedName.slice(-48), "unresolved");
    const identity = resolution.resolvedPath || encodedName;
    if (!allocatedSlugs.has(base) || allocatedSlugs.get(base) === identity) {
      allocatedSlugs.set(base, identity);
      return base;
    }
    const parentSlug = resolution.resolvedPath
      ? slugifyKebab(path.basename(path.dirname(resolution.resolvedPath)), "")
      : "";
    const suffix = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 6);
    const disambiguated = parentSlug ? `${parentSlug}-${base}-${suffix}` : `${base}-${suffix}`;
    allocatedSlugs.set(disambiguated, identity);
    return disambiguated;
  };

  for (const dirEntry of projDirs) {
    const memDir = path.join(projectsDir, dirEntry.name, "memory");
    if (!fs.existsSync(memDir) || !fs.statSync(memDir).isDirectory()) continue;
    stats.memoryDirsFound += 1;

    const resolution = resolver.resolve(dirEntry.name);
    if (resolution.method.startsWith("pass1")) stats.resolvedPass1 += 1;
    else if (resolution.method.startsWith("pass2")) stats.resolvedPass2 += 1;
    else stats.unresolvedDirs += 1;

    const projectSlug = allocateProjectSlug(resolution, dirEntry.name);

    const mdFiles = fs
      .readdirSync(memDir, { withFileTypes: true })
      .filter((f) => {
        if (!f.name.toLowerCase().endsWith(".md")) return false;
        return Boolean(statFollowingSymlink(path.join(memDir, f.name))?.stat.isFile());
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const existingNames = new Set(mdFiles.map((f) => f.name));

    for (const f of mdFiles) {
      const fullPath = path.join(memDir, f.name);
      assertPathNotHardBlocked(fullPath);
      const raw = readTextUtf8(fullPath);

      // Audit MEMORY.md index without copying verbatim.
      if (f.name === "MEMORY.md") {
        stats.memoryIndexFilesSkipped += 1;
        const linkRe = /\]\(([^)]+\.md)\)/g;
        let m;
        while ((m = linkRe.exec(raw)) !== null) {
          const target = path.basename(m[1]);
          if (!existingNames.has(target)) {
            orphanIndexRefs.push({ projectSlug, indexFile: fullPath, missingTarget: m[1] });
          }
        }
        continue;
      }

      stats.topicFilesTotal += 1;
      const parsed = splitFrontmatter(raw);
      const fm = parsed.data || {};
      const meta = fm.metadata && typeof fm.metadata === "object" ? fm.metadata : {};

      let memType = null;
      if (meta.type) {
        memType = String(meta.type).trim().toLowerCase();
        stats.nestedMetadataCount += 1;
      } else if (fm.type) {
        memType = String(fm.type).trim().toLowerCase();
        stats.topLevelTypeCount += 1;
      } else {
        memType = "unknown";
      }

      if (memType in stats.byType) stats.byType[memType] += 1;
      else stats.byType.unknown += 1;

      const fileStat = fs.statSync(fullPath);
      const modifiedMs =
        parseTimestampMs(meta.modified ?? fm.modified) ?? fileStat.mtimeMs;
      const ageDays = Math.max(0, Math.floor((nowMs - modifiedMs) / (24 * 60 * 60 * 1000)));

      const name = String(fm.name || path.basename(f.name, ".md")).trim();
      const description = String(
        fm.description || `Migrated ${memType} memory from ${projectSlug}: ${name}`,
      ).trim();
      const body = parsed.body.trim();

      const item = {
        sourcePath: fullPath,
        encodedProject: dirEntry.name,
        resolvedProjectPath: resolution.resolvedPath,
        projectExists: resolution.exists,
        resolutionMethod: resolution.method,
        projectSlug,
        fileName: f.name,
        type: memType,
        name,
        description,
        modifiedIso: new Date(modifiedMs).toISOString(),
        ageDays,
        body,
      };

      if (memType === "user") {
        userEntries.push(item);
        continue;
      }

      // Apply staleness filter strictly to rapidly decaying `project` memories.
      const isStale = memType === "project" && nowMs - modifiedMs > maxAgeMs;
      if (isStale && !includeStale) {
        stats.staleSkipped += 1;
        staleEntries.push(item);
        continue;
      }

      routedEntries.push(item);
    }
  }

  // Deduplicate user preferences across projects into compact rules/user-preferences.md (<= 4 KB).
  let userPreferencesRule = null;
  if (userEntries.length > 0) {
    const deduped = [];
    const seenNorm = new Set();
    for (const u of userEntries) {
      const key = normalizeForDedupe(u.body || u.description);
      if (!key || seenNorm.has(key)) continue;
      seenNorm.add(key);
      deduped.push(u);
    }

    const sections = [
      "# User Preferences (Migrated from Claude Code Auto-Memory)",
      "",
    ];
    for (const u of deduped) {
      const block = `## ${u.name}\n\n${u.body || u.description}\n`;
      if (
        Buffer.byteLength(sections.join("\n") + "\n" + block, "utf8") >
        LIMITS.MAX_USER_PREFS_BYTES
      ) {
        warnings.push({
          code: "USER_PREFS_CAPPED_4KB",
          message: `Capped rules/user-preferences.md at ${LIMITS.MAX_USER_PREFS_BYTES} B; remaining user notes archived in skills/migrated-memory/.`,
        });
        routedEntries.push(u);
        continue;
      }
      sections.push(block);
    }

    const content = `---\ntrigger: always_on\n---\n\n${sections.join("\n").trim()}\n`;
    userPreferencesRule = {
      targetRelPath: "rules/user-preferences.md",
      dedupedCount: deduped.length,
      rawCount: userEntries.length,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };

    if (userEntries.length > 1) {
      aiQueue.push({
        kind: "memory-curation",
        scope: "global",
        targetRelPath: "rules/user-preferences.md",
        signals: ["dedupe-user-preferences"],
        itemCount: userEntries.length,
      });
    }
  }

  return {
    stats,
    userPreferencesRule,
    routedEntries,
    staleEntries,
    orphanIndexRefs,
    warnings,
    aiQueue,
  };
}
