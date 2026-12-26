import fs from "node:fs";
import path from "node:path";
import {
  ensureDirSafe,
  removePathSafe,
  safeCopyDirectoryMaterialized,
  writeTextAtomic,
} from "../fs-safe.mjs";
import { rewriteAuxiliarySkillDocs } from "../sources/claude/skills.mjs";

export function emitStandaloneSkills(
  skillsList,
  { stagingDir, subDir = "skills", writePolicy = {} } = {},
) {
  const targetRoot = path.join(stagingDir, subDir);
  if (fs.existsSync(targetRoot)) removePathSafe(targetRoot, writePolicy);

  const copyStats = {
    copiedSupportFiles: 0,
    rewrittenAuxDocs: 0,
    skippedBrokenSymlinks: [],
    skippedCycles: [],
    skippedHardBlocked: [],
  };
  const emittedSkills = [];

  if (!Array.isArray(skillsList) || skillsList.length === 0) {
    return { emittedSkills, copyStats };
  }

  ensureDirSafe(targetRoot, writePolicy);

  for (const sk of skillsList) {
    const destSkillDir = path.join(targetRoot, sk.name);
    ensureDirSafe(destSkillDir, writePolicy);

    if (sk.sourceDir) {
      const st = safeCopyDirectoryMaterialized(sk.sourceDir, destSkillDir, {
        writePolicy,
        skipRelativePaths: new Set(["SKILL.md"]),
        skipDotEntries: true,
      });
      copyStats.copiedSupportFiles += st.copiedFiles;
      copyStats.skippedBrokenSymlinks.push(...st.skippedBrokenSymlinks);
      copyStats.skippedCycles.push(...st.skippedCycles);
      copyStats.skippedHardBlocked.push(...st.skippedHardBlocked);

      if (typeof sk.rewriteAuxiliaryText === "function") {
        const rw = rewriteAuxiliarySkillDocs(destSkillDir, sk.rewriteAuxiliaryText, writePolicy);
        copyStats.rewrittenAuxDocs += rw.rewrittenCount;
      }
    }

    writeTextAtomic(path.join(destSkillDir, "SKILL.md"), sk.skillMdContent, { writePolicy });
    for (const ref of sk.generatedReferences || []) {
      writeTextAtomic(path.join(destSkillDir, "references", ref.fileName), ref.content, {
        writePolicy,
      });
    }

    emittedSkills.push({
      name: sk.name,
      originalName: sk.originalName || sk.name,
      kind: sk.kind,
      scope: sk.scope,
      relDir: `${subDir}/${sk.name}`,
      sourceHadDisableModelInvocation: Boolean(sk.sourceHadDisableModelInvocation),
      explicitSlashOnly: Boolean(sk.explicitSlashOnly),
      disableModelInvocation: sk.frontmatter?.["disable-model-invocation"] === true,
      description: sk.frontmatter?.description || "",
    });
  }

  return { emittedSkills, copyStats };
}
