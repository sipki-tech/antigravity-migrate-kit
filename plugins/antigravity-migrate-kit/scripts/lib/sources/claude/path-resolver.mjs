// 3-pass <encoded-cwd> resolver for ~/.claude/projects/<encoded-cwd>/ directories.
// Pass 1: exact encoding match against known paths (~/.claude.json projects, trustedWorkspaces, scan roots).
// Pass 2: bounded filesystem prefix backtracking from "/" (resolves "-", "_", and ".hidden" "--" accurately).
// Pass 3: unresolved / deleted directory fallback.

import fs from "node:fs";
import path from "node:path";

export function encodeClaudeCwd(absPath) {
  return String(absPath || "").replace(/[^a-zA-Z0-9-]/g, "-");
}

function encodeSegment(segment) {
  return String(segment || "").replace(/[^a-zA-Z0-9-]/g, "-");
}

function collectGitRoots(scanRoots = [], maxDepth = 3) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git")) {
      found.push(dir);
    }
    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const root of scanRoots) {
    if (root && fs.existsSync(root)) {
      found.push(path.resolve(root));
      walk(path.resolve(root), 0);
    }
  }
  return found;
}

/**
 * Pass 2: bounded filesystem backtracking from startRoot (default "/") for POSIX paths.
 */
function backtrackPosixPath(encoded, { startRoot = "/", maxVisited = 4000, maxDepth = 12 } = {}) {
  if (!encoded || !encoded.startsWith("-")) return null;
  const remainder = encoded.slice(1); // strip leading "/" -> "-"
  if (remainder === "") return startRoot;

  let visited = 0;

  const dfs = (curDir, rest, depth) => {
    if (visited >= maxVisited || depth > maxDepth) return null;
    if (rest === "") return curDir;
    visited += 1;

    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return null;
    }

    // Prefer longer segment matches first so "my-repo" beats "my" + "repo".
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const enc = encodeSegment(entry.name);
      if (!enc) continue;
      if (rest === enc) {
        candidates.push({ name: entry.name, encLen: enc.length, nextRest: "" });
      } else if (rest.startsWith(`${enc}-`)) {
        candidates.push({
          name: entry.name,
          encLen: enc.length,
          nextRest: rest.slice(enc.length + 1),
        });
      }
    }

    candidates.sort((a, b) => b.encLen - a.encLen);

    for (const cand of candidates) {
      const nextDir = path.join(curDir, cand.name);
      if (cand.nextRest === "") {
        try {
          if (fs.statSync(nextDir).isDirectory()) return nextDir;
        } catch {
          // Broken symlink; continue searching.
        }
      } else {
        const hit = dfs(nextDir, cand.nextRest, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };

  return dfs(startRoot, remainder, 0);
}

export function createPathResolver({
  knownPaths = [],
  scanRoots = [],
  fsRoot = "/",
  enableBacktracking = true,
} = {}) {
  const exactIndex = new Map();

  const registerPath = (p, source) => {
    if (!p || typeof p !== "string") return;
    const norm = path.resolve(p);
    const key = encodeClaudeCwd(norm);
    if (!exactIndex.has(key)) {
      exactIndex.set(key, { path: norm, source });
    }
  };

  for (const p of knownPaths) registerPath(p, "registry");
  for (const p of collectGitRoots(scanRoots, 3)) registerPath(p, "git-scan");

  const cache = new Map();

  return {
    encode: encodeClaudeCwd,
    resolve(encodedName) {
      if (cache.has(encodedName)) return cache.get(encodedName);

      // Pass 1: exact registry / git-scan match.
      const hit = exactIndex.get(encodedName);
      if (hit) {
        const exists = fs.existsSync(hit.path);
        const res = {
          encoded: encodedName,
          resolvedPath: hit.path,
          method: `pass1-${hit.source}`,
          exists,
        };
        cache.set(encodedName, res);
        return res;
      }

      // Pass 2: bounded filesystem backtracking (resolves real dirs with -, _, .hidden).
      if (enableBacktracking) {
        const backtracked = backtrackPosixPath(encodedName, { startRoot: fsRoot });
        if (backtracked) {
          const res = {
            encoded: encodedName,
            resolvedPath: backtracked,
            method: "pass2-backtrack",
            exists: true,
          };
          cache.set(encodedName, res);
          return res;
        }
      }

      // Pass 3: unresolved / deleted directory.
      const res = {
        encoded: encodedName,
        resolvedPath: null,
        method: "pass3-unresolved",
        exists: false,
      };
      cache.set(encodedName, res);
      return res;
    },
  };
}
