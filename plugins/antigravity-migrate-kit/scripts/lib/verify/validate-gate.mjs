import fs from "node:fs";
import path from "node:path";
import { DUAL_HARNESS_ALLOWED_SHADOW_RE, LIMITS } from "../constants.mjs";
import { getRealUserHome, hasUtf8Bom, readTextUtf8 } from "../fs-safe.mjs";
import { runAgy } from "../sandbox.mjs";
import { scanTreeForSecrets } from "../security/secrets.mjs";
import { lintPluginBlindSpots, lintStandaloneSkillsRoot } from "./blind-spots.mjs";

function isAllowedDualHarnessShadowFinding(finding) {
  if (!finding || finding.severity !== "warning") return false;
  const file = String(finding.file || "");
  const msg = String(finding.message || "");
  if (DUAL_HARNESS_ALLOWED_SHADOW_RE.some((re) => re.test(file))) return true;
  if (/not loaded|ignored/i.test(msg) && DUAL_HARNESS_ALLOWED_SHADOW_RE.some((re) => re.test(msg))) {
    return true;
  }
  return false;
}

function runAgyValidateSingle(pluginDir, { dualHarness = false, targetHome = null } = {}) {
  const res = runAgy(["plugin", "validate", "--strict", "--json", pluginDir], {
    targetHome,
    timeoutMs: 25_000,
  });

  if (!res.available) {
    return {
      available: false,
      ok: true,
      pluginDir,
      components: null,
      findings: [],
      filteredShadowWarnings: [],
      note: "agy binary not found on PATH; skipped Gate 1 (Gate 2 & Gate 3 still enforced).",
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout || "{}");
  } catch {
    return {
      available: true,
      ok: false,
      pluginDir,
      components: null,
      findings: [
        {
          severity: "error",
          file: "agy",
          message: `Failed to parse agy plugin validate JSON output: ${res.stderr || res.stdout}`,
        },
      ],
      filteredShadowWarnings: [],
    };
  }

  const allFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const filteredShadowWarnings = [];
  const activeFindings = [];

  for (const f of allFindings) {
    if (dualHarness && isAllowedDualHarnessShadowFinding(f)) {
      filteredShadowWarnings.push(f);
    } else {
      activeFindings.push(f);
    }
  }

  const blocking = activeFindings.filter((f) => f.severity === "error" || f.severity === "warning");

  return {
    available: true,
    ok: blocking.length === 0 && (res.status === 0 || (dualHarness && filteredShadowWarnings.length > 0)),
    pluginDir,
    name: parsed.name || path.basename(pluginDir),
    components: parsed.components || null,
    findings: activeFindings,
    filteredShadowWarnings,
  };
}

function directoryLooksLikeSkillsRoot(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  try {
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) return false;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith(".") &&
        fs.existsSync(path.join(dirPath, e.name, "SKILL.md")),
    );
  } catch {
    return false;
  }
}

function discoverTargetsToVerify(targetDir, { singlePluginDir = false, dualHarness = false } = {}) {
  const skillProvenanceMap = new Map();

  if (singlePluginDir) {
    return {
      pluginDirs: [path.resolve(targetDir)],
      workspaceAgentsDirs: [],
      standaloneSkillsDirs: [],
      skillProvenanceMap,
      hasStagingManifest: false,
    };
  }

  const pluginDirs = [];
  const workspaceAgentsDirs = [];
  const standaloneSkillsDirs = [];
  let hasStagingManifest = false;

  const registerSkillProvenance = (skillEntries) => {
    for (const s of skillEntries || []) {
      if (!s?.relDir) continue;
      const absMd = path.resolve(targetDir, s.relDir, "SKILL.md");
      skillProvenanceMap.set(absMd, {
        kind: s.kind || "skill",
        sourceHadDisableModelInvocation: Boolean(s.sourceHadDisableModelInvocation),
        explicitSlashOnly: Boolean(s.explicitSlashOnly),
      });
    }
  };

  const manifestPath = path.join(targetDir, "staging-manifest.json");
  const dhManifestPath = path.join(targetDir, "dual-harness-manifest.json");
  const dhDir = path.join(targetDir, "dual-harness");

  const hasStagingManifestFile = fs.existsSync(manifestPath);
  const hasDualHarnessManifestFile = fs.existsSync(dhManifestPath);

  const inspectStagingManifest =
    hasStagingManifestFile && (!hasDualHarnessManifestFile || !dualHarness);
  const inspectDualHarness =
    !hasStagingManifestFile || (hasDualHarnessManifestFile && dualHarness);

  if (inspectStagingManifest) {
    hasStagingManifest = true;
    const m = JSON.parse(readTextUtf8(manifestPath));
    if (Array.isArray(m.plugins) && m.plugins.length > 0) {
      for (const p of m.plugins) {
        pluginDirs.push(path.resolve(targetDir, p.relDir));
        registerSkillProvenance(p.skills);
      }
    }
    const skillsRoot = path.join(targetDir, "skills");
    if ((Array.isArray(m.standaloneSkills) && m.standaloneSkills.length > 0) || fs.existsSync(skillsRoot)) {
      if (fs.existsSync(skillsRoot)) {
        standaloneSkillsDirs.push({ dir: skillsRoot, scope: "global" });
      }
      registerSkillProvenance(m.standaloneSkills);
    }
    const projSkillsRoot = path.join(targetDir, "project-skills");
    if ((Array.isArray(m.workspaceSkills) && m.workspaceSkills.length > 0) || fs.existsSync(projSkillsRoot)) {
      if (fs.existsSync(projSkillsRoot)) {
        standaloneSkillsDirs.push({ dir: projSkillsRoot, scope: "project" });
      }
      registerSkillProvenance(m.workspaceSkills);
    }
  }

  if (inspectDualHarness) {
    if (hasDualHarnessManifestFile) {
      const dh = JSON.parse(readTextUtf8(dhManifestPath));
      if (dh.isPluginRepo && fs.existsSync(path.join(dhDir, ".antigravity-plugin/plugin.json"))) {
        pluginDirs.push(dhDir);
      } else if (fs.existsSync(path.join(dhDir, ".agents"))) {
        workspaceAgentsDirs.push(path.join(dhDir, ".agents"));
      } else if (fs.existsSync(dhDir)) {
        workspaceAgentsDirs.push(dhDir);
      }
    } else if (fs.existsSync(path.join(dhDir, ".antigravity-plugin/plugin.json"))) {
      pluginDirs.push(dhDir);
    } else if (fs.existsSync(path.join(dhDir, ".agents"))) {
      workspaceAgentsDirs.push(path.join(dhDir, ".agents"));
    }
  }

  if (pluginDirs.length === 0 && workspaceAgentsDirs.length === 0 && standaloneSkillsDirs.length === 0) {
    if (
      fs.existsSync(path.join(targetDir, "plugin.json")) ||
      fs.existsSync(path.join(targetDir, ".antigravity-plugin/plugin.json"))
    ) {
      pluginDirs.push(path.resolve(targetDir));
    } else if (fs.existsSync(path.join(targetDir, ".agents"))) {
      workspaceAgentsDirs.push(path.join(targetDir, ".agents"));
    } else if (directoryLooksLikeSkillsRoot(path.join(targetDir, "skills"))) {
      standaloneSkillsDirs.push({ dir: path.resolve(targetDir, "skills"), scope: "global" });
    } else if (directoryLooksLikeSkillsRoot(targetDir)) {
      standaloneSkillsDirs.push({ dir: path.resolve(targetDir), scope: "global" });
    }
  }

  return {
    pluginDirs,
    workspaceAgentsDirs,
    standaloneSkillsDirs,
    skillProvenanceMap,
    hasStagingManifest,
  };
}

export function runThreeGateVerification(
  targetDir,
  {
    dualHarness = false,
    singlePluginDir = false,
    strictWarnings = true,
    targetHome = null,
    allowSkillsBudgetOverflow = false,
  } = {},
) {
  const absTarget = path.resolve(targetDir);
  const {
    pluginDirs,
    workspaceAgentsDirs,
    standaloneSkillsDirs,
    skillProvenanceMap,
    hasStagingManifest,
  } = discoverTargetsToVerify(absTarget, { singlePluginDir, dualHarness });

  const homeForBudget = targetHome ? path.resolve(targetHome) : getRealUserHome();
  const agyResults = [];
  const blindSpotResults = [];
  let errorCount = 0;
  let warningCount = 0;

  let totalSkills = 0;
  let activeCount = 0;
  let slashOnlyCount = 0;
  let activeBytes = 0;
  let emittedMassDmiWarning = false;

  const accumulateSkillStats = (st) => {
    if (!st) return;
    totalSkills += st.totalSkills || 0;
    activeCount += st.activeSkills || 0;
    slashOnlyCount += st.slashOnlySkills || 0;
    activeBytes += st.activeCatalogBytes || 0;
    if (st.emittedMassDmiWarning) emittedMassDmiWarning = true;
  };

  if (pluginDirs.length === 0 && workspaceAgentsDirs.length === 0 && standaloneSkillsDirs.length === 0) {
    errorCount += 1;
    blindSpotResults.push({
      pluginDir: absTarget,
      ok: false,
      errors: [
        {
          severity: "error",
          file: absTarget,
          code: "NO_TARGETS_FOUND",
          message: "No plugin, standalone skills, or .agents/ directories found to verify.",
        },
      ],
      warnings: [],
    });
  }

  for (const pDir of pluginDirs) {
    const g1 = runAgyValidateSingle(pDir, { dualHarness, targetHome });
    agyResults.push(g1);
    for (const f of g1.findings) {
      if (f.severity === "error") errorCount += 1;
      else if (f.severity === "warning") warningCount += 1;
    }

    const pluginName = path.basename(pDir);
    const g2 = lintPluginBlindSpots(pDir, {
      dualHarness,
      isWorkspaceAgentsDir: false,
      skillProvenanceMap,
      hasStagingManifest,
      catalogTargetBasePath: path.join(homeForBudget, ".gemini/config/plugins", pluginName, "skills"),
    });
    accumulateSkillStats(g2.skillStats);
    blindSpotResults.push({ pluginDir: pDir, ...g2 });
    errorCount += g2.errors.length;
    warningCount += g2.warnings.length;
  }

  for (const wsAgentsDir of workspaceAgentsDirs) {
    const g2 = lintPluginBlindSpots(wsAgentsDir, {
      dualHarness: true,
      isWorkspaceAgentsDir: true,
      skillProvenanceMap,
      hasStagingManifest,
      catalogTargetBasePath: ".agents/skills",
    });
    accumulateSkillStats(g2.skillStats);
    const parentRoot = path.basename(wsAgentsDir) === ".agents" ? path.dirname(wsAgentsDir) : wsAgentsDir;
    const rootAgentsMd = path.join(parentRoot, "AGENTS.md");
    if (fs.existsSync(rootAgentsMd)) {
      const lst = fs.lstatSync(rootAgentsMd);
      if (lst.isSymbolicLink()) {
        g2.errors.push({
          severity: "error",
          file: "AGENTS.md",
          code: "SYMLINK_FORBIDDEN",
          message: "Root AGENTS.md must not be a symlink.",
        });
      } else if (lst.isFile()) {
        const buf = fs.readFileSync(rootAgentsMd);
        if (hasUtf8Bom(buf)) {
          g2.errors.push({
            severity: "error",
            file: "AGENTS.md",
            code: "UTF8_BOM_FORBIDDEN",
            message: "UTF-8 BOM detected in AGENTS.md.",
          });
        }
        if (buf.length > LIMITS.MAX_FILE_BYTES) {
          g2.errors.push({
            severity: "error",
            file: "AGENTS.md",
            code: "RULE_EXCEEDS_24KB",
            message: `Root AGENTS.md (${buf.length} B) exceeds 24,000 B cap.`,
          });
        }
      }
      g2.ok = g2.errors.length === 0;
    }
    blindSpotResults.push({ pluginDir: wsAgentsDir, ...g2 });
    errorCount += g2.errors.length;
    warningCount += g2.warnings.length;
  }

  for (const skTarget of standaloneSkillsDirs) {
    const basePath =
      skTarget.scope === "project"
        ? ".agents/skills"
        : path.join(homeForBudget, ".gemini/config/skills");
    const g2 = lintStandaloneSkillsRoot(skTarget.dir, {
      skillProvenanceMap,
      hasStagingManifest,
      catalogTargetBasePath: basePath,
    });
    accumulateSkillStats(g2.skillStats);
    blindSpotResults.push({ pluginDir: skTarget.dir, ...g2 });
    errorCount += g2.errors.length;
    warningCount += g2.warnings.length;
  }

  if (
    !hasStagingManifest &&
    !emittedMassDmiWarning &&
    totalSkills > 0 &&
    slashOnlyCount >= LIMITS.MASS_DISABLE_MODEL_MIN_COUNT &&
    slashOnlyCount / totalSkills >= LIMITS.MASS_DISABLE_MODEL_RATIO
  ) {
    const massWarn = {
      severity: "warning",
      file: absTarget,
      code: "MASS_DISABLE_MODEL_INVOCATION",
      message: `${slashOnlyCount}/${totalSkills} verified skills set disable-model-invocation: true (>= ${LIMITS.MASS_DISABLE_MODEL_MIN_COUNT} and >= ${Math.round(LIMITS.MASS_DISABLE_MODEL_RATIO * 100)}%).`,
    };
    warningCount += 1;
    blindSpotResults.push({ pluginDir: absTarget, ok: true, errors: [], warnings: [massWarn] });
  }

  const skillsBudget = {
    totalSkills,
    activeCount,
    slashOnlyCount,
    activeBytes,
    maxCatalogBytes: LIMITS.MAX_SKILLS_CATALOG_BYTES,
    warnCatalogBytes: LIMITS.WARN_SKILLS_CATALOG_BYTES,
    withinCatalogBudget: activeBytes <= LIMITS.MAX_SKILLS_CATALOG_BYTES,
    allowOverflow: Boolean(allowSkillsBudgetOverflow),
  };

  if (activeBytes > LIMITS.MAX_SKILLS_CATALOG_BYTES && !allowSkillsBudgetOverflow) {
    const budgetWarn = {
      severity: "warning",
      file: absTarget,
      code: "STAGED_SKILLS_CATALOG_EXCEEDS_40KB",
      message: `Staged active <skills> catalog is ${activeBytes} B across ${activeCount} skill(s) (exceeds ${LIMITS.MAX_SKILLS_CATALOG_BYTES} B cap). Pass --slash-only-skills <globs> to slim the catalog or --allow-skills-budget-overflow to opt in.`,
    };
    warningCount += 1;
    blindSpotResults.push({ pluginDir: absTarget, ok: true, errors: [], warnings: [budgetWarn] });
  }

  const secretGate = scanTreeForSecrets(absTarget);
  if (!secretGate.ok) {
    errorCount += secretGate.leaks.length;
  }

  const gate1Ok = agyResults.every((r) => r.ok);
  const gate1SkippedAgyAbsent = agyResults.some((r) => r.available === false);
  const gate2Ok = blindSpotResults.every((r) => r.ok && (!strictWarnings || r.warnings.length === 0));
  const gate3Ok = secretGate.ok;

  return {
    ok: gate1Ok && gate2Ok && gate3Ok && errorCount === 0 && (!strictWarnings || warningCount === 0),
    targetDir: absTarget,
    pluginsChecked: pluginDirs.length,
    workspacesChecked: workspaceAgentsDirs.length,
    standaloneSkillsRootsChecked: standaloneSkillsDirs.length,
    gate1SkippedAgyAbsent,
    errorCount,
    warningCount,
    skillsBudget,
    gates: {
      gate1AgyValidate: { ok: gate1Ok, results: agyResults },
      gate2BlindSpots: { ok: gate2Ok, results: blindSpotResults },
      gate3SecretLeakGate: secretGate,
    },
  };
}
