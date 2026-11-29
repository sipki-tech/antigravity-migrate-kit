// MCP converter: ~/.claude.json (global + projects[*]) & .mcp.json
// -> Antigravity mcp_config.json with exact-token/package/URL/env dedupe,
// pre-SSE secret redaction into variables[], primary "url", /sse -> mcp-remote wrap,
// extension-aware PLUGIN_ROOT relocation, and boolean background fix.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { BUILTIN_MCP_COMMANDS } from "../../constants.mjs";
import { extractSecretsFromMcpServer } from "../../security/secrets.mjs";

const GENERIC_MCP_TOKENS = new Set(["mcp", "server", "client", "plugin", "tool", "tools"]);

function nameTokens(name) {
  return new Set(
    String(name || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !GENERIC_MCP_TOKENS.has(t)),
  );
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function normalizeUrlHostPath(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    const u = new URL(rawUrl);
    return `${u.hostname}${u.pathname}`.toLowerCase().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function findExistingMcpMatch(name, cfg, existingMcps = [], dedupeMode = "auto") {
  if (dedupeMode === "off" || !existingMcps.length) return null;

  const lower = name.toLowerCase();
  for (const ex of existingMcps) {
    if (ex.name.toLowerCase() === lower) {
      return { matchedWith: ex.name, reason: "exact-name" };
    }
  }
  if (dedupeMode === "name-only") return null;

  const candTokens = nameTokens(name);
  const candUrl = normalizeUrlHostPath(cfg?.url || cfg?.httpUrl || cfg?.serverUrl);
  const candPkg = Array.isArray(cfg?.args)
    ? cfg.args.find((a) => typeof a === "string" && !a.startsWith("-") && a.length > 2) || null
    : null;
  const candEnvKeys = new Set(cfg?.env && typeof cfg.env === "object" ? Object.keys(cfg.env) : []);

  for (const ex of existingMcps) {
    if (candUrl && ex.urlHostPath && candUrl === ex.urlHostPath) {
      return { matchedWith: ex.name, reason: "same-url" };
    }
    if (candPkg && ex.argsPkg && candPkg === ex.argsPkg) {
      return { matchedWith: ex.name, reason: "same-package" };
    }

    const exTokens = nameTokens(ex.name);
    // Exact normalized token-set equality (e.g. acme-gitlab-mcp <-> mcp-acme-gitlab),
    // never risky single-token subset matching (so github-enterprise won't match github).
    if (candTokens.size > 0 && setsEqual(candTokens, exTokens)) {
      return { matchedWith: ex.name, reason: "exact-name-tokens" };
    }

    // Corroborated env-key overlap (>=2 identical env keys, e.g., JIRA_URL + CONFLUENCE_URL).
    if (candEnvKeys.size >= 2 && Array.isArray(ex.envKeys) && ex.envKeys.length >= 2) {
      const overlap = ex.envKeys.filter((k) => candEnvKeys.has(k));
      if (overlap.length >= 2) {
        return { matchedWith: ex.name, reason: "same-env-signature" };
      }
    }
  }
  return null;
}

function binaryExistsOnPath(bin) {
  if (!bin) return false;
  if (path.isAbsolute(bin)) {
    const res = spawnSync("test", ["-x", bin]);
    return res.status === 0;
  }
  const res = spawnSync("which", [bin], { encoding: "utf8" });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function inferRuntimeForScript(scriptPath) {
  const ext = path.extname(String(scriptPath || "")).toLowerCase();
  if (ext === ".py") return "python3";
  if (ext === ".sh") return "sh";
  if (ext === ".mjs" || ext === ".js" || ext === ".cjs") return "node";
  return null;
}

export function convertSingleMcpServer(
  name,
  rawCfg,
  { enableLocalBins = false, sourceLabel = "~/.claude.json" } = {},
) {
  const warnings = [];
  const cfg = structuredClone(rawCfg || {});
  const rawType = String(cfg.type || "").toLowerCase();

  // Normalize legacy serverUrl / httpUrl -> primary "url" BEFORE secret redaction and /sse detection!
  if (cfg.httpUrl && !cfg.url) {
    cfg.url = cfg.httpUrl;
    warnings.push({
      code: "MCP_HTTPURL_RENAMED",
      server: name,
      message: `Renamed forbidden "httpUrl" to primary "url" on MCP server "${name}".`,
    });
  }
  if (cfg.serverUrl && !cfg.url) {
    cfg.url = cfg.serverUrl;
  }
  delete cfg.httpUrl;
  delete cfg.serverUrl;
  delete cfg.type;

  // Reject WebSocket MCP servers (unsupported in Antigravity).
  if (rawType === "ws" || (typeof cfg.url === "string" && /^wss?:\/\//i.test(cfg.url))) {
    return {
      supported: false,
      reason: "UNSUPPORTED_WEBSOCKET_MCP",
      name,
      sourceLabel,
      warnings,
    };
  }

  // Fix ${CLAUDE_PLUGIN_ROOT} / ${PLUGIN_ROOT} inside command -> move to args with extension-aware runtime!
  if (typeof cfg.command === "string" && /\$\{?(?:CLAUDE_)?PLUGIN_ROOT\}?/.test(cfg.command)) {
    const normalizedScript = cfg.command.replace(/\$\{?CLAUDE_PLUGIN_ROOT\}?/g, "${PLUGIN_ROOT}");
    const inferred = inferRuntimeForScript(normalizedScript);
    if (inferred) {
      cfg.command = inferred;
      cfg.args = [normalizedScript, ...(Array.isArray(cfg.args) ? cfg.args : [])];
    } else {
      cfg.command = "sh";
      cfg.args = ["-c", `"${normalizedScript}" "$@"`, "--", ...(Array.isArray(cfg.args) ? cfg.args : [])];
    }
    warnings.push({
      code: "MCP_PLUGIN_ROOT_MOVED_FROM_COMMAND",
      server: name,
      message: `Moved \${PLUGIN_ROOT} out of "command" into "args" (${cfg.command}) on MCP server "${name}".`,
    });
  }

  // Rewrite ${CLAUDE_PLUGIN_ROOT} in args/cwd.
  if (Array.isArray(cfg.args)) {
    cfg.args = cfg.args.map((a) =>
      typeof a === "string"
        ? a
            .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "${PLUGIN_ROOT}")
            .replace(/\$\{CLAUDE_PLUGIN_DATA\}/g, "${PLUGIN_DATA}")
        : a,
    );
  }
  if (typeof cfg.cwd === "string") {
    cfg.cwd = cfg.cwd
      .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "${PLUGIN_ROOT}")
      .replace(/\$\{CLAUDE_PLUGIN_DATA\}/g, "${PLUGIN_DATA}");
  }

  // Fix boolean tools.<name>.background -> string "off" | "always".
  if (cfg.tools && typeof cfg.tools === "object") {
    for (const [toolName, toolCfg] of Object.entries(cfg.tools)) {
      if (toolCfg && typeof toolCfg === "object" && typeof toolCfg.background === "boolean") {
        toolCfg.background = toolCfg.background ? "always" : "off";
        warnings.push({
          code: "MCP_BACKGROUND_BOOL_FIXED",
          server: name,
          message: `Converted boolean tools.${toolName}.background to "${toolCfg.background}" on "${name}".`,
        });
      }
    }
  }

  // CRITICAL: Redact ALL literal secrets (url, headers, env, oauth, args) BEFORE /sse wrapping!
  const { sanitizedCfg, variables, redactedLocations } = extractSecretsFromMcpServer(name, cfg);

  // Now wrap legacy HTTP+SSE (/sse) with sanitized URL and convert sanitized headers into --header args!
  if (
    typeof sanitizedCfg.url === "string" &&
    (rawType === "sse" || /\/sse(?:\?|$)/i.test(sanitizedCfg.url))
  ) {
    const sseUrl = sanitizedCfg.url;
    warnings.push({
      code: "MCP_SSE_WRAPPED_MCP_REMOTE",
      server: name,
      message: `Legacy /sse endpoint on "${name}" wrapped with stdio "npx -y mcp-remote" (secrets already redacted into variables[]).`,
    });
    const remoteArgs = ["-y", "mcp-remote", sseUrl];
    if (sanitizedCfg.headers && typeof sanitizedCfg.headers === "object") {
      for (const [hk, hv] of Object.entries(sanitizedCfg.headers)) {
        remoteArgs.push("--header", `${hk}: ${hv}`);
      }
      delete sanitizedCfg.headers;
    }
    delete sanitizedCfg.url;
    sanitizedCfg.command = "npx";
    sanitizedCfg.args = remoteArgs;
  }

  // Handle non-node/npx Stdio binaries.
  if (typeof sanitizedCfg.command === "string") {
    const binBase = path.basename(sanitizedCfg.command);
    if (!BUILTIN_MCP_COMMANDS.has(binBase)) {
      const localPresent = enableLocalBins && binaryExistsOnPath(sanitizedCfg.command);
      if (!localPresent) {
        sanitizedCfg.disabled = true;
        warnings.push({
          code: "MCP_NON_NODE_BIN_DISABLED",
          server: name,
          binary: binBase,
          message: `Stdio MCP "${name}" uses non-Node binary "${binBase}"; marked "disabled": true for portability.`,
        });
      }
    }
  }

  return {
    supported: true,
    name,
    sourceLabel,
    config: sanitizedCfg,
    variables,
    hasVariables: variables.length > 0,
    redactedLocations,
    warnings,
  };
}

export function convertClaudeMcps(
  discovery,
  {
    dedupeMode = "auto",
    includeHomeProjectMcps = true,
    enableLocalBins = false,
    mcpPluginName = "migrated-claude-mcp",
    extraMcps = [],
  } = {},
) {
  const secretFreeGlobal = {};
  const secretBearingGlobal = {};
  const projectMcps = [];
  const skippedDuplicates = [];
  const unsupported = [];
  const warnings = [];
  const variableChecklist = [];

  const existingMcps = discovery.antigravityTarget?.existingMcps || [];
  const seenGlobalNames = new Set();

  const processGlobalServer = (name, rawCfg, sourceLabel) => {
    if (seenGlobalNames.has(name)) return;
    const dup = findExistingMcpMatch(name, rawCfg, existingMcps, dedupeMode);
    if (dup) {
      skippedDuplicates.push({
        name,
        sourceLabel,
        matchedExisting: dup.matchedWith,
        reason: dup.reason,
      });
      return;
    }

    const res = convertSingleMcpServer(name, rawCfg, { enableLocalBins, sourceLabel });
    warnings.push(...res.warnings);
    if (!res.supported) {
      unsupported.push({ name, sourceLabel, reason: res.reason });
      return;
    }

    seenGlobalNames.add(name);
    if (res.hasVariables) {
      secretBearingGlobal[name] = res.config;
      for (const v of res.variables) {
        variableChecklist.push({
          server: name,
          targetPlugin: mcpPluginName,
          variable: v.name,
          title: v.title,
          sourceLabel,
          redactedFields: res.redactedLocations.filter((r) => r.varName === v.name).map((r) => r.field),
        });
      }
    } else {
      secretFreeGlobal[name] = res.config;
    }
  };

  const globalMap = discovery.claudeJsonSafe?.mcpServers || {};
  for (const [name, cfg] of Object.entries(globalMap)) {
    processGlobalServer(name, cfg, "~/.claude.json#mcpServers");
  }

  const projectsMap = discovery.claudeJsonSafe?.projects || {};
  for (const [projPath, projData] of Object.entries(projectsMap)) {
    const servers = projData?.mcpServers || {};
    const serverEntries = Object.entries(servers);
    if (serverEntries.length === 0) continue;

    const isHomeProj = path.resolve(projPath) === path.resolve(discovery.sourceHome);
    if (isHomeProj && includeHomeProjectMcps) {
      for (const [name, cfg] of serverEntries) {
        processGlobalServer(name, cfg, '~/.claude.json#projects["~"]');
      }
      continue;
    }

    const convertedServers = {};
    const projVars = [];
    for (const [name, cfg] of serverEntries) {
      const res = convertSingleMcpServer(name, cfg, {
        enableLocalBins,
        sourceLabel: `~/.claude.json#projects["${projPath}"]`,
      });
      warnings.push(...res.warnings);
      if (!res.supported) {
        unsupported.push({ name, sourceLabel: projPath, reason: res.reason });
        continue;
      }
      convertedServers[name] = res.config;
      projVars.push(...res.variables.map((v) => ({ server: name, variable: v.name })));
    }
    if (Object.keys(convertedServers).length > 0) {
      projectMcps.push({
        projectPath: projPath,
        isHomeProject: isHomeProj,
        mcpConfig: { mcpServers: convertedServers },
        variables: projVars,
      });
    }
  }

  let workspaceMcpConfig = null;
  if (discovery.projectMcpJson) {
    const rawServers = discovery.projectMcpJson.mcpServers || discovery.projectMcpJson;
    if (rawServers && typeof rawServers === "object") {
      const out = {};
      for (const [name, cfg] of Object.entries(rawServers)) {
        if (!cfg || typeof cfg !== "object") continue;
        const res = convertSingleMcpServer(name, cfg, {
          enableLocalBins,
          sourceLabel: ".mcp.json",
        });
        warnings.push(...res.warnings);
        if (res.supported) {
          out[name] = res.config;
          for (const v of res.variables) {
            variableChecklist.push({
              server: name,
              targetPlugin: ".agents/mcp_config.json (workspace env / plugin variables)",
              variable: v.name,
              title: v.title,
              sourceLabel: ".mcp.json",
              redactedFields: res.redactedLocations.filter((r) => r.varName === v.name).map((r) => r.field),
            });
          }
        }
      }
      if (Object.keys(out).length > 0) {
        workspaceMcpConfig = { mcpServers: out };
      }
    }
  }

  for (const extra of extraMcps) {
    processGlobalServer(extra.name, extra.config, extra.sourceLabel || "claude-plugin");
  }

  return {
    secretFreeGlobal,
    secretBearingGlobal,
    projectMcps,
    workspaceMcpConfig,
    skippedDuplicates,
    unsupported,
    warnings,
    variableChecklist,
  };
}
