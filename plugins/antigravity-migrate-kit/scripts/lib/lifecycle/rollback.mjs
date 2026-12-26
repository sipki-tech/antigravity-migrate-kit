import fs from "node:fs";
import path from "node:path";
import {
  assertSafeWritePath,
  copyRawDirectorySnapshot,
  ensureDirSafe,
  isPathInside,
  readTextUtf8,
  removePathSafe,
  sha256File,
  sha256Tree,
  writeBufferAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from "../fs-safe.mjs";
import { runAgy } from "../sandbox.mjs";
import { EXCLUDE_MARKER_END, EXCLUDE_MARKER_START } from "./apply.mjs";

function resolveReceiptPath(backupDir, targetId) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw new Error(`Backup directory not found: ${backupDir}`);
  }
  if (!targetId || targetId === "latest") {
    const latestPath = path.join(backupDir, "latest.json");
    if (fs.existsSync(latestPath)) {
      const latest = JSON.parse(readTextUtf8(latestPath));
      if (
        latest.receiptPath &&
        isPathInside(latest.receiptPath, backupDir) &&
        fs.existsSync(latest.receiptPath)
      ) {
        return latest.receiptPath;
      }
    }
    const dirs = fs
      .readdirSync(backupDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const d of dirs) {
      const cand = path.join(backupDir, d, "migration-manifest.json");
      if (fs.existsSync(cand)) return cand;
    }
    throw new Error(`No migration-manifest.json snapshots found in ${backupDir}`);
  }

  const direct = path.resolve(backupDir, targetId, "migration-manifest.json");
  if (!isPathInside(direct, backupDir)) {
    throw new Error(`Invalid rollback snapshot id "${targetId}" (path traversal rejected).`);
  }
  if (fs.existsSync(direct)) return direct;
  throw new Error(`Migration snapshot "${targetId}" not found in ${backupDir}`);
}

function diffTrees(expectedHashes, currentHashes) {
  const drifted = [];
  const allKeys = new Set([
    ...Object.keys(expectedHashes || {}),
    ...Object.keys(currentHashes || {}),
  ]);
  for (const k of allKeys) {
    if (expectedHashes?.[k] !== currentHashes?.[k]) {
      drifted.push(k);
    }
  }
  return drifted;
}

function snapshotCurrentTargetTree(targetPath) {
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      return { ".": `symlink:${fs.readlinkSync(targetPath)}` };
    }
    if (lst.isDirectory()) {
      return sha256Tree(targetPath);
    }
    if (lst.isFile()) {
      return { ".": sha256File(targetPath) };
    }
  } catch {
    return {};
  }
  return {};
}

function removeGitExcludeBlock(excludePath, writePolicy) {
  if (!fs.existsSync(excludePath)) return;
  const current = readTextUtf8(excludePath);
  if (!current.includes(EXCLUDE_MARKER_START)) return;
  const stripped = current
    .replace(new RegExp(`\\n*${EXCLUDE_MARKER_START}[\\s\\S]*?${EXCLUDE_MARKER_END}\\n*`, "g"), "\n")
    .replace(/^\n+/, "")
    .trimEnd();
  writeTextAtomic(excludePath, stripped ? `${stripped}\n` : "", { writePolicy });
}

export function rollbackMigration(
  targetId,
  ctx,
  { dryRun = false, force = false } = {},
) {
  if (ctx.mode === "unspecified" && !ctx.backupDir) {
    throw new Error(
      "Specify `--sandbox <dir>` (or `--target-home <dir>`) for sandbox rollback, or explicit `--live` for global rollback.",
    );
  }

  const receiptPath = resolveReceiptPath(ctx.backupDir, targetId);
  const receipt = JSON.parse(readTextUtf8(receiptPath));

  if (ctx.mode !== "unspecified" && receipt.mode && receipt.mode !== ctx.mode) {
    throw new Error(
      `Rollback mode mismatch: snapshot was applied in "${receipt.mode}" mode, but rollback requested "${ctx.mode}".`,
    );
  }
  if (ctx.targetHome && receipt.targetHome && path.resolve(ctx.targetHome) !== path.resolve(receipt.targetHome)) {
    throw new Error(
      `Rollback targetHome mismatch: snapshot targets "${receipt.targetHome}", current context targets "${ctx.targetHome}".`,
    );
  }

  const writePolicy = ctx.writePolicy;

  if (receipt.rolledBackAt) {
    return {
      ok: true,
      alreadyRolledBack: true,
      timestamp: receipt.timestamp,
      rolledBackAt: receipt.rolledBackAt,
      driftedItems: [],
    };
  }

  const driftedItems = [];
  for (const p of receipt.plugins || []) {
    const curTree = snapshotCurrentTargetTree(p.dstPluginDir);
    const diff = diffTrees(p.postTreeHashes, curTree);
    if (diff.length > 0) {
      driftedItems.push({ kind: "plugin", name: p.name, driftedFiles: diff });
    }
  }
  for (const sk of receipt.skills || []) {
    const curTree = snapshotCurrentTargetTree(sk.dstSkillDir);
    const diff = diffTrees(sk.postTreeHashes, curTree);
    if (diff.length > 0) {
      driftedItems.push({
        kind: "skill",
        name: sk.name,
        path: sk.dstSkillDir,
        driftedFiles: diff,
      });
    }
  }
  for (const f of receipt.files || []) {
    if (f.snapKey === "config.json" || f.snapKey === "import_manifest.json") continue;
    const existsNow = fs.existsSync(f.absFile);
    const curSha = existsNow ? sha256File(f.absFile) : null;
    if (curSha !== f.postSha) {
      driftedItems.push({ kind: "file", path: f.absFile });
    }
  }

  if (driftedItems.length > 0 && !force && !dryRun) {
    return {
      ok: false,
      blockedByDrift: true,
      timestamp: receipt.timestamp,
      driftedItems,
      message: "Migrated files were modified after apply. Review drift or pass --force to override.",
    };
  }

  const plannedActions = [];
  for (const p of receipt.plugins || []) {
    plannedActions.push(
      p.existedBefore
        ? `restore plugin ${p.name} from snapshot`
        : `uninstall newly installed plugin ${p.name}`,
    );
  }
  for (const sk of receipt.skills || []) {
    if (!sk.existedBefore) {
      plannedActions.push(`remove newly installed skill ${sk.name}`);
    } else if (sk.priorKind === "symlink") {
      plannedActions.push(`restore skill symlink ${sk.name} -> ${sk.priorSymlinkTarget}`);
    } else {
      plannedActions.push(`restore skill ${sk.name} from snapshot`);
    }
  }
  for (const f of receipt.files || []) {
    if (f.snapKey === "config.json" || f.snapKey === "import_manifest.json") continue;
    plannedActions.push(f.existed ? `restore ${f.absFile}` : `remove ${f.absFile}`);
  }
  for (const g of receipt.gitExcludes || []) {
    plannedActions.push(`remove antigravity-migrate-kit block from ${g.excludePath}`);
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      timestamp: receipt.timestamp,
      driftedItems,
      plannedActions,
    };
  }

  for (const p of receipt.plugins || []) {
    assertSafeWritePath(p.dstPluginDir, writePolicy);
    if (p.existedBefore && p.priorSnapshotDir && fs.existsSync(p.priorSnapshotDir)) {
      removePathSafe(p.dstPluginDir, writePolicy);
      copyRawDirectorySnapshot(p.priorSnapshotDir, p.dstPluginDir, { writePolicy });
    } else {
      if (p.installMethod === "agy-plugin-install") {
        runAgy(["plugin", "uninstall", p.name], {
          targetHome: receipt.targetHome,
          timeoutMs: 20_000,
        });
      }
      if (fs.existsSync(p.dstPluginDir)) {
        removePathSafe(p.dstPluginDir, writePolicy);
      }
    }
  }

  for (const sk of receipt.skills || []) {
    assertSafeWritePath(sk.dstSkillDir, writePolicy, { noFollowLeaf: true });
    let targetPresent = false;
    try {
      fs.lstatSync(sk.dstSkillDir);
      targetPresent = true;
    } catch {
      targetPresent = false;
    }
    if (targetPresent) {
      removePathSafe(sk.dstSkillDir, writePolicy);
    }
    if (sk.existedBefore) {
      if (sk.priorKind === "symlink" && sk.priorSymlinkTarget) {
        ensureDirSafe(path.dirname(sk.dstSkillDir), writePolicy);
        fs.symlinkSync(sk.priorSymlinkTarget, sk.dstSkillDir);
      } else if (sk.priorKind === "dir" && sk.priorSnapshotDir && fs.existsSync(sk.priorSnapshotDir)) {
        copyRawDirectorySnapshot(sk.priorSnapshotDir, sk.dstSkillDir, { writePolicy });
      }
    }
  }

  for (const f of receipt.files || []) {
    if (f.snapKey === "config.json" || f.snapKey === "import_manifest.json") continue;
    assertSafeWritePath(f.absFile, writePolicy);
    if (f.existed && f.snapPath && fs.existsSync(f.snapPath)) {
      const restoreMode =
        typeof f.preMode === "number"
          ? f.preMode
          : f.snapKey === "cli-settings.json"
            ? 0o600
            : 0o644;
      writeBufferAtomic(f.absFile, fs.readFileSync(f.snapPath), {
        mode: restoreMode,
        writePolicy,
      });
    } else if (!f.existed && fs.existsSync(f.absFile)) {
      removePathSafe(f.absFile, writePolicy);
    }
  }

  for (const g of receipt.gitExcludes || []) {
    assertSafeWritePath(g.excludePath, writePolicy);
    removeGitExcludeBlock(g.excludePath, writePolicy);
  }

  receipt.rolledBackAt = new Date().toISOString();
  writeJsonAtomic(receiptPath, receipt, { mode: 0o600, writePolicy });

  return {
    ok: true,
    dryRun: false,
    alreadyRolledBack: false,
    timestamp: receipt.timestamp,
    rolledBackAt: receipt.rolledBackAt,
    driftedItems,
    executedActions: plannedActions,
  };
}
