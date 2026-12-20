// 3-Gate Verification Pipeline:
// Gate 1: agy plugin validate --strict --json (filtering documented dual-harness shadows by file + message)
// Gate 2: Static blind-spot linter (all agy 1.5.17–1.5.18 traps; supports BOTH plugins AND non-plugin .agents/ workspaces!)
// Gate 3: Zero-Secret Leak Gate

import fs from "node:fs";
import path from "node:path";
import { DUAL_HARNESS_ALLOWED_SHADOW_RE, LIMITS } from "../constants.mjs";
import { hasUtf8Bom, readTextUtf8 } from "../fs-safe.mjs";
import { runAgy } from "../sandbox.mjs";
import { scanTreeForSecrets } from "../security/secrets.mjs";
import { lintPluginBlindSpots } from "./blind-spots.mjs";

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

function discoverTargetsToVerify(targetDir, { singlePluginDir = false } = {}) {
  if (singlePluginDir) {
    return { pluginDirs: [path.resolve(targetDir)], workspaceAgentsDirs: [] };
  }

  const pluginDirs = [];
  const workspaceAgentsDirs = [];

  const manifestPath = path.join(targetDir, "staging-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const m = JSON.parse(readTextUtf8(manifestPath));
    if (Array.isArray(m.plugins) && m.plugins.length > 0) {
      for (const p of m.plugins) pluginDirs.push(path.resolve(targetDir, p.relDir));
    }
  }

  const dhManifestPath = path.join(targetDir, "dual-harness-manifest.json");
  const dhDir = path.join(targetDir, "dual-harness");
  if (fs.existsSync(dhManifestPath)) {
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

  if (pluginDirs.length === 0 && workspaceAgentsDirs.length === 0) {
    if (
      fs.existsSync(path.join(targetDir, "plugin.json")) ||
      fs.existsSync(path.join(targetDir, ".antigravity-plugin/plugin.json"))
    ) {
      pluginDirs.push(path.resolve(targetDir));
    } else if (fs.existsSync(path.join(targetDir, ".agents"))) {
      workspaceAgentsDirs.push(path.join(targetDir, ".agents"));
    }
  }

  return { pluginDirs, workspaceAgentsDirs };
}

export function runThreeGateVerification(
  targetDir,
  { dualHarness = false, singlePluginDir = false, strictWarnings = true, targetHome = null } = {},
) {
  const absTarget = path.resolve(targetDir);
  const { pluginDirs, workspaceAgentsDirs } = discoverTargetsToVerify(absTarget, {
    singlePluginDir,
  });

  const agyResults = [];
  const blindSpotResults = [];
  let errorCount = 0;
  let warningCount = 0;

  if (pluginDirs.length === 0 && workspaceAgentsDirs.length === 0) {
    errorCount += 1;
    blindSpotResults.push({
      pluginDir: absTarget,
      ok: false,
      errors: [
        {
          severity: "error",
          file: absTarget,
          code: "NO_TARGETS_FOUND",
          message: "No plugin or .agents/ directories found to verify.",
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

    const g2 = lintPluginBlindSpots(pDir, { dualHarness, isWorkspaceAgentsDir: false });
    blindSpotResults.push({ pluginDir: pDir, ...g2 });
    errorCount += g2.errors.length;
    warningCount += g2.warnings.length;
  }

  for (const wsAgentsDir of workspaceAgentsDirs) {
    const g2 = lintPluginBlindSpots(wsAgentsDir, {
      dualHarness: true,
      isWorkspaceAgentsDir: true,
    });
    // Also validate sibling root AGENTS.md (e.g. dual-harness/AGENTS.md) for BOM, symlink, and 24 KB cap.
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
    gate1SkippedAgyAbsent,
    errorCount,
    warningCount,
    gates: {
      gate1AgyValidate: { ok: gate1Ok, results: agyResults },
      gate2BlindSpots: { ok: gate2Ok, results: blindSpotResults },
      gate3SecretLeakGate: secretGate,
    },
  };
}
