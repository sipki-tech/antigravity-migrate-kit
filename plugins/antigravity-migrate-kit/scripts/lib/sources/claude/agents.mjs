// Subagent converter: Claude agents/*.md -> Antigravity agents/<kebab>.md
// Enforces 19 native tools, zero grep_search, safe model tiers (no pro downgrade),
// safe disallowedTools subtraction, CSV skills support, and 6 reserved names guard.

import fs from "node:fs";
import path from "node:path";
import {
  CLAUDE_TOOL_MAP,
  NATIVE_AGENT_TOOLS,
  RESERVED_AGENT_NAMES,
  STALE_CLAUDE_SKILL_PATH_RE,
} from "../../constants.mjs";
import { readTextUtf8, slugifyKebab, statFollowingSymlink } from "../../fs-safe.mjs";
import { composeMarkdown, splitFrontmatter } from "../../parsers/frontmatter.mjs";
import { detectSemanticPortSignals } from "../../parsers/markdown.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";
import { rewriteClaudePathVars } from "./skills.mjs";

const CLAUDE_OMITTED_TOOLS_SAFE_DEFAULT = [
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "search_web",
  "update_steps",
];

function parseToolSpecList(rawTools) {
  if (rawTools === undefined || rawTools === null) return null;
  if (Array.isArray(rawTools)) {
    return rawTools.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof rawTools === "string") {
    const items = [];
    let cur = "";
    let depth = 0;
    for (const ch of rawTools) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      if (ch === "," && depth === 0) {
        if (cur.trim()) items.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(cur.trim());
    return items;
  }
  return [];
}

export function mapClaudeModelTier(rawModel, { sonnetTier = "inherit" } = {}) {
  if (!rawModel) return "inherit";
  const m = String(rawModel).trim().toLowerCase();
  if (m === "inherit" || m === "flash_lite" || m === "flash") return m;
  if (m === "pro") return "inherit"; // Avoid pro -> Helium xhigh/Hydrogen mismatch & strictWarnings failure!
  if (m.includes("haiku")) return "flash_lite";
  if (m.includes("sonnet")) return sonnetTier === "flash" ? "flash" : "inherit";
  return "inherit";
}

function mapPermissionMode(rawMode, toolsSet, needsSandbox) {
  const mode = String(rawMode || "").trim();
  const notes = [];
  let policy = needsSandbox ? "sandbox" : toolsSet.has("run_command") ? "auto" : "off";

  if (mode === "plan") {
    toolsSet.delete("write_file");
    toolsSet.delete("edit_file");
    policy = toolsSet.has("run_command") ? "sandbox" : "off";
    notes.push("Plan mode migrated: file write/edit tools removed and shell limited to read-only sandbox.");
  } else if (mode === "default") {
    policy = toolsSet.has("run_command") ? "auto" : "off";
  } else if (mode === "acceptEdits" || mode === "auto") {
    policy = toolsSet.has("run_command") ? "sandbox" : "off";
  } else if (mode === "dontAsk") {
    policy = toolsSet.has("run_command") ? "sandbox" : "off";
    notes.push("Claude `permissionMode: dontAsk` has no exact frontmatter equivalent; enforce via settings.json deny/allow.");
  } else if (mode === "bypassPermissions") {
    policy = toolsSet.has("run_command") ? "eager" : "off";
    notes.push("Claude `bypassPermissions` downgraded to `commandExecutionPolicy: eager` for safety.");
  }
  return { policy, notes };
}

function walkAgentFiles(dir, relPrefix = "", out = [], visitedDirs = new Set()) {
  if (!fs.existsSync(dir)) return out;
  const dirInfo = statFollowingSymlink(dir);
  if (!dirInfo || !dirInfo.stat.isDirectory()) return out;
  const dirKey = `${dirInfo.stat.dev}:${dirInfo.stat.ino}`;
  if (visitedDirs.has(dirKey)) return out;
  visitedDirs.add(dirKey);

  const entries = fs.readdirSync(dirInfo.realPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dirInfo.realPath, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const info = statFollowingSymlink(full);
    if (!info) continue;
    if (info.stat.isDirectory()) {
      walkAgentFiles(info.realPath, rel, out, visitedDirs);
    } else if (info.stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ full: info.realPath, rel });
    }
  }
  visitedDirs.delete(dirKey);
  return out;
}

export function convertSingleAgent({
  scope,
  sourcePath,
  rawName,
  data,
  body,
  sonnetTier = "inherit",
  skillRouteMap = null,
  skillRenameMap = {},
  skillsTarget = "standalone",
  pluginName = null,
  sourceHome = null,
}) {
  const notes = [];
  const findings = [];
  const rawToolsList = parseToolSpecList(data.tools);
  const disallowedList = parseToolSpecList(data.disallowedTools) || [];
  const hadCsvTools = typeof data.tools === "string";

  // Reference-counted tool origins so disallowing e.g. Grep does NOT strip run_command when Bash is allowed!
  const toolProviders = new Map();
  const addTool = (toolName, provider) => {
    if (!toolProviders.has(toolName)) toolProviders.set(toolName, new Set());
    toolProviders.get(toolName).add(provider);
  };

  const allowedSubagents = new Set();
  const mcpDependencies = new Set();
  let needsSandbox = false;
  let needsMcp = false;
  let adaptedWebFetch = false;
  let adaptedSearch = false;

  if (rawToolsList === null) {
    for (const t of CLAUDE_OMITTED_TOOLS_SAFE_DEFAULT) addTool(t, `default:${t}`);
    findings.push("OMITTED_TOOLS_EXPANDED");
  } else {
    for (const token of rawToolsList) {
      const agentCall = token.match(/^(?:Agent|Task)\(([^)]+)\)$/);
      if (agentCall) {
        addTool("invoke_subagent", token);
        for (const sub of agentCall[1].split(",").map((s) => slugifyKebab(s.trim())).filter(Boolean)) {
          allowedSubagents.add(sub);
        }
        continue;
      }

      if (token.startsWith("mcp__") && token.length > 5) {
        const rest = token.slice(5);
        const sep = rest.indexOf("__");
        const srv = sep === -1 ? rest : rest.slice(0, sep);
        addTool("call_mcp_tool", token);
        needsMcp = true;
        mcpDependencies.add(srv);
        findings.push(`MCP_WILDCARD_CONVERTED:${srv}`);
        continue;
      }

      const scopedMatch = token.match(/^([A-Za-z][A-Za-z0-9_-]*)\((.+)\)$/);
      if (scopedMatch) {
        const baseName = scopedMatch[1];
        const scopeSpec = scopedMatch[2].trim();
        const mappedScoped = CLAUDE_TOOL_MAP[baseName];
        if (mappedScoped) {
          for (const t of mappedScoped.tools) addTool(t, token);
          if (mappedScoped.needsSandbox) {
            needsSandbox = true;
            adaptedSearch = true;
          }
          if (mappedScoped.addsAgent) {
            allowedSubagents.add(mappedScoped.addsAgent);
            adaptedWebFetch = true;
          }
          findings.push(`SCOPED_TOOL_WIDENED:${baseName}`);
          notes.push(
            `Scoped Claude tool \`${token}\` mapped to native \`${mappedScoped.tools.join(", ")}\`; restrict usage to \`${scopeSpec}\`.`,
          );
          continue;
        }
      }

      if (NATIVE_AGENT_TOOLS.has(token)) {
        addTool(token, token);
        continue;
      }

      const disallowedScoped = token.match(/^([A-Za-z][A-Za-z0-9_-]*)\((.+)\)$/);
    if (disallowedScoped) {
      findings.push(`DISALLOWED_SCOPED_TOOL_NOTED:${disallowedScoped[1]}`);
      notes.push(
        `Original agent disallowed scoped tool \`${token}\`; enforce via PreToolUse guard or avoid matching operations.`,
      );
      continue;
    }

    const mapped = CLAUDE_TOOL_MAP[token];
      if (mapped) {
        for (const t of mapped.tools) addTool(t, token);
        if (mapped.needsSandbox) {
          needsSandbox = true;
          adaptedSearch = true;
        }
        if (mapped.addsAgent) {
          allowedSubagents.add(mapped.addsAgent);
          adaptedWebFetch = true;
        }
        if (mapped.kind === "unsupported") {
          findings.push(`UNSUPPORTED_TOOL:${token}`);
          notes.push(`Claude tool \`${token}\` has no direct Antigravity subagent tool.`);
        }
      } else {
        findings.push(`UNKNOWN_TOOL_DROPPED:${token}`);
      }
    }
  }

  // Apply disallowedTools subtraction safely without breaking sibling allowed tools.
  for (const token of disallowedList) {
    if (token.startsWith("mcp__")) {
      const rest = token.slice(5);
      const sep = rest.indexOf("__");
      const srv = sep === -1 ? rest : rest.slice(0, sep);
      const toolPart = sep === -1 ? "*" : rest.slice(sep + 2);
      if (toolPart === "*") {
        mcpDependencies.delete(srv);
        const mcpSet = toolProviders.get("call_mcp_tool");
        if (mcpSet) {
          for (const p of Array.from(mcpSet)) {
            if (p.startsWith(`mcp__${srv}`)) mcpSet.delete(p);
          }
          if (mcpSet.size === 0) {
            toolProviders.delete("call_mcp_tool");
            needsMcp = false;
          }
        }
      } else {
        notes.push(`Original agent disallowed MCP tool \`${token}\`; configure disabledTools on MCP server \`${srv}\`.`);
      }
      continue;
    }

    const disallowedScoped = token.match(/^([A-Za-z][A-Za-z0-9_-]*)\((.+)\)$/);
    if (disallowedScoped) {
      findings.push(`DISALLOWED_SCOPED_TOOL_NOTED:${disallowedScoped[1]}`);
      notes.push(
        `Original agent disallowed scoped tool \`${token}\`; enforce via PreToolUse guard or avoid matching operations.`,
      );
      continue;
    }

    const mapped = CLAUDE_TOOL_MAP[token];
    const targetTools = mapped ? mapped.tools : NATIVE_AGENT_TOOLS.has(token) ? [token] : [];
    for (const t of targetTools) {
      const providers = toolProviders.get(t);
      if (!providers) continue;
      providers.delete(token);
      providers.delete(`default:${t}`);
      if (providers.size === 0) {
        toolProviders.delete(t);
      } else {
        notes.push(`Disallowed \`${token}\`, but kept \`${t}\` because it is still required by: ${Array.from(providers).join(", ")}.`);
      }
    }
  }

  const toolsSet = new Set(toolProviders.keys());
  toolsSet.add("send_message");
  toolsSet.delete("grep_search");

  const { policy, notes: permNotes } = mapPermissionMode(
    data.permissionMode,
    toolsSet,
    needsSandbox,
  );
  notes.push(...permNotes);

  if (hadCsvTools) findings.push("CSV_TOOLS_CONVERTED");
  if (adaptedSearch) {
    findings.push("GREP_GLOB_TO_SANDBOX_SHELL");
    notes.push("File search (`Glob`/`Grep`) runs via `run_command` (`rg`/`fd`/`find`) inside `commandExecutionPolicy: sandbox` (never `grep_search`).");
  }
  if (adaptedWebFetch) {
    findings.push("WEBFETCH_ADAPTED");
    notes.push("`WebFetch` has no built-in subagent tool in `agy 1.6.x`; delegate URL reads to the `browser` subagent via `invoke_subagent` or use a configured fetch MCP.");
  }
  if (mcpDependencies.size > 0) {
    notes.push(
      `Requires MCP server(s): ${Array.from(mcpDependencies).join(", ")} (accessed via \`call_mcp_tool\` with \`inheritMcp: true\`).`,
    );
  }
  if (data.maxTurns) {
    findings.push("MAX_TURNS_TO_PROMPT");
    notes.push(`Keep tool loops bounded to approximately ${data.maxTurns} turns max.`);
  }
  if (data.isolation === "worktree") {
    findings.push("WORKTREE_TO_PROMPT");
    notes.push('Parent should invoke this subagent with `Workspace: "branch"` for isolated git worktree work.');
  }
  if (data.memory) {
    findings.push("AGENT_MEMORY_NOTED");
    notes.push(`Original Claude agent declared \`memory: ${data.memory}\`; persist durable learnings via workspace files or \`/learn\`.`);
  }

  let name = slugifyKebab(String(data.name || rawName).replace(/:/g, "-"));
  if (RESERVED_AGENT_NAMES.has(name)) {
    findings.push(`RESERVED_NAME_RENAMED:${name}`);
    name = `claude-${name}`;
  }

  const originalModel = data.model ? String(data.model) : null;
  const mappedModel = mapClaudeModelTier(originalModel, { sonnetTier });
  if (originalModel && originalModel !== mappedModel) {
    findings.push(`MODEL_TIER_MAPPED:${originalModel}->${mappedModel}`);
  }

  const fm = {
    name,
    description: String(data.description || `Migrated Claude Code subagent "${name}".`).trim(),
    subagent: true,
    mainAgent: false,
    model: mappedModel,
    inheritMcp: needsMcp,
    commandExecutionPolicy: policy,
    tools: Array.from(toolsSet),
  };

  if (allowedSubagents.size > 0) {
    fm.agents = Array.from(allowedSubagents);
  }

  const skillsList = parseToolSpecList(data.skills);
  if (skillsList && skillsList.length > 0) {
    fm.preloadSkills = skillsList.map((s) => {
      const kebab = slugifyKebab(s);
      return (skillRenameMap && skillRenameMap[kebab]) || kebab;
    });
    findings.push("SKILLS_TO_PRELOAD_SKILLS");
  }

  if (data.omitClaudeMd === true) {
    fm.inheritCustomizations = false;
  }

  const rewrittenBody = rewriteClaudePathVars(body || "", {
    isAgentBody: true,
    skillRouteMap,
    sourceHome,
    defaultLocation:
      scope === "project" ? "project" : skillsTarget === "plugin" ? "plugin" : "standalone",
    defaultPluginName: pluginName,
  });

  let finalBody = rewrittenBody.trim();
  if (notes.length > 0) {
    const constraintBlock = [
      "## Migrated Runtime Constraints (Antigravity agy 1.6.x)",
      "",
      ...notes.map((n) => `- ${n}`),
    ].join("\n");
    finalBody = finalBody ? `${finalBody}\n\n${constraintBlock}` : constraintBlock;
  }

  const semanticSignals = detectSemanticPortSignals(rewrittenBody);
  if (STALE_CLAUDE_SKILL_PATH_RE.test(rewrittenBody)) {
    semanticSignals.push("stale-claude-skill-path");
  }

  return {
    scope,
    sourcePath,
    name,
    originalModel,
    mappedModel,
    frontmatter: fm,
    findings,
    semanticSignals,
    content: composeMarkdown(fm, finalBody),
  };
}

export function convertClaudeAgents(
  discovery,
  {
    sonnetTier = "inherit",
    synthesizedFromSkills = [],
    extraAgentDirs = [],
    skillRouteMap = null,
    projectSkillRouteMap = null,
    skillRenameMap = {},
    skillsTarget = "standalone",
    pluginName = null,
    sourceHome = null,
  } = {},
) {
  const agents = [];
  const warnings = [];
  const aiQueue = [];
  const seen = new Set();

  const globalMap = skillRouteMap instanceof Map ? skillRouteMap : new Map();
  const projectMergedMap = new Map([
    ...globalMap,
    ...(projectSkillRouteMap instanceof Map ? projectSkillRouteMap : []),
  ]);
  const effectiveSourceHome = sourceHome || discovery.sourceHome || null;

  const processDir = (dir, scope) => {
    if (!dir || !fs.existsSync(dir)) return;
    const routeMapForScope = scope === "project" ? projectMergedMap : globalMap;
    for (const file of walkAgentFiles(dir)) {
      assertPathNotHardBlocked(file.full);
      const raw = readTextUtf8(file.full);
      const parsed = splitFrontmatter(raw);
      const rawName = file.rel.replace(/\.md$/i, "").replace(/\//g, "-");
      const converted = convertSingleAgent({
        scope,
        sourcePath: file.full,
        rawName,
        data: parsed.data,
        body: parsed.body,
        sonnetTier,
        skillRouteMap: routeMapForScope,
        skillRenameMap,
        skillsTarget,
        pluginName,
        sourceHome: effectiveSourceHome,
      });

      const key = `${scope}:${converted.name}`;
      if (seen.has(key)) {
        warnings.push({
          code: "AGENT_NAME_COLLISION",
          sourcePath: file.full,
          message: `Duplicate agent name "${converted.name}"; keeping first.`,
        });
        continue;
      }
      seen.add(key);

      if (converted.semanticSignals.length > 0) {
        aiQueue.push({
          kind: "agent",
          scope,
          name: converted.name,
          targetRelPath: `agents/${converted.name}.md`,
          sourcePath: file.full,
          signals: converted.semanticSignals,
        });
      }

      agents.push(converted);
    }
  };

  if (discovery.claudeDirExists) {
    processDir(path.join(discovery.claudeDir, "agents"), "global");
  }
  if (discovery.projectDir) {
    processDir(path.join(discovery.projectDir, ".claude/agents"), "project");
  }
  for (const extra of extraAgentDirs) {
    processDir(extra.dir, extra.scope || "global");
  }

  for (const syn of synthesizedFromSkills) {
    const key = `${syn.scope}:${syn.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const routeMapForScope = syn.scope === "project" ? projectMergedMap : globalMap;
    const converted = convertSingleAgent({
      scope: syn.scope,
      sourcePath: syn.sourcePath,
      rawName: syn.name,
      data: {
        name: syn.name,
        description: syn.description,
        tools: syn.allowedToolsRaw,
        disallowedTools: syn.disallowedToolsRaw,
        model: syn.modelRaw,
        skills: [syn.fromSkill],
      },
      body: `Execute the delegated workflow from skill \`${syn.fromSkill}\` within the declared tool boundaries and return structured results via \`send_message\`.`,
      sonnetTier,
      skillRouteMap: routeMapForScope,
      skillRenameMap,
      skillsTarget,
      pluginName,
      sourceHome: effectiveSourceHome,
    });
    agents.push(converted);
  }

  return { agents, warnings, aiQueue };
}
