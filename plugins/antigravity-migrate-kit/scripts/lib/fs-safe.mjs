// Safe filesystem utilities: atomic UTF-8 no-BOM writes, real-home write-blocker,
// cycle-safe & hard-block-aware symlink materialization, and SHA-256 hashing.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isHardBlockedPath } from "./security/allowlist.mjs";

const DEFAULT_EXCLUDE_NAMES = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  ".virtualenv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".cache",
  ".DS_Store",
  ".trash",
  "installed_version.json",
  ".in_use",
  "ms-playwright",
  "playwright-browsers",
  ".gitignore",
  ".links",
]);

const EXCLUDED_BUNDLE_SUFFIX_RE = /\.(?:app|framework|xcframework|dsym)$/i;
const ALLOWED_PLUGIN_DOT_NAMES = new Set([".antigravity-plugin", ".gemini-plugin"]);

export function isExcludedArtifactName(name) {
  const base = String(name || "");
  if (DEFAULT_EXCLUDE_NAMES.has(base)) return true;
  if (EXCLUDED_BUNDLE_SUFFIX_RE.test(base)) return true;
  if (/^\.env(?:\.(?!example$|sample$|template$).+)?$/i.test(base)) return true;
  return false;
}

export function statFollowingSymlink(targetPath) {
  try {
    const lst = fs.lstatSync(targetPath);
    const isSymlink = lst.isSymbolicLink();
    const stat = isSymlink ? fs.statSync(targetPath) : lst;
    const realPath = isSymlink ? fs.realpathSync(targetPath) : targetPath;
    return { stat, isSymlink, realPath };
  } catch {
    return null;
  }
}

const TEXT_BOM_STRIP_EXTS = new Set([
  ".md",
  ".json",
  ".mjs",
  ".js",
  ".cjs",
  ".sh",
  ".py",
  ".txt",
  ".yaml",
  ".yml",
  ".ts",
  ".tsx",
  ".jsx",
  ".css",
  ".html",
  ".xml",
  ".csv",
  ".svg",
]);

export function getRealUserHome() {
  if (process.env.MIGRATE_KIT_REAL_HOME) {
    return path.resolve(process.env.MIGRATE_KIT_REAL_HOME);
  }
  try {
    const info = os.userInfo();
    if (info && info.homedir) return path.resolve(info.homedir);
  } catch {
    // Fallback when uid is unmapped in minimal containers.
  }
  return path.resolve(os.homedir());
}

function resolveWithExistingAncestor(targetPath) {
  const abs = path.resolve(targetPath);
  const parts = [];
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      let realBase = cur;
      try {
        realBase = fs.realpathSync(cur);
      } catch {
        realBase = cur;
      }
      return parts.length ? path.join(realBase, ...parts.reverse()) : realBase;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

function isResolvedPathInside(resolvedPath, root) {
  const r = resolveWithExistingAncestor(root);
  return resolvedPath === r || resolvedPath.startsWith(r + path.sep);
}

export function isPathInside(candidate, root) {
  const c = resolveWithExistingAncestor(candidate);
  return isResolvedPathInside(c, root);
}

/**
 * Hard write-guard: makes accidental writes to real ~/.gemini or ~/.claude
 * impossible during tests or sandbox runs.
 * Note: `allowedWriteRoots: []` explicitly means DENY ALL writes; `null`/`undefined` means unrestricted.
 */
export function assertSafeWritePath(targetPath, writePolicy = {}, { noFollowLeaf = false } = {}) {
  const realHome = getRealUserHome();
  const realClaude = path.join(realHome, ".claude");
  const realClaudeJson = path.join(realHome, ".claude.json");
  const realGemini = path.join(realHome, ".gemini");
  const abs = path.resolve(targetPath);
  const resolved = noFollowLeaf
    ? path.join(resolveWithExistingAncestor(path.dirname(abs)), path.basename(abs))
    : resolveWithExistingAncestor(abs);

  if (
    isResolvedPathInside(resolved, realClaude) ||
    resolved === resolveWithExistingAncestor(realClaudeJson)
  ) {
    throw new Error(
      `SAFETY BLOCK: Refusing write to protected Claude source path: ${targetPath}`,
    );
  }

  const testMode = process.env.MIGRATE_KIT_TEST_MODE === "1";
  const allowRealGemini = Boolean(writePolicy.allowRealHomeWrites) && !testMode;

  if (!allowRealGemini && isResolvedPathInside(resolved, realGemini)) {
    throw new Error(
      `SAFETY BLOCK: Refusing write inside real ~/.gemini (${targetPath}). Use --sandbox <dir> for isolated testing or explicit --live outside test mode.`,
    );
  }

  if (Array.isArray(writePolicy.allowedWriteRoots)) {
    const insideAllowed = writePolicy.allowedWriteRoots.some((root) =>
      isResolvedPathInside(resolved, root),
    );
    if (!insideAllowed) {
      throw new Error(
        `SAFETY BLOCK: Write target ${targetPath} is outside allowed write roots: [${writePolicy.allowedWriteRoots.join(", ")}]`,
      );
    }
  }
}

export function stripBom(text) {
  if (typeof text !== "string") return "";
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

export function readTextUtf8(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return stripBom(raw);
}

export function ensureDirSafe(dirPath, writePolicy = {}) {
  assertSafeWritePath(dirPath, writePolicy);
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeTextAtomic(filePath, content, { mode, writePolicy = {} } = {}) {
  assertSafeWritePath(filePath, writePolicy);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const clean = stripBom(String(content));
  const tmpName = `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, clean, { encoding: "utf8", mode });
    fs.renameSync(tmpPath, filePath);
    if (mode !== undefined) {
      fs.chmodSync(filePath, mode);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath, data, opts = {}) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  writeTextAtomic(filePath, text, opts);
}

export function writeBufferAtomic(filePath, buf, { mode, writePolicy = {} } = {}) {
  assertSafeWritePath(filePath, writePolicy);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, buf, { mode });
    fs.renameSync(tmpPath, filePath);
    if (mode !== undefined) fs.chmodSync(filePath, mode);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore.
    }
    throw err;
  }
}

export function removePathSafe(targetPath, writePolicy = {}) {
  let isSym = false;
  try {
    isSym = fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    isSym = false;
  }
  assertSafeWritePath(targetPath, writePolicy, { noFollowLeaf: isSym });
  if (isSym) {
    fs.unlinkSync(targetPath);
    return;
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

export function sha256Tree(rootDir) {
  const result = {};
  if (!fs.existsSync(rootDir)) return result;
  const walk = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        result[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        result[rel] = sha256File(full);
      }
    }
  };
  walk(rootDir, "");
  return result;
}

/**
 * Materializes a directory tree into dstDir as real files (ZERO symlinks in output),
 * guarding against symlink cycles, broken symlinks, excluded artifacts, UTF-8 BOMs,
 * and hard-blocked credential/key files (both lexical and realpath targets!).
 */
export function safeCopyDirectoryMaterialized(
  srcDir,
  dstDir,
  {
    excludeNames = DEFAULT_EXCLUDE_NAMES,
    writePolicy = {},
    skipRelativePaths = new Set(),
    skipDotEntries = false,
    allowedDotNames = ALLOWED_PLUGIN_DOT_NAMES,
  } = {},
) {
  const stats = {
    copiedFiles: 0,
    skippedBrokenSymlinks: [],
    skippedCycles: [],
    skippedExcluded: [],
    skippedHardBlocked: [],
  };
  const visitedDirs = new Set();
  const materializedInternalDirInodes = new Set();

  let realRoot;
  try {
    realRoot = fs.realpathSync(srcDir);
  } catch {
    stats.skippedBrokenSymlinks.push(srcDir);
    return stats;
  }

  if (isHardBlockedPath(srcDir) || isHardBlockedPath(realRoot)) {
    stats.skippedHardBlocked.push(srcDir);
    return stats;
  }

  ensureDirSafe(dstDir, writePolicy);

  const walk = (curSrc, curDst, relPrefix) => {
    let realCur;
    let st;
    try {
      realCur = fs.realpathSync(curSrc);
      st = fs.statSync(realCur);
    } catch {
      stats.skippedBrokenSymlinks.push(relPrefix || curSrc);
      return;
    }

    if (isHardBlockedPath(curSrc) || isHardBlockedPath(realCur)) {
      stats.skippedHardBlocked.push(relPrefix || curSrc);
      return;
    }

    const inodeKey = `${st.dev}:${st.ino}`;
    if (visitedDirs.has(inodeKey)) {
      stats.skippedCycles.push(relPrefix || curSrc);
      return;
    }
    visitedDirs.add(inodeKey);
    if (isPathInside(realCur, realRoot)) {
      materializedInternalDirInodes.add(inodeKey);
    }

    try {
      const entries = fs.readdirSync(realCur, { withFileTypes: true });
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (
          excludeNames.has(entry.name) ||
          isExcludedArtifactName(entry.name) ||
          (skipDotEntries && entry.name.startsWith(".") && !allowedDotNames.has(entry.name))
        ) {
          stats.skippedExcluded.push(rel);
          continue;
        }
        if (skipRelativePaths.has(rel)) continue;

        const childSrc = path.join(realCur, entry.name);
        const childDst = path.join(curDst, entry.name);

        if (isHardBlockedPath(childSrc)) {
          stats.skippedHardBlocked.push(rel);
          continue;
        }

        let realChild;
        let childStat;
        try {
          realChild = fs.realpathSync(childSrc);
          childStat = fs.statSync(realChild);
        } catch {
          stats.skippedBrokenSymlinks.push(rel);
          continue;
        }

        if (isHardBlockedPath(realChild)) {
          stats.skippedHardBlocked.push(rel);
          continue;
        }

        if (childStat.isDirectory()) {
          const childInodeKey = `${childStat.dev}:${childStat.ino}`;
          if (
            entry.isSymbolicLink() &&
            isPathInside(realChild, realRoot) &&
            materializedInternalDirInodes.has(childInodeKey)
          ) {
            stats.skippedCycles.push(rel);
            continue;
          }
          ensureDirSafe(childDst, writePolicy);
          walk(realChild, childDst, rel);
        } else if (childStat.isFile()) {
          let buf = fs.readFileSync(realChild);
          const ext = path.extname(entry.name).toLowerCase();
          if (TEXT_BOM_STRIP_EXTS.has(ext) && hasUtf8Bom(buf)) {
            buf = buf.subarray(3);
          }
          const srcMode = childStat.mode & 0o777;
          const isOwnerOnly = (srcMode & 0o077) === 0 && srcMode > 0;
          const isExec = (srcMode & 0o111) !== 0;
          const mode = isOwnerOnly ? srcMode : isExec ? 0o755 : 0o644;
          writeBufferAtomic(childDst, buf, {
            mode,
            writePolicy,
          });
          stats.copiedFiles += 1;
        }
      }
    } finally {
      visitedDirs.delete(inodeKey);
    }
  };

  walk(realRoot, dstDir, "");
  return stats;
}

export function copyRawDirectorySnapshot(srcDir, dstDir, { writePolicy = {} } = {}) {
  ensureDirSafe(dstDir, writePolicy);
  const walk = (curSrc, curDst) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const childSrc = path.join(curSrc, entry.name);
      const childDst = path.join(curDst, entry.name);
      const lst = fs.lstatSync(childSrc);
      if (lst.isSymbolicLink()) {
        assertSafeWritePath(childDst, writePolicy, { noFollowLeaf: true });
        fs.symlinkSync(fs.readlinkSync(childSrc), childDst);
      } else if (lst.isDirectory()) {
        ensureDirSafe(childDst, writePolicy);
        walk(childSrc, childDst);
      } else if (lst.isFile()) {
        const mode = lst.mode & 0o777;
        writeBufferAtomic(childDst, fs.readFileSync(childSrc), {
          mode: mode || 0o644,
          writePolicy,
        });
      }
    }
  };
  walk(srcDir, dstDir);
}

export function slugifyKebab(input, fallback = "item") {
  const cleaned = String(input || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return cleaned || fallback;
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(String(text), "utf8") / 3.5);
}

export function measureSkillCatalogEntryBytes(name, skillPath, description) {
  const oneLineDesc = String(description || "").replace(/\s+/g, " ").trim();
  return Buffer.byteLength(`- ${name} (${skillPath}): ${oneLineDesc}\n`, "utf8");
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
