// Permissions converter: Claude settings.json / settings.local.json permissions.{allow,ask,deny}
// -> Antigravity CLI ~/.gemini/antigravity-cli/settings.json + fail-open PreToolUse guard hook IR.

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasGlobChars(str) {
  return /[*?[\]{}!]/.test(str);
}

/**
 * Translates one Claude permission rule string into either a safe Antigravity CLI rule
 * or a PreToolUse guard specification.
 */
export function translatePermissionRule(
  rawRule,
  { bucket = "allow", teamShared = false, mcpServerNameMap = {} } = {},
) {
  const rule = String(rawRule || "").trim();
  if (!rule) return { kind: "ignore", original: rule };

  // Team-shared .claude/settings.json rules cannot live in local ~/.gemini/antigravity-cli/settings.json;
  // route them to a committable .agents/hooks.json PreToolUse guard!
  const forceHook = teamShared;

  // 1. MCP rules: mcp__<server>, mcp__<server>__*, mcp__<server>__<tool>
  if (rule.startsWith("mcp__") && rule.length > 5) {
    const rest = rule.slice(5);
    const sep = rest.indexOf("__");
    const srv = sep === -1 ? rest : rest.slice(0, sep);
    const tool = sep === -1 ? "*" : rest.slice(sep + 2) || "*";
    const mapped = mcpServerNameMap?.[srv] || null;
    const effectiveSrv = mapped ? `${mapped.targetPlugin}_${mapped.renamed}` : srv;
    const translated = `mcp(${effectiveSrv}/${tool})`;
    if (forceHook) {
      return {
        kind: "hook-guard",
        bucket,
        original: rule,
        matchType: "mcp",
        server: srv,
        renamedServer: mapped?.renamed || null,
        targetPlugin: mapped?.targetPlugin || null,
        tool,
      };
    }
    return { kind: "cli-setting", bucket, original: rule, translated };
  }

  // 2. Bash / PowerShell rules: Bash(git status *) vs Bash(npm run build)
  const bashMatch = rule.match(/^(?:Bash|PowerShell)\((.+)\)$/);
  if (bashMatch) {
    const inner = bashMatch[1].trim();
    const isPrefixWildcard = /\s+\*$/.test(inner) || /:\*$/.test(inner);
    if (isPrefixWildcard) {
      const prefix = inner.replace(/(?:\s+\*|:\*)$/, "").trim();
      if (!hasGlobChars(prefix)) {
        if (forceHook) {
          return { kind: "hook-guard", bucket, original: rule, matchType: "command-prefix", value: prefix };
        }
        return { kind: "cli-setting", bucket, original: rule, translated: `command(${prefix})` };
      }
    }
    if (!hasGlobChars(inner)) {
      // Exact command -> regex anchor so `npm run build` doesn't over-match `npm run build --watch`!
      const regexRule = `command(regex:^${escapeRegex(inner)}$)`;
      if (forceHook) {
        return { kind: "hook-guard", bucket, original: rule, matchType: "command-exact", value: inner };
      }
      return { kind: "cli-setting", bucket, original: rule, translated: regexRule };
    }
    return {
      kind: "hook-guard",
      bucket,
      original: rule,
      matchType: "command-glob",
      value: inner,
      reason: "Complex glob in Bash rule routed to PreToolUse guard.",
    };
  }

  // 3. Read / Edit / Write file rules
  const fileMatch = rule.match(/^(Read|Edit|Write)\((.+)\)$/);
  if (fileMatch) {
    const action = fileMatch[1] === "Read" ? "read_file" : "write_file";
    const rawTarget = fileMatch[2].trim();
    if (!hasGlobChars(rawTarget)) {
      const norm = rawTarget.replace(/^\.\//, "");
      if (forceHook) {
        return { kind: "hook-guard", bucket, original: rule, matchType: "file-prefix", action, value: norm };
      }
      return { kind: "cli-setting", bucket, original: rule, translated: `${action}(${norm})` };
    }
    return {
      kind: "hook-guard",
      bucket,
      original: rule,
      matchType: "file-glob",
      action,
      value: rawTarget,
      reason: "Antigravity settings.json does not support file globs or negations; enforced via PreToolUse hook.",
    };
  }

  // 4. WebFetch(domain:example.com) — flag subdomain widening!
  const webMatch = rule.match(/^WebFetch\(domain:([^)]+)\)$/i);
  if (webMatch) {
    const domain = webMatch[1].trim();
    if (bucket === "deny" || forceHook) {
      return {
        kind: "hook-guard",
        bucket,
        original: rule,
        matchType: "exact-domain",
        value: domain,
        reason: `read_url(${domain}) includes subdomains; routed to PreToolUse guard for exact host safety.`,
      };
    }
    return {
      kind: "cli-setting",
      bucket,
      original: rule,
      translated: `read_url(${domain})`,
      warning: `read_url(${domain}) matches all subdomains (*.${domain}) in Antigravity.`,
    };
  }

  // 5. Untranslatable Claude-only rules (Agent(...), Skill(...), WebSearch, etc.)
  return {
    kind: "untranslatable",
    bucket,
    original: rule,
    matchType: "untranslatable",
    reason: `No native Antigravity CLI settings.json or PreToolUse equivalent for "${rule}".`,
  };
}

export function convertClaudePermissions(discovery, { mcpServerNameMap = {} } = {}) {
  const cliSettingsPatch = { allow: [], ask: [], deny: [] };
  const globalHookGuards = [];
  const projectHookGuards = [];
  const untranslatableRules = [];
  const warnings = [];
  const nonSecretEnvVars = [];
  const nonPortableSettings = [];

  const processPermBlock = (perms, { teamShared, targetGuards, sourceLabel }) => {
    if (!perms || typeof perms !== "object") return;
    for (const bucket of ["deny", "ask", "allow"]) {
      const list = Array.isArray(perms[bucket]) ? perms[bucket] : [];
      for (const rawRule of list) {
        const res = translatePermissionRule(rawRule, { bucket, teamShared, mcpServerNameMap });
        if (res.warning) {
          warnings.push({ code: "PERMISSION_SEMANTIC_SHIFT", sourceLabel, rule: rawRule, message: res.warning });
        }
        if (res.kind === "cli-setting") {
          if (!cliSettingsPatch[bucket].includes(res.translated)) {
            cliSettingsPatch[bucket].push(res.translated);
          }
        } else if (res.kind === "hook-guard") {
          targetGuards.push({ ...res, sourceLabel });
        } else if (res.kind === "untranslatable") {
          untranslatableRules.push({ ...res, sourceLabel });
          if (bucket === "deny" || bucket === "ask") {
            warnings.push({
              code: "UNTRANSLATABLE_DENY_OR_ASK_PERMISSION",
              sourceLabel,
              rule: rawRule,
              message: `Security rule "${bucket}: ${rawRule}" cannot be auto-enforced in Antigravity; review manually.`,
            });
          }
        }
      }
    }
  };

  if (discovery.globalSettings?.portable) {
    const p = discovery.globalSettings.portable;
    processPermBlock(p.permissions, {
      teamShared: false,
      targetGuards: globalHookGuards,
      sourceLabel: "~/.claude/settings.json",
    });
    if (p.env && typeof p.env === "object") {
      for (const key of Object.keys(p.env)) {
        nonSecretEnvVars.push({ key, source: "~/.claude/settings.json" });
      }
    }
    for (const k of discovery.globalSettings.skippedKeys || []) {
      nonPortableSettings.push({ key: k, source: "~/.claude/settings.json" });
    }
  }

  if (discovery.globalLocalSettings?.portable?.permissions) {
    processPermBlock(discovery.globalLocalSettings.portable.permissions, {
      teamShared: false,
      targetGuards: globalHookGuards,
      sourceLabel: "~/.claude/settings.local.json",
    });
  }

  if (discovery.projectSettings?.portable?.permissions) {
    processPermBlock(discovery.projectSettings.portable.permissions, {
      teamShared: true,
      targetGuards: projectHookGuards,
      sourceLabel: ".claude/settings.json",
    });
  }

  if (discovery.projectLocalSettings?.portable?.permissions) {
    processPermBlock(discovery.projectLocalSettings.portable.permissions, {
      teamShared: false,
      targetGuards: projectHookGuards,
      sourceLabel: ".claude/settings.local.json",
    });
  }

  const hasCliPatch =
    cliSettingsPatch.allow.length > 0 ||
    cliSettingsPatch.ask.length > 0 ||
    cliSettingsPatch.deny.length > 0;

  return {
    hasCliPatch,
    cliSettingsPatch,
    globalHookGuards,
    projectHookGuards,
    untranslatableRules,
    nonSecretEnvVars,
    nonPortableSettings,
    warnings,
  };
}
