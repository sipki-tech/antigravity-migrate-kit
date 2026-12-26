import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_AUTH_PROVIDER_KEYS,
  ALLOWED_MANIFEST_KEYS,
  FORBIDDEN_AGENT_TOOLS,
  GROUPED_HOOK_EVENTS,
  KEBAB_RE,
  KNOWN_HOOK_EVENTS,
  LIMITS,
  MCP_PREFIX_CHARSET_RE,
  NATIVE_AGENT_TOOLS,
  RESERVED_AGENT_NAMES,
  SEMVER_RE,
  STALE_CLAUDE_SKILL_PATH_RE,
  VALID_AUTH_DELIVERIES,
  VALID_AUTH_TYPES,
  VALID_EXEC_POLICIES,
  VALID_MODEL_TIERS,
  VALID_RULE_TRIGGERS,
} from "../constants.mjs";
import {
  estimateTokens,
  hasUtf8Bom,
  measureSkillCatalogEntryBytes,
  readTextUtf8,
} from "../fs-safe.mjs";
import { splitFrontmatter } from "../parsers/frontmatter.mjs";
import { parseJsonc, parseStrictJson } from "../parsers/jsonc.mjs";
import { annotateCodeFences } from "../parsers/markdown.mjs";

const NEGATIVE_GREP_SEARCH_DISCLAIMER_RE =
  /\b(?:never|no|not|without|avoid|forbid\w*|don't|do\s+not|replaces?|instead\s+of)\b/i;

const FORBIDDEN_MANIFEST_KEYS = new Set([
  "hooks",
  "mcpServers",
  "agents",
  "rules",
  "commands",
  "workflows",
  "variables",
  "interface",
]);

const ALLOWED_TOP_DOT_DIRS = new Set([".antigravity-plugin", ".gemini-plugin"]);

function walkAllEntries(rootDir, { allowTopPluginDotDirs = true } = {}) {
  const symlinks = [];
  const bomFiles = [];
  const excludedBundleEntries = [];
  const walk = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        symlinks.push({ file: rel, target: fs.readlinkSync(full) });
        continue;
      }
      if (entry.name === ".DS_Store") continue;
      const isAllowedTopDot =
        allowTopPluginDotDirs && !relBase && ALLOWED_TOP_DOT_DIRS.has(entry.name);
      if (!isAllowedTopDot && (entry.name.startsWith(".") || entry.name === "__pycache__")) {
        excludedBundleEntries.push(rel);
      }
      if (lst.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        walk(full, rel);
      } else if (lst.isFile()) {
        const fd = fs.openSync(full, "r");
        try {
          const head = Buffer.alloc(3);
          const n = fs.readSync(fd, head, 0, 3, 0);
          if (n === 3 && hasUtf8Bom(head)) bomFiles.push(rel);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };
  walk(rootDir, "");
  return { symlinks, bomFiles, excludedBundleEntries };
}

function locateManifest(pluginDir) {
  const candidates = [
    path.join(pluginDir, ".antigravity-plugin/plugin.json"),
    path.join(pluginDir, ".gemini-plugin/plugin.json"),
    path.join(pluginDir, "plugin.json"),
  ];
  return candidates.filter((p) => fs.existsSync(p));
}

function scanAuxiliaryDocsForStaleClaudePaths(skillDir, relPrefix, pushWarn) {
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
        if (STALE_CLAUDE_SKILL_PATH_RE.test(raw)) {
          pushWarn(
            relPrefix ? `${relPrefix}/${rel}` : rel,
            "SKILL_STALE_CLAUDE_PATH",
            `Stale Claude skill path reference found in "${rel}"; rewrite to Antigravity destination path.`,
          );
        }
      }
    }
  };
  walk(skillDir, "");
}

function lintSkillsDirectory(
  skillsDir,
  {
    relPrefix = "skills",
    pushErr,
    pushWarn,
    skillProvenanceMap = null,
    hasStagingManifest = false,
    catalogTargetBasePath = null,
  },
) {
  const stats = {
    totalSkills: 0,
    activeSkills: 0,
    slashOnlySkills: 0,
    activeCatalogBytes: 0,
    emittedMassDmiWarning: false,
  };

  if (!skillsDir || !fs.existsSync(skillsDir)) return stats;

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillFolder = path.join(skillsDir, entry.name);
    const skillMd = path.join(skillFolder, "SKILL.md");
    const relFolder = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const rel = `${relFolder}/SKILL.md`;

    if (!fs.existsSync(skillMd)) {
      pushErr(rel, "SKILL_MISSING_MD", `Skill folder "${entry.name}" missing SKILL.md.`);
      continue;
    }

    const raw = readTextUtf8(skillMd);
    const parsed = splitFrontmatter(raw);
    if (!parsed.hasFrontmatter) {
      pushErr(rel, "SKILL_NO_FRONTMATTER", `${rel} missing YAML frontmatter.`);
      continue;
    }
    if (!parsed.data.name || !KEBAB_RE.test(String(parsed.data.name))) {
      pushErr(rel, "SKILL_INVALID_NAME", `Invalid skill name "${parsed.data.name}" in ${rel}.`);
    } else if (parsed.data.name !== entry.name) {
      pushErr(
        rel,
        "SKILL_NAME_MISMATCH",
        `Skill name "${parsed.data.name}" does not match folder "${entry.name}".`,
      );
    }
    if (!parsed.data.description || !String(parsed.data.description).trim()) {
      pushErr(rel, "SKILL_MISSING_DESCRIPTION", `Skill "${entry.name}" missing description.`);
    }

    const bodyBytes = Buffer.byteLength(parsed.body, "utf8");
    if (bodyBytes > LIMITS.MAX_FILE_BYTES) {
      pushErr(
        rel,
        "SKILL_EXCEEDS_24KB",
        `Skill "${entry.name}" body (${bodyBytes} B) exceeds 24,000 B silent truncation cap.`,
      );
    } else if (bodyBytes > LIMITS.WARN_BODY_BYTES) {
      pushWarn(
        rel,
        "SKILL_NEAR_24KB",
        `Skill "${entry.name}" body (${bodyBytes} B) exceeds 20,000 B warning threshold.`,
      );
    }

    if (entry.name !== "migrated-memory") {
      if (STALE_CLAUDE_SKILL_PATH_RE.test(parsed.body)) {
        pushWarn(
          rel,
          "SKILL_STALE_CLAUDE_PATH",
          `Skill "${entry.name}" still references a Claude skill path (~/.claude/skills/, \${CLAUDE_SKILL_DIR}, or \${CLAUDE_PLUGIN_ROOT}).`,
        );
      }
      scanAuxiliaryDocsForStaleClaudePaths(skillFolder, relFolder, pushWarn);
      const hasPositiveGrepSearch = annotateCodeFences(parsed.body).some(
        ({ line, inFence }) =>
          !inFence &&
          /\bgrep_search\b/.test(line) &&
          !NEGATIVE_GREP_SEARCH_DISCLAIMER_RE.test(line),
      );
      if (hasPositiveGrepSearch) {
        pushWarn(
          rel,
          "SKILL_FORBIDDEN_GREP_SEARCH_PROSE",
          `Skill "${entry.name}" instructs using grep_search (silently dropped in agy 1.5.17+); use run_command with rg/fd instead.`,
        );
      }
    }

    const isDmi = parsed.data["disable-model-invocation"] === true;
    stats.totalSkills += 1;
    if (isDmi) {
      stats.slashOnlySkills += 1;
    } else {
      stats.activeSkills += 1;
      const skillName = String(parsed.data.name || entry.name);
      const projectedPath = catalogTargetBasePath
        ? path.join(catalogTargetBasePath, entry.name, "SKILL.md")
        : skillMd;
      stats.activeCatalogBytes += measureSkillCatalogEntryBytes(
        skillName,
        projectedPath,
        parsed.data.description || "",
      );
    }

    const prov =
      skillProvenanceMap instanceof Map ? skillProvenanceMap.get(path.resolve(skillMd)) : null;
    if (
      prov &&
      prov.kind === "skill" &&
      !prov.sourceHadDisableModelInvocation &&
      !prov.explicitSlashOnly &&
      isDmi
    ) {
      pushErr(
        rel,
        "UNEXPECTED_DISABLE_MODEL_INVOCATION",
        `Skill "${entry.name}" was converted from a model-invocable Claude skill without --slash-only-skills, yet sets disable-model-invocation: true.`,
      );
    }
  }

  if (
    !hasStagingManifest &&
    stats.totalSkills > 0 &&
    stats.slashOnlySkills >= LIMITS.MASS_DISABLE_MODEL_MIN_COUNT &&
    stats.slashOnlySkills / stats.totalSkills >= LIMITS.MASS_DISABLE_MODEL_RATIO
  ) {
    stats.emittedMassDmiWarning = true;
    pushWarn(
      relPrefix || "skills/",
      "MASS_DISABLE_MODEL_INVOCATION",
      `${stats.slashOnlySkills}/${stats.totalSkills} skills set disable-model-invocation: true (>= ${LIMITS.MASS_DISABLE_MODEL_MIN_COUNT} and >= ${Math.round(LIMITS.MASS_DISABLE_MODEL_RATIO * 100)}%); verify model auto-triggering was not stripped to bypass the 40 KB catalog cap.`,
    );
  }

  return stats;
}

export function lintStandaloneSkillsRoot(
  skillsRootDir,
  {
    skillProvenanceMap = null,
    hasStagingManifest = false,
    catalogTargetBasePath = null,
  } = {},
) {
  const errors = [];
  const warnings = [];
  const pushErr = (file, code, message) => errors.push({ severity: "error", file, code, message });
  const pushWarn = (file, code, message) =>
    warnings.push({ severity: "warning", file, code, message });

  if (!fs.existsSync(skillsRootDir)) {
    pushErr(skillsRootDir, "MISSING_DIR", "Target skills directory does not exist.");
    return {
      ok: false,
      errors,
      warnings,
      skillStats: {
        totalSkills: 0,
        activeSkills: 0,
        slashOnlySkills: 0,
        activeCatalogBytes: 0,
        emittedMassDmiWarning: false,
      },
    };
  }

  const { symlinks, bomFiles, excludedBundleEntries } = walkAllEntries(skillsRootDir, {
    allowTopPluginDotDirs: false,
  });
  for (const s of symlinks) {
    pushErr(
      s.file,
      "SYMLINK_FORBIDDEN",
      `Symlink inside skills root (${s.file} -> ${s.target}) breaks agy 1.5.x–1.6.x (#1275/#1462/#1554/#1831).`,
    );
  }
  for (const b of bomFiles) {
    pushErr(
      b,
      "UTF8_BOM_FORBIDDEN",
      `UTF-8 BOM detected in ${b} (can cause silent empty skill load).`,
    );
  }
  for (const ex of excludedBundleEntries) {
    pushWarn(
      ex,
      "BUNDLE_EXCLUDED_DOT_OR_PYCACHE",
      `${ex} starts with "." or contains __pycache__ and should be excluded from migrated skills.`,
    );
  }

  const skillStats = lintSkillsDirectory(skillsRootDir, {
    relPrefix: "",
    pushErr,
    pushWarn,
    skillProvenanceMap,
    hasStagingManifest,
    catalogTargetBasePath,
  });

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    skillStats,
  };
}

export function lintPluginBlindSpots(
  pluginDir,
  {
    dualHarness = false,
    isWorkspaceAgentsDir = false,
    skillProvenanceMap = null,
    hasStagingManifest = false,
    catalogTargetBasePath = null,
  } = {},
) {
  const errors = [];
  const warnings = [];
  const pushErr = (file, code, message) => errors.push({ severity: "error", file, code, message });
  const pushWarn = (file, code, message) =>
    warnings.push({ severity: "warning", file, code, message });

  if (!fs.existsSync(pluginDir)) {
    pushErr(pluginDir, "MISSING_DIR", "Target directory does not exist.");
    return {
      ok: false,
      errors,
      warnings,
      skillStats: {
        totalSkills: 0,
        activeSkills: 0,
        slashOnlySkills: 0,
        activeCatalogBytes: 0,
        emittedMassDmiWarning: false,
      },
    };
  }

  const { symlinks, bomFiles, excludedBundleEntries } = walkAllEntries(pluginDir);
  for (const s of symlinks) {
    pushErr(
      s.file,
      "SYMLINK_FORBIDDEN",
      `Symlink inside target (${s.file} -> ${s.target}) breaks agy 1.5.x–1.6.x (#1275/#1462/#1554/#1831).`,
    );
  }
  for (const b of bomFiles) {
    pushErr(b, "UTF8_BOM_FORBIDDEN", `UTF-8 BOM detected in ${b} (can cause silent empty plugin load).`);
  }
  if (!isWorkspaceAgentsDir && !dualHarness) {
    for (const ex of excludedBundleEntries) {
      pushWarn(
        ex,
        "BUNDLE_EXCLUDED_DOT_OR_PYCACHE",
        `${ex} starts with "." or contains __pycache__ and is dropped from Marketplace bundles (agy 1.5.28+).`,
      );
    }
  }

  if (!dualHarness && !isWorkspaceAgentsDir) {
    for (const deadDir of ["commands", "workflows"]) {
      if (fs.existsSync(path.join(pluginDir, deadDir))) {
        pushErr(deadDir, "DEAD_PLUGIN_DIR", `Plugins never load Markdown ${deadDir}/; migrate to skills/*/SKILL.md.`);
      }
    }
  }

  let detectedPluginName = path.basename(pluginDir);
  if (!isWorkspaceAgentsDir) {
    const manifests = locateManifest(pluginDir);
    if (manifests.length === 0) {
      pushErr("plugin.json", "MISSING_MANIFEST", "No plugin.json found.");
    } else {
      if (manifests.length > 1) {
        pushWarn("plugin.json", "MULTIPLE_MANIFESTS", "Multiple Antigravity plugin manifests found.");
      }
      const mfPath = manifests[0];
      const mfRel = path.relative(pluginDir, mfPath);
      try {
        const mf = parseStrictJson(fs.readFileSync(mfPath, "utf8"), mfRel);
        if (typeof mf.name === "string" && mf.name.trim()) {
          detectedPluginName = mf.name.trim();
        }
        if (!mf.name || !KEBAB_RE.test(String(mf.name))) {
          pushErr(mfRel, "INVALID_PLUGIN_NAME", `Invalid plugin name "${mf.name}"; must be lowercase kebab-case.`);
        }
        if (typeof mf.displayName === "string" && /^antigravity\b/i.test(mf.displayName.trim())) {
          pushWarn(mfRel, "DISPLAY_NAME_PREFIX", `displayName "${mf.displayName}" should not start with "Antigravity".`);
        }
        if (mf.version && !SEMVER_RE.test(String(mf.version))) {
          pushErr(mfRel, "INVALID_SEMVER", `Invalid version "${mf.version}".`);
        }
        if (mf.logo && typeof mf.logo === "string" && !/^https?:\/\//i.test(mf.logo)) {
          const logoAbs = path.resolve(pluginDir, mf.logo);
          if (!fs.existsSync(logoAbs)) {
            pushErr(mfRel, "MISSING_LOGO_FILE", `Declared logo "${mf.logo}" does not exist.`);
          }
        }
        if (Array.isArray(mf.suggestedPrompts) && mf.suggestedPrompts.length > LIMITS.MAX_SUGGESTED_PROMPTS) {
          pushWarn(mfRel, "TOO_MANY_PROMPTS", `suggestedPrompts exceeds max ${LIMITS.MAX_SUGGESTED_PROMPTS}.`);
        }
        for (const k of Object.keys(mf)) {
          if (FORBIDDEN_MANIFEST_KEYS.has(k)) {
            pushErr(mfRel, "FORBIDDEN_MANIFEST_KEY", `Forbidden key "${k}" in plugin.json fails --strict.`);
          } else if (!ALLOWED_MANIFEST_KEYS.has(k)) {
            pushWarn(mfRel, "UNKNOWN_MANIFEST_KEY", `Unknown key "${k}" in plugin.json.`);
          }
        }
      } catch (err) {
        pushErr(mfRel, "INVALID_STRICT_JSON", err.message);
      }
    }
  }

  const agentsDir = path.join(pluginDir, "agents");
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name.endsWith(".toml")) {
        pushErr(`agents/${entry.name}`, "LEGACY_TOML_AGENT", "agents/*.toml is silently ignored in agy 1.5.18.");
        continue;
      }
      if (entry.name === "agent.json") {
        pushWarn(`agents/${entry.name}`, "INTERNAL_AGENT_JSON", "agent.json is internal-only and not loaded.");
        continue;
      }
      let mdPath = null;
      let relPath = null;
      if (entry.isFile() && entry.name.endsWith(".md")) {
        mdPath = path.join(agentsDir, entry.name);
        relPath = `agents/${entry.name}`;
      } else if (entry.isDirectory() && fs.existsSync(path.join(agentsDir, entry.name, "agent.md"))) {
        mdPath = path.join(agentsDir, entry.name, "agent.md");
        relPath = `agents/${entry.name}/agent.md`;
      }
      if (!mdPath) continue;

      const parsed = splitFrontmatter(readTextUtf8(mdPath));
      if (!parsed.hasFrontmatter) {
        pushErr(relPath, "AGENT_NO_FRONTMATTER", "Agent file missing YAML frontmatter.");
        continue;
      }
      const d = parsed.data;
      if (!d.name || !KEBAB_RE.test(String(d.name))) {
        pushErr(relPath, "AGENT_INVALID_NAME", `Invalid agent name "${d.name}".`);
      } else if (RESERVED_AGENT_NAMES.has(String(d.name))) {
        pushErr(relPath, "AGENT_RESERVED_NAME", `Agent name "${d.name}" collides with built-in Antigravity agent.`);
      }
      if (d.model !== undefined && !VALID_MODEL_TIERS.has(String(d.model))) {
        pushErr(relPath, "AGENT_INVALID_MODEL", `Invalid model "${d.model}"; must be one of inherit|flash_lite|flash|pro.`);
      } else if (d.model === "pro") {
        pushWarn(relPath, "AGENT_PRO_DOWNGRADE_TRAP", 'model: "pro" pins Helium xhigh / Hydrogen instead of inheriting the active session model; prefer "inherit".');
      }
      if (d.commandExecutionPolicy !== undefined && !VALID_EXEC_POLICIES.has(String(d.commandExecutionPolicy))) {
        pushErr(relPath, "AGENT_INVALID_EXEC_POLICY", `Invalid commandExecutionPolicy "${d.commandExecutionPolicy}".`);
      }
      if (d.tools !== undefined) {
        if (!Array.isArray(d.tools)) {
          pushErr(relPath, "AGENT_CSV_TOOLS", "Agent tools: must be a YAML list ([]string), never a CSV string.");
        } else {
          for (const t of d.tools) {
            const name = String(t);
            if (name in FORBIDDEN_AGENT_TOOLS) {
              pushErr(relPath, "AGENT_FORBIDDEN_TOOL", `Forbidden agent tool "${name}": ${FORBIDDEN_AGENT_TOOLS[name]}`);
            } else if (!NATIVE_AGENT_TOOLS.has(name)) {
              pushErr(relPath, "AGENT_UNKNOWN_TOOL", `Unknown agent tool "${name}" crashes subagent startup in agy 1.5.18.`);
            }
          }
        }
      }
      if (d.mcpServers !== undefined) {
        if (!Array.isArray(d.mcpServers) || d.mcpServers.some((x) => !x || typeof x !== "object")) {
          pushErr(relPath, "AGENT_INVALID_MCPSERVERS", "Agent mcpServers must be a YAML list of objects ([]object).");
        }
      }
      if (d.contextProviders !== undefined) {
        if (!Array.isArray(d.contextProviders)) {
          pushErr(
            relPath,
            "AGENT_INVALID_CONTEXT_PROVIDERS",
            "Agent contextProviders must be a YAML list.",
          );
        } else if (d.mainAgent === false) {
          pushWarn(
            relPath,
            "AGENT_CONTEXT_PROVIDERS_ROOT_ONLY",
            `contextProviders in ${relPath} only runs on root/main agents (mainAgent: true); ignored when mainAgent: false.`,
          );
        }
      }
      if (STALE_CLAUDE_SKILL_PATH_RE.test(parsed.body)) {
        pushWarn(
          relPath,
          "AGENT_STALE_CLAUDE_PATH",
          `Agent "${d.name || relPath}" still references a Claude skill path (~/.claude/skills/, \${CLAUDE_SKILL_DIR}, or \${CLAUDE_PLUGIN_ROOT}).`,
        );
      }
    }
  }

  const rulesDir = path.join(pluginDir, "rules");
  let alwaysOnTokens = 0;
  if (fs.existsSync(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      if (entry.name.toUpperCase() === "README.MD") continue;
      const full = path.join(rulesDir, entry.name);
      const rel = `rules/${entry.name}`;
      const raw = readTextUtf8(full);
      const parsed = splitFrontmatter(raw);
      const bodyBytes = Buffer.byteLength(parsed.body, "utf8");
      if (bodyBytes > LIMITS.MAX_FILE_BYTES) {
        pushErr(rel, "RULE_EXCEEDS_24KB", `Rule body (${bodyBytes} B) exceeds 24,000 B cap.`);
      }

      const isUpperAgentsOrGemini = entry.name === "AGENTS.md" || entry.name === "GEMINI.md";
      if (!parsed.hasFrontmatter) {
        if (!isUpperAgentsOrGemini) {
          pushErr(rel, "RULE_MISSING_TRIGGER", `Rule "${rel}" lacks frontmatter trigger: (only uppercase rules/AGENTS.md or rules/GEMINI.md may omit frontmatter).`);
        } else {
          alwaysOnTokens += estimateTokens(parsed.body);
        }
        continue;
      }

      const trig = parsed.data.trigger;
      if (!VALID_RULE_TRIGGERS.has(String(trig))) {
        pushErr(rel, "RULE_INVALID_TRIGGER", `Invalid trigger "${trig}" in ${rel}.`);
      }
      if (trig === "always_on") {
        alwaysOnTokens += estimateTokens(parsed.body);
      }
      if (trig === "model_decision" && (!parsed.data.description || !String(parsed.data.description).trim())) {
        pushErr(rel, "RULE_MODEL_DECISION_NO_DESC", `model_decision rule ${rel} requires a non-empty description:.`);
      }
      const globs = parsed.data.globs ?? parsed.data.glob;
      if (trig === "glob" && (!globs || (typeof globs === "string" && !globs.trim()))) {
        pushErr(rel, "RULE_GLOB_MISSING_PATTERN", `glob rule ${rel} requires a non-empty globs: string.`);
      }
      if (globs !== undefined) {
        if (Array.isArray(globs)) {
          pushErr(rel, "RULE_GLOBS_ARRAY", `globs in ${rel} must be a quoted comma-separated string, not a YAML array.`);
        } else if (typeof globs === "string" && /\{[^}]*,[^}]*\}/.test(globs)) {
          pushErr(rel, "RULE_GLOB_BRACES", `globs "${globs}" in ${rel} uses {a,b} braces which silently break Antigravity comma-splitting.`);
        }
      }
    }
  }
  if (alwaysOnTokens > LIMITS.MAX_ALWAYS_ON_TOKENS) {
    pushErr("rules/", "RULES_BUDGET_EXCEEDED", `Aggregate always_on rules (${alwaysOnTokens} tokens) exceed 20,000-token budget (#1254 drops overflow!).`);
  } else if (alwaysOnTokens > LIMITS.SAFE_ALWAYS_ON_TOKENS) {
    pushWarn("rules/", "RULES_BUDGET_HIGH", `Aggregate always_on rules (${alwaysOnTokens} tokens) exceed safe threshold ${LIMITS.SAFE_ALWAYS_ON_TOKENS}.`);
  }

  const skillsDir = path.join(pluginDir, "skills");
  const skillStats = lintSkillsDirectory(skillsDir, {
    relPrefix: "skills",
    pushErr,
    pushWarn,
    skillProvenanceMap,
    hasStagingManifest,
    catalogTargetBasePath,
  });

  const hooksPath = path.join(pluginDir, "hooks.json");
  if (fs.existsSync(hooksPath)) {
    try {
      const hooks = parseStrictJson(fs.readFileSync(hooksPath, "utf8"), "hooks.json");
      for (const [groupKey, groupVal] of Object.entries(hooks)) {
        if (KNOWN_HOOK_EVENTS.includes(groupKey)) {
          pushErr("hooks.json", "HOOK_EVENT_AT_ROOT", `Event "${groupKey}" placed at root instead of inside a named hook group.`);
          continue;
        }
        if (!groupVal || typeof groupVal !== "object") continue;
        for (const [evKey, evVal] of Object.entries(groupVal)) {
          if (evKey === "enabled") continue;
          if (!KNOWN_HOOK_EVENTS.includes(evKey)) {
            pushErr("hooks.json", "HOOK_UNKNOWN_EVENT", `Unknown hook event "${evKey}" in group "${groupKey}".`);
            continue;
          }
          const isGrouped = GROUPED_HOOK_EVENTS.has(evKey);
          if (!Array.isArray(evVal)) {
            pushErr("hooks.json", "HOOK_INVALID_SHAPE", `Event "${evKey}" must be an array.`);
            continue;
          }
          const handlers = [];
          for (const item of evVal) {
            if (isGrouped) {
              if (!item || !Array.isArray(item.hooks)) {
                pushErr("hooks.json", "HOOK_EXPECTED_MATCHER_GROUP", `Grouped event "${evKey}" expects [{matcher, hooks}].`);
              } else {
                if (typeof item.matcher === "string" && item.matcher !== "" && item.matcher !== "*") {
                  try {
                    new RegExp(item.matcher);
                  } catch (reErr) {
                    pushErr("hooks.json", "HOOK_INVALID_MATCHER_REGEX", `Invalid matcher regex "${item.matcher}": ${reErr.message}`);
                  }
                }
                handlers.push(...item.hooks);
              }
            } else {
              if (item && Array.isArray(item.hooks)) {
                pushErr("hooks.json", "HOOK_EXPECTED_FLAT_ARRAY", `Flat event "${evKey}" must NOT wrap handlers in {matcher, hooks}.`);
              } else {
                handlers.push(item);
              }
            }
          }
          for (const h of handlers) {
            if (!h || typeof h !== "object") continue;
            if (h.type === "prompt") {
              pushErr("hooks.json", "HOOK_PROMPT_CRASHES", 'type: "prompt" is unsupported (crashes agy 1.5.17–1.5.24; fails open with warning in 1.5.25+).');
            } else if (h.type !== "command") {
              pushErr("hooks.json", "HOOK_INVALID_TYPE", `Unsupported hook type "${h.type}".`);
            }
            if (typeof h.command === "string") {
              if (/\$\{?PLUGIN_ROOT\}?|\$PLUGIN_ROOT/.test(h.command)) {
                pushErr("hooks.json", "HOOK_PLUGIN_ROOT_VAR", `Hook command must not reference PLUGIN_ROOT ("${h.command}"); use relative ./scripts/...`);
              }
              const sm = h.command.match(/(?:\.\/)?((?:\.agents\/)?scripts\/[A-Za-z0-9_./-]+\.(?:mjs|js|cjs|sh|py))/);
              if (sm) {
                const scriptAbs = path.join(pluginDir, sm[1]);
                if (!fs.existsSync(scriptAbs)) {
                  pushErr(sm[1], "HOOK_SCRIPT_MISSING", `Hook command references missing script "${sm[1]}" (cwd = dirname(hooks.json)).`);
                } else {
                  const src = readTextUtf8(scriptAbs);
                  if (/["']toolCall["']\s*:/.test(src) && /injectSteps/.test(src)) {
                    pushErr(sm[1], "HOOK_TOOLCALL_INJECT_CRASH", "injectSteps[].toolCall crashes turn with exit code 3 in agy 1.5.17–1.5.18.");
                  }
                  if (/\bephemeralMessage\b/.test(src)) {
                    pushWarn(sm[1], "HOOK_DEPRECATED_EPHEMERAL_MSG", "ephemeralMessage is deprecated in agy 1.5.17+; use systemMessage.");
                  }
                  if (/\bexit\s+2\b|process\.exit\(\s*2\s*\)|sys\.exit\(\s*2\s*\)/.test(src)) {
                    pushErr(sm[1], "HOOK_CLAUDE_EXIT_2", "Unported Claude exit-code-2 blocking detected; Antigravity fails open on non-zero exit (use exit 0 + JSON decision).");
                  }
                  if (evKey === "Stop") {
                    if (/["']model_stop["']/.test(src)) {
                      pushErr(sm[1], "HOOK_STOP_LOWERCASE_REASON", 'Stop hook checks "model_stop" instead of protobuf "NO_TOOL_CALL".');
                    }
                    const emitsContinue = /["']continue["']/.test(src);
                    if (emitsContinue && !/(?:isStopContinuation|executionNum)/.test(src)) {
                      pushErr(sm[1], "HOOK_STOP_MISSING_LOOP_GUARD", "Stop hook emitting continue is missing continuationActive || executionNum > 0 loop guard (#1923).");
                    }
                  }
                }
              }
            }
          }
        }
      }
    } catch (err) {
      pushErr("hooks.json", "INVALID_STRICT_JSON", err.message);
    }
  }

  const mcpPath = path.join(pluginDir, "mcp_config.json");
  if (fs.existsSync(mcpPath)) {
    try {
      const mcp = parseJsonc(readTextUtf8(mcpPath), "mcp_config.json");
      if (mcp.variables !== undefined) {
        pushErr("mcp_config.json", "MCP_ROOT_VARIABLES", "variables[] must be declared per-server inside mcpServers.<name>, never at root.");
      }
      const servers = mcp.mcpServers && typeof mcp.mcpServers === "object" ? mcp.mcpServers : {};
      let hasSecretSurface = false;
      for (const [sName, sCfg] of Object.entries(servers)) {
        if (!isWorkspaceAgentsDir) {
          const prefix = `mcp_${detectedPluginName}_${sName}_`;
          if (!MCP_PREFIX_CHARSET_RE.test(prefix)) {
            pushErr(
              "mcp_config.json",
              "MCP_PREFIX_INVALID_CHARSET",
              `MCP server "${sName}" prefix "${prefix}" contains characters outside [A-Za-z0-9_-] (agy 1.5.25+ drops all its tools).`,
            );
          } else if (prefix.length >= LIMITS.MCP_PREFIX_MAX_LEN) {
            pushErr(
              "mcp_config.json",
              "MCP_PREFIX_EXCEEDS_64",
              `MCP server "${sName}" prefix "${prefix}" is ${prefix.length} chars (>= 64; 0 chars remain for tool names).`,
            );
          } else if (prefix.length > LIMITS.MCP_PREFIX_WARN_LEN) {
            pushWarn(
              "mcp_config.json",
              "MCP_PREFIX_EXCEEDS_32",
              `MCP server "${sName}" prefix "${prefix}" is ${prefix.length} chars (> 32; fails agy plugin validate --strict).`,
            );
          }
        }
        if (!sCfg || typeof sCfg !== "object") continue;
        if (
          (sCfg.headers && Object.keys(sCfg.headers).length > 0) ||
          (sCfg.env && Object.keys(sCfg.env).length > 0)
        ) {
          hasSecretSurface = true;
        }
        if ("type" in sCfg) {
          pushErr("mcp_config.json", "MCP_FORBIDDEN_TYPE", `MCP "${sName}" has forbidden Claude key "type".`);
        }
        if ("httpUrl" in sCfg) {
          pushErr("mcp_config.json", "MCP_FORBIDDEN_HTTPURL", `MCP "${sName}" uses forbidden "httpUrl"; use primary "url".`);
        }
        const url = sCfg.url || sCfg.serverUrl;
        if (typeof url === "string" && /\/sse(?:\?|$)/i.test(url)) {
          pushErr("mcp_config.json", "MCP_LEGACY_SSE", `MCP "${sName}" uses unsupported /sse endpoint; use Streamable HTTP or wrap with mcp-remote.`);
        }
        if (typeof sCfg.command === "string" && /\$\{?PLUGIN_ROOT\}?/.test(sCfg.command)) {
          pushErr("mcp_config.json", "MCP_PLUGIN_ROOT_IN_COMMAND", `MCP "${sName}" uses \${PLUGIN_ROOT} in "command" (never expanded); move to "args".`);
        }
        if (sCfg.env && typeof sCfg.env === "object") {
          if ("PLUGIN_ROOT" in sCfg.env || "PLUGIN_DATA" in sCfg.env) {
            pushErr("mcp_config.json", "MCP_RESERVED_ENV_KEY", `MCP "${sName}" must not declare PLUGIN_ROOT/PLUGIN_DATA inside env.`);
          }
        }
        const serialized = JSON.stringify(sCfg);
        if (/\$\{env:[^}]+\}/.test(serialized)) {
          pushErr("mcp_config.json", "MCP_CLAUDE_ENV_SYNTAX", `MCP "${sName}" contains \${env:...} which Antigravity never expands; use variables[].`);
        }
        if (sCfg.tools && typeof sCfg.tools === "object") {
          for (const [tName, tCfg] of Object.entries(sCfg.tools)) {
            if (tCfg && typeof tCfg === "object" && typeof tCfg.background === "boolean") {
              pushErr("mcp_config.json", "MCP_BACKGROUND_BOOL", `MCP "${sName}" tool "${tName}" uses boolean background; must be string "off"|"always".`);
            }
          }
        }
      }
      if (process.platform !== "win32" && hasSecretSurface) {
        try {
          const mode = fs.statSync(mcpPath).mode & 0o777;
          if ((mode & 0o077) !== 0) {
            pushWarn(
              "mcp_config.json",
              "MCP_PERMISSIONS_TOO_OPEN",
              `mcp_config.json has mode 0${mode.toString(8)} with headers/env configured; restrict to 0600 (agy 1.5.29+).`,
            );
          }
        } catch {
          // Ignore stat failures.
        }
      }
    } catch (err) {
      pushErr("mcp_config.json", "INVALID_MCP_JSON", err.message);
    }
  }

  const authPath = path.join(pluginDir, "auth.json");
  if (fs.existsSync(authPath)) {
    try {
      const auth = parseStrictJson(fs.readFileSync(authPath, "utf8"), "auth.json");
      if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
        pushErr("auth.json", "INVALID_AUTH_JSON", "auth.json must be a JSON object.");
      } else {
        for (const rootKey of Object.keys(auth)) {
          if (rootKey !== "providers") {
            pushErr(
              "auth.json",
              "AUTH_UNKNOWN_KEY",
              `Unknown top-level field "${rootKey}" in auth.json (agy 1.6.4 rejects the whole file on unknown keys).`,
            );
          }
        }
        const providers = auth.providers;
        if (!providers || typeof providers !== "object" || Array.isArray(providers) || Object.keys(providers).length === 0) {
          pushErr("auth.json", "AUTH_MISSING_PROVIDERS", "auth.json must declare a non-empty top-level providers object.");
        } else {
          for (const [pid, pcfg] of Object.entries(providers)) {
            if (!pcfg || typeof pcfg !== "object" || Array.isArray(pcfg)) continue;
            for (const pk of Object.keys(pcfg)) {
              if (!ALLOWED_AUTH_PROVIDER_KEYS.has(pk)) {
                pushErr(
                  "auth.json",
                  "AUTH_UNKNOWN_PROVIDER_KEY",
                  `auth.json provider "${pid}" has unknown field "${pk}" (agy 1.6.4 rejects the whole file).`,
                );
              }
            }
            if (!VALID_AUTH_TYPES.has(pcfg.type)) {
              pushErr(
                "auth.json",
                "AUTH_INVALID_TYPE",
                `auth.json provider "${pid}" has invalid type "${pcfg.type}" (must be "oauth2" or "api_key").`,
              );
            }
            if (pcfg.delivery !== undefined && !VALID_AUTH_DELIVERIES.has(String(pcfg.delivery))) {
              pushErr(
                "auth.json",
                "AUTH_INVALID_DELIVERY",
                `auth.json provider "${pid}" has invalid delivery "${pcfg.delivery}" (must be "" or "env").`,
              );
            }
            if (pcfg.optional === true && pcfg.type !== "api_key") {
              pushErr(
                "auth.json",
                "AUTH_OPTIONAL_ONLY_API_KEY",
                `auth.json provider "${pid}" sets optional: true, which is only valid for type "api_key".`,
              );
            }
            if (pcfg.additionalAllowedUnauthenticatedHTTPHosts !== undefined) {
              const hosts = pcfg.additionalAllowedUnauthenticatedHTTPHosts;
              if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !h.trim())) {
                pushErr(
                  "auth.json",
                  "AUTH_INVALID_UNAUTH_HOSTS",
                  `auth.json provider "${pid}" additionalAllowedUnauthenticatedHTTPHosts must be a non-empty string[].`,
                );
              }
            }
            if (pcfg.type === "oauth2" && pcfg.oauth2 && typeof pcfg.oauth2 === "object") {
              for (const urlField of ["authorizeUrl", "tokenUrl"]) {
                const rawUrl = pcfg.oauth2[urlField];
                if (typeof rawUrl === "string" && rawUrl.trim() && !/^https:\/\//i.test(rawUrl.trim())) {
                  pushErr(
                    "auth.json",
                    "AUTH_INSECURE_OAUTH_URL",
                    `auth.json provider "${pid}" oauth2.${urlField} must use https://.`,
                  );
                }
              }
            }
          }
        }
      }
    } catch (err) {
      pushErr("auth.json", "INVALID_AUTH_JSON", err.message);
    }
  }

  const themesDir = path.join(pluginDir, "themes");
  if (!isWorkspaceAgentsDir && fs.existsSync(themesDir) && fs.statSync(themesDir).isDirectory()) {
    const themeEntries = fs.readdirSync(themesDir, { withFileTypes: true });
    let themeCount = 0;
    for (const ent of themeEntries) {
      if (ent.name === ".DS_Store" || ent.name.startsWith(".")) continue;
      const full = path.join(themesDir, ent.name);
      const rel = `themes/${ent.name}`;
      if (ent.isDirectory()) {
        pushWarn(rel, "THEME_NESTED_DIR", "themes/ is scanned flat (1 level); subdirectories are never loaded.");
        continue;
      }
      if (!ent.name.toLowerCase().endsWith(".json")) {
        pushWarn(rel, "THEME_NON_JSON", "Non-.json file in themes/ is never loaded.");
        continue;
      }
      themeCount += 1;
      const sz = fs.statSync(full).size;
      if (sz > 65_536) {
        pushErr(rel, "THEME_EXCEEDS_64KB", `Theme file (${sz} B) exceeds 65,536 B limit.`);
        continue;
      }
      try {
        const parsed = parseJsonc(readTextUtf8(full), rel);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          pushErr(rel, "THEME_INVALID_JSON", "Theme file must be a JSON object.");
        }
      } catch (err) {
        pushErr(rel, "THEME_INVALID_JSON", err.message);
      }
    }
    if (themeCount > 32) {
      pushWarn("themes/", "THEME_COUNT_EXCEEDS_32", `Found ${themeCount} theme files; Antigravity loads at most 32.`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    skillStats,
  };
}
