import fs from "node:fs";
import path from "node:path";
import { KEBAB_RE } from "../constants.mjs";
import { mergeCliSettingsPermissions } from "../emitters/cli-settings.mjs";
import {
  assertSafeWritePath,
  copyRawDirectorySnapshot,
  ensureDirSafe,
  isPathInside,
  readTextUtf8,
  removePathSafe,
  safeCopyDirectoryMaterialized,
  sha256File,
  sha256Tree,
  writeBufferAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from "../fs-safe.mjs";
import { runAgy } from "../sandbox.mjs";
import { runThreeGateVerification } from "../verify/validate-gate.mjs";

export const EXCLUDE_MARKER_START = "# >>> antigravity-migrate-kit";
export const EXCLUDE_MARKER_END = "# <<< antigravity-migrate-kit";

function makeTimestampId() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function resolveGitCommonDir(repoDir) {
  const dotGit = path.join(repoDir, ".git");
  if (!fs.existsSync(dotGit)) return null;
  const st = fs.statSync(dotGit);
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const raw = readTextUtf8(dotGit).trim();
    const m = raw.match(/^gitdir:\s*(.+)$/im);
    if (!m) return null;
    const gitDir = path.resolve(repoDir, m[1].trim());
    const commonDirFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonDirFile)) {
      const relCommon = readTextUtf8(commonDirFile).trim();
      if (relCommon) return path.resolve(gitDir, relCommon);
    }
    return gitDir;
  }
  return null;
}

function appendGitExcludeEntries(repoDir, relPaths, writePolicy) {
  if (!relPaths || relPaths.length === 0) return null;
  const gitCommonDir = resolveGitCommonDir(repoDir);
  if (!gitCommonDir || !fs.existsSync(gitCommonDir)) return null;
  const excludePath = path.join(gitCommonDir, "info/exclude");
  const excludePolicy =
    Array.isArray(writePolicy?.allowedWriteRoots)
      ? {
          ...writePolicy,
          allowedWriteRoots: [...writePolicy.allowedWriteRoots, gitCommonDir],
        }
      : writePolicy;
  const existing = fs.existsSync(excludePath) ? readTextUtf8(excludePath) : "";
  const block = [EXCLUDE_MARKER_START, ...relPaths, EXCLUDE_MARKER_END].join("\n");
  const next = existing.includes(EXCLUDE_MARKER_START)
    ? existing.replace(new RegExp(`${EXCLUDE_MARKER_START}[\\s\\S]*?${EXCLUDE_MARKER_END}`), block)
    : `${existing.trimEnd()}\n\n${block}\n`;
  writeTextAtomic(excludePath, next, { writePolicy: excludePolicy });
  return { excludePath, addedLines: relPaths };
}

export function applyStagedMigration(
  stagingDir,
  ctx,
  {
    applyCliSettings = false,
    applyProjectMemory = false,
    dualHarness = false,
    dryRun = false,
    skipAgyInstall = false,
    allowSkillsBudgetOverflow = false,
  } = {},
) {
  if (ctx.mode === "unspecified") {
    throw new Error(
      "SAFETY BLOCK: Refusing bare `apply`. Specify `--sandbox <dir>` (or `--target-home <dir>`) for isolated testing, or explicit `--live` to write into global ~/.gemini/.",
    );
  }

  const absStaging = path.resolve(stagingDir);
  const pluginManifestPath = path.join(absStaging, "staging-manifest.json");
  const dualHarnessManifestPath = path.join(absStaging, "dual-harness-manifest.json");

  const hasPluginManifest = fs.existsSync(pluginManifestPath);
  const hasDualHarnessManifest = fs.existsSync(dualHarnessManifestPath);

  if (!hasPluginManifest && !hasDualHarnessManifest) {
    throw new Error(
      `No staging-manifest.json or dual-harness-manifest.json found in ${absStaging}. Run \`stage\` first.`,
    );
  }

  const stagingManifest = hasPluginManifest ? JSON.parse(readTextUtf8(pluginManifestPath)) : null;
  const dhManifest = hasDualHarnessManifest
    ? JSON.parse(readTextUtf8(dualHarnessManifestPath))
    : null;

  const applyPlugins = Boolean(stagingManifest) && !dualHarness;
  const applyDualHarness =
    Boolean(dhManifest) && (dualHarness || !hasPluginManifest || hasDualHarnessManifest);

  let verification = null;
  if (applyPlugins) {
    verification = runThreeGateVerification(absStaging, {
      dualHarness: false,
      targetHome: ctx.targetHome,
      strictWarnings: true,
      allowSkillsBudgetOverflow,
    });
    if (!verification.ok) {
      return {
        ok: false,
        blockedByVerification: true,
        verification,
      };
    }
  }
  if (applyDualHarness) {
    const dhVerification = runThreeGateVerification(absStaging, {
      dualHarness: true,
      targetHome: ctx.targetHome,
      strictWarnings: true,
      allowSkillsBudgetOverflow,
    });
    if (!dhVerification.ok) {
      return {
        ok: false,
        blockedByVerification: true,
        verification: dhVerification,
      };
    }
    if (!verification) verification = dhVerification;
  }

  const timestamp = makeTimestampId();
  const snapshotDir = path.join(ctx.backupDir, timestamp);
  const writePolicy = ctx.writePolicy;
  const targetPluginsRoot = path.join(ctx.targetGemini, "config/plugins");
  const targetSkillsRoot = path.join(ctx.targetGemini, "config/skills");
  const targetCliSettings = path.join(ctx.targetGemini, "antigravity-cli/settings.json");

  const receipt = {
    version: "2",
    timestamp,
    mode: ctx.mode,
    targetHome: ctx.targetHome,
    targetGemini: ctx.targetGemini,
    stagingDir: absStaging,
    snapshotDir,
    appliedAt: new Date().toISOString(),
    partialFailure: false,
    rolledBackAt: null,
    plugins: [],
    skills: [],
    files: [],
    gitExcludes: [],
  };

  const plannedPlugins = applyPlugins ? (stagingManifest?.plugins || []).map((p) => p.name) : [];
  const plannedStandaloneSkills = applyPlugins
    ? (stagingManifest?.standaloneSkills || []).map((s) => s.name)
    : [];
  const plannedWorkspaceSkills = applyPlugins
    ? (stagingManifest?.workspaceSkills || []).map((s) => s.name)
    : [];
  const plannedDualHarnessFiles = applyDualHarness ? dhManifest?.emittedFiles || [] : [];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: ctx.mode,
      targetGemini: ctx.targetGemini,
      plannedPlugins,
      plannedStandaloneSkills,
      plannedWorkspaceSkills,
      plannedDualHarnessFiles,
      applyCliSettings: applyCliSettings && Boolean(stagingManifest?.hasCliSettingsPatch),
      applyProjectMemory: applyProjectMemory && Boolean(stagingManifest?.hasProjectMemoryOverlays),
      verification,
    };
  }

  ensureDirSafe(snapshotDir, writePolicy);
  try {
    fs.chmodSync(ctx.backupDir, 0o700);
    fs.chmodSync(snapshotDir, 0o700);
  } catch {
    // Non-fatal on platforms without POSIX chmod.
  }

  const snapshotFileIfPresent = (absFile, snapKey) => {
    const snapPath = path.join(snapshotDir, "files", snapKey);
    const existed = fs.existsSync(absFile);
    let preSha = null;
    let preMode = null;
    if (existed) {
      const buf = fs.readFileSync(absFile);
      preSha = sha256File(absFile);
      preMode = fs.statSync(absFile).mode & 0o777;
      writeBufferAtomic(snapPath, buf, { writePolicy });
    }
    return { absFile, snapKey, snapPath: existed ? snapPath : null, existed, preSha, preMode };
  };

  const installSkillEntry = (sk, { dstRoot, snapSubDir, skillScope, effectiveWritePolicy }) => {
    if (!KEBAB_RE.test(String(sk.name || ""))) {
      throw new Error(`Invalid skill name in staging manifest: "${sk.name}"`);
    }
    const srcSkillDir = path.resolve(absStaging, sk.relDir);
    if (!isPathInside(srcSkillDir, absStaging)) {
      throw new Error(`Path traversal rejected in staging manifest skill relDir: "${sk.relDir}"`);
    }
    const dstSkillDir = path.join(dstRoot, sk.name);
    assertSafeWritePath(dstSkillDir, effectiveWritePolicy, { noFollowLeaf: true });

    let existedBefore = false;
    let priorKind = null;
    let priorSymlinkTarget = null;
    let priorSnapshotDir = null;
    let preTreeHashes = {};

    let lst = null;
    try {
      lst = fs.lstatSync(dstSkillDir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    if (lst) {
      existedBefore = true;
      if (lst.isSymbolicLink()) {
        priorKind = "symlink";
        priorSymlinkTarget = fs.readlinkSync(dstSkillDir);
        preTreeHashes = { ".": `symlink:${priorSymlinkTarget}` };
      } else if (lst.isDirectory()) {
        priorKind = "dir";
        preTreeHashes = sha256Tree(dstSkillDir);
        priorSnapshotDir = path.join(snapshotDir, snapSubDir, sk.name);
        copyRawDirectorySnapshot(dstSkillDir, priorSnapshotDir, { writePolicy });
      } else {
        throw new Error(
          `Refusing to overwrite non-directory file at skill target: ${dstSkillDir}`,
        );
      }
    }

    ensureDirSafe(dstRoot, effectiveWritePolicy);
    const tmpDest = `${dstSkillDir}.tmp-${process.pid}`;
    removePathSafe(tmpDest, effectiveWritePolicy);
    safeCopyDirectoryMaterialized(srcSkillDir, tmpDest, { writePolicy: effectiveWritePolicy });
    if (existedBefore) {
      removePathSafe(dstSkillDir, effectiveWritePolicy);
    }
    fs.renameSync(tmpDest, dstSkillDir);

    receipt.skills.push({
      name: sk.name,
      scope: skillScope,
      dstSkillDir,
      existedBefore,
      priorKind,
      priorSymlinkTarget,
      priorSnapshotDir,
      preTreeHashes,
      postTreeHashes: sha256Tree(dstSkillDir),
    });
  };

  let cliSettingsResult = null;
  let applyError = null;

  try {
    if (applyPlugins && stagingManifest && Array.isArray(stagingManifest.plugins)) {
      for (const p of stagingManifest.plugins) {
        if (!KEBAB_RE.test(String(p.name || ""))) {
          throw new Error(`Invalid plugin name in staging manifest: "${p.name}"`);
        }
        const srcPluginDir = path.resolve(absStaging, p.relDir);
        if (!isPathInside(srcPluginDir, absStaging)) {
          throw new Error(`Path traversal rejected in staging manifest relDir: "${p.relDir}"`);
        }
        const dstPluginDir = path.join(targetPluginsRoot, p.name);
        assertSafeWritePath(dstPluginDir, writePolicy);

        const existedBefore = fs.existsSync(dstPluginDir);
        let priorSnapshotDir = null;
        let preTreeHashes = {};
        if (existedBefore) {
          preTreeHashes = sha256Tree(dstPluginDir);
          priorSnapshotDir = path.join(snapshotDir, "plugins", p.name);
          copyRawDirectorySnapshot(dstPluginDir, priorSnapshotDir, { writePolicy });
        }

        let installMethod = "atomic-copy";
        let agyInstallOutput = null;
        if (!skipAgyInstall) {
          const agyRes = runAgy(["plugin", "install", srcPluginDir], {
            targetHome: ctx.targetHome,
            timeoutMs: 30_000,
          });
          if (agyRes.available && agyRes.status === 0) {
            installMethod = "agy-plugin-install";
            agyInstallOutput = (agyRes.stdout || "").trim();
          } else if (agyRes.available && agyRes.status !== 0) {
            throw new Error(
              `agy plugin install failed for ${p.name} (exit ${agyRes.status}): ${agyRes.stderr || agyRes.stdout}`,
            );
          }
        }

        if (installMethod === "atomic-copy") {
          const tmpDest = `${dstPluginDir}.tmp-${process.pid}`;
          ensureDirSafe(targetPluginsRoot, writePolicy);
          removePathSafe(tmpDest, writePolicy);
          safeCopyDirectoryMaterialized(srcPluginDir, tmpDest, { writePolicy });
          if (fs.existsSync(dstPluginDir)) removePathSafe(dstPluginDir, writePolicy);
          fs.renameSync(tmpDest, dstPluginDir);
        }

        receipt.plugins.push({
          name: p.name,
          dstPluginDir,
          existedBefore,
          priorSnapshotDir,
          installMethod,
          agyInstallOutput,
          preTreeHashes,
          postTreeHashes: sha256Tree(dstPluginDir),
        });
      }
    }

    if (applyPlugins && stagingManifest && Array.isArray(stagingManifest.standaloneSkills)) {
      for (const sk of stagingManifest.standaloneSkills) {
        installSkillEntry(sk, {
          dstRoot: targetSkillsRoot,
          snapSubDir: "skills",
          skillScope: "standalone",
          effectiveWritePolicy: writePolicy,
        });
      }
    }

    if (
      applyPlugins &&
      !applyDualHarness &&
      stagingManifest &&
      Array.isArray(stagingManifest.workspaceSkills) &&
      stagingManifest.workspaceSkills.length > 0
    ) {
      const targetWsSkillsRoot =
        ctx.mode === "live"
          ? stagingManifest.projectDir
            ? path.join(stagingManifest.projectDir, ".agents/skills")
            : null
          : path.join(
              ctx.projectOverlaysDir || path.join(ctx.targetHome, "project-overlays"),
              "workspace-skills/.agents/skills",
            );
      if (!targetWsSkillsRoot) {
        throw new Error("Staging manifest has workspaceSkills but no projectDir for --live apply.");
      }
      const wsWritePolicy =
        ctx.mode === "live"
          ? {
              allowRealHomeWrites: true,
              allowedWriteRoots: [stagingManifest.projectDir, ctx.backupDir],
            }
          : writePolicy;
      for (const sk of stagingManifest.workspaceSkills) {
        installSkillEntry(sk, {
          dstRoot: targetWsSkillsRoot,
          snapSubDir: "workspace-skills",
          skillScope: "workspace",
          effectiveWritePolicy: wsWritePolicy,
        });
      }
    }

    if (applyDualHarness && dhManifest && Array.isArray(dhManifest.emittedFiles) && dhManifest.emittedFiles.length > 0) {
      const overlaySrcRoot = path.join(absStaging, "dual-harness");
      const targetRepoRoot =
        ctx.mode === "live"
          ? dhManifest.projectDir
          : path.join(
              ctx.projectOverlaysDir || path.join(ctx.targetHome, "project-overlays"),
              "dual-harness",
            );
      if (!targetRepoRoot) {
        throw new Error("Dual-harness manifest has no target projectDir for --live apply.");
      }
      ensureDirSafe(targetRepoRoot, writePolicy);
      const dhWritePolicy =
        ctx.mode === "live"
          ? { allowRealHomeWrites: true, allowedWriteRoots: [targetRepoRoot, ctx.backupDir] }
          : writePolicy;

      for (const relFile of dhManifest.emittedFiles) {
        const src = path.resolve(overlaySrcRoot, relFile);
        const dst = path.resolve(targetRepoRoot, relFile);
        if (!isPathInside(src, overlaySrcRoot) || !isPathInside(dst, targetRepoRoot)) {
          throw new Error(`Path traversal rejected in dual-harness emittedFiles: "${relFile}"`);
        }
        const fSnap = snapshotFileIfPresent(dst, `dh-${relFile.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
        const st = fs.statSync(src);
        const srcMode = st.mode & 0o777;
        const isOwnerOnly = (srcMode & 0o077) === 0 && srcMode > 0;
        const isExec = (srcMode & 0o111) !== 0;
        const dstMode = isOwnerOnly ? srcMode : isExec ? 0o755 : 0o644;
        writeBufferAtomic(dst, fs.readFileSync(src), {
          mode: dstMode,
          writePolicy: dhWritePolicy,
        });
        receipt.files.push({
          ...fSnap,
          postExists: true,
          postSha: sha256File(dst),
        });
      }

      if (ctx.mode === "live" && Array.isArray(dhManifest.gitExcludeLines)) {
        const excl = appendGitExcludeEntries(targetRepoRoot, dhManifest.gitExcludeLines, dhWritePolicy);
        if (excl) receipt.gitExcludes.push(excl);
      }
    }

    const cliPatchPath = path.join(absStaging, "cli-settings-patch.json");
    if (applyCliSettings && fs.existsSync(cliPatchPath)) {
      const cliSettingsSnap = snapshotFileIfPresent(targetCliSettings, "cli-settings.json");
      const patch = JSON.parse(readTextUtf8(cliPatchPath));
      cliSettingsResult = mergeCliSettingsPermissions(targetCliSettings, patch, { writePolicy });
      if (cliSettingsResult.changed) {
        receipt.files.push({
          ...cliSettingsSnap,
          postExists: true,
          postSha: sha256File(targetCliSettings),
        });
      }
    }

    const overlaysManifestPath = path.join(absStaging, "project-memory-overlays.json");
    if (applyProjectMemory && fs.existsSync(overlaysManifestPath)) {
      const overlays = JSON.parse(readTextUtf8(overlaysManifestPath));
      for (const proj of overlays.projects || []) {
        const targetRepoRoot =
          ctx.mode === "live"
            ? proj.repoPath
            : path.join(
                ctx.projectOverlaysDir || path.join(ctx.targetHome, "project-overlays"),
                proj.slug,
              );
        const projWritePolicy =
          ctx.mode === "live"
            ? { allowRealHomeWrites: true, allowedWriteRoots: [targetRepoRoot, ctx.backupDir] }
            : writePolicy;
        ensureDirSafe(targetRepoRoot, projWritePolicy);
        for (const relFile of proj.files) {
          const src = path.resolve(proj.overlayDir, relFile);
          const dst = path.resolve(targetRepoRoot, relFile);
          if (!isPathInside(src, proj.overlayDir) || !isPathInside(dst, targetRepoRoot)) {
            throw new Error(`Path traversal rejected in project memory overlay: "${relFile}"`);
          }
          const fSnap = snapshotFileIfPresent(
            dst,
            `proj-${proj.slug}-${path.basename(relFile)}`,
          );
          writeTextAtomic(dst, fs.readFileSync(src, "utf8"), { writePolicy: projWritePolicy });
          receipt.files.push({
            ...fSnap,
            postExists: true,
            postSha: sha256File(dst),
          });
        }
        if (ctx.mode === "live") {
          const excl = appendGitExcludeEntries(targetRepoRoot, proj.files, projWritePolicy);
          if (excl) receipt.gitExcludes.push(excl);
        }
      }
    }
  } catch (err) {
    applyError = err;
    receipt.partialFailure = true;
    receipt.error = err.message;
  } finally {
    const mutated =
      receipt.plugins.length > 0 ||
      receipt.skills.length > 0 ||
      receipt.files.length > 0 ||
      receipt.gitExcludes.length > 0;
    if (mutated) {
      const receiptPath = path.join(snapshotDir, "migration-manifest.json");
      writeJsonAtomic(receiptPath, receipt, { mode: 0o600, writePolicy });
      writeJsonAtomic(
        path.join(ctx.backupDir, "latest.json"),
        { timestamp, receiptPath },
        { mode: 0o600, writePolicy },
      );
    }
  }

  if (applyError) {
    throw applyError;
  }

  const receiptPath = path.join(snapshotDir, "migration-manifest.json");
  return {
    ok: true,
    dryRun: false,
    timestamp,
    mode: ctx.mode,
    targetHome: ctx.targetHome,
    targetGemini: ctx.targetGemini,
    receiptPath,
    installedPlugins: receipt.plugins.map((p) => ({
      name: p.name,
      installMethod: p.installMethod,
      fileCount: Object.keys(p.postTreeHashes).length,
    })),
    installedSkills: receipt.skills.map((s) => ({
      name: s.name,
      scope: s.scope,
      dstSkillDir: s.dstSkillDir,
      existedBefore: s.existedBefore,
      fileCount: Object.keys(s.postTreeHashes).length,
    })),
    dualHarnessFilesApplied: plannedDualHarnessFiles.length,
    cliSettingsResult,
    verification,
  };
}
