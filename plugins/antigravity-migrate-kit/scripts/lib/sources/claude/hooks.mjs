// Hooks converter: Claude 20+ hook events & exit-2 scripts -> Antigravity 6 command events & exit-0 camelCase JSON.

import fs from "node:fs";
import path from "node:path";
import {
  CLAUDE_HOOK_MATCHER_MAP,
  GROUPED_HOOK_EVENTS,
  LIMITS,
} from "../../constants.mjs";
import { readTextUtf8, slugifyKebab } from "../../fs-safe.mjs";
import { parseJsonc } from "../../parsers/jsonc.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

const CLAUDE_EVENT_MAP = Object.freeze({
  SessionStart: { target: "SessionStart", mode: "direct" },
  PreToolUse: { target: "PreToolUse", mode: "direct" },
  PermissionRequest: {
    target: "PreToolUse",
    mode: "adapted",
    note: "Mapped PermissionRequest -> PreToolUse (use decision: allow|deny|ask|force_ask).",
  },
  PostToolUse: {
    target: "PostToolUse",
    mode: "adapted",
    note: "Antigravity PostToolUse passes tool `result` (agy 1.5.22+) and supports `overwriteResult` (agy 1.5.21+) plus `rootConversationId`.",
  },
  PostToolUseFailure: {
    target: "PostToolUse",
    mode: "lossy",
    note: "Check Boolean(input.error) in PostToolUse script.",
  },
  UserPromptSubmit: {
    target: "PreInvocation",
    mode: "adapted",
    note: "PreInvocation fires on every model call; deduplicate using invocationNum === 1 or lastUserInput.",
  },
  Stop: {
    target: "Stop",
    mode: "direct",
    note: "Use terminationReason === 'NO_TOOL_CALL' and guard with Boolean(input?.continuationActive || input?.executionNum > 0).",
  },
  StopFailure: {
    target: "Stop",
    mode: "adapted",
    note: "Check terminationReason === 'ERROR' || Boolean(input?.error).",
  },
});

export function rewriteClaudeMatcher(rawMatcher) {
  if (!rawMatcher || rawMatcher === "*") return "*";
  let rewritten = String(rawMatcher);
  for (const [claudeTool, agyPattern] of Object.entries(CLAUDE_HOOK_MATCHER_MAP)) {
    const re = new RegExp(`\\b${claudeTool}\\b`, "g");
    const safeReplacement = agyPattern.includes("|") ? `(?:${agyPattern})` : agyPattern;
    rewritten = rewritten.replace(re, safeReplacement);
  }
  return rewritten;
}

function shellQuoteArg(arg) {
  const s = String(arg ?? "");
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function combineCommandAndArgs(command, args) {
  const base = String(command || "").trim();
  if (!Array.isArray(args) || args.length === 0) return base;
  return `${base} ${args.map((a) => shellQuoteArg(a)).join(" ")}`;
}

function tokenizeCommand(cmd) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push({
      raw: m[0],
      unquoted: m[1] ?? m[2] ?? m[3],
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

function normalizeHookCommand(
  rawCmd,
  { scope, sourceBaseDir, homeDir, scriptsToCopy, usedScriptNames },
) {
  let cmd = String(rawCmd || "").trim();

  // Strip both `${CLAUDE_PLUGIN_ROOT}/` and bare `${CLAUDE_PLUGIN_ROOT}` / `$PLUGIN_ROOT`.
  cmd = cmd.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}\//g, "./");
  cmd = cmd.replace(/\$(?:CLAUDE_)?PLUGIN_ROOT\//g, "./");
  cmd = cmd.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}|\$(?:CLAUDE_)?PLUGIN_ROOT\b/g, ".");

  // Inspect command tokens to accurately resolve ALL absolute, ~/, ./, scripts/, or hooks/ script paths.
  let scriptRef = null;
  const tokens = tokenizeCommand(cmd);
  const replacements = [];
  for (const tok of tokens) {
    const val = tok.unquoted;
    if (!/\.(?:mjs|js|cjs|sh|py)$/i.test(val)) continue;

    let candidate = null;
    if (path.isAbsolute(val)) {
      candidate = val;
    } else if (val.startsWith("~/") && homeDir) {
      candidate = path.join(homeDir, val.slice(2));
    } else if (sourceBaseDir) {
      candidate = path.resolve(sourceBaseDir, val);
    }

    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      assertPathNotHardBlocked(candidate);
      const ext = path.extname(candidate);
      const baseSlug = `migrated-hook-${slugifyKebab(path.basename(candidate, ext), "script")}`;
      let destFile = `${baseSlug}${ext}`;
      let n = 2;
      while (usedScriptNames.has(`${scope}:${destFile}`)) {
        destFile = `${baseSlug}-${n}${ext}`;
        n += 1;
      }
      usedScriptNames.add(`${scope}:${destFile}`);

      const targetRelPath = `scripts/${destFile}`;
      scriptsToCopy.push({
        scope,
        sourcePath: candidate,
        targetRelPath,
        originalCommand: rawCmd,
      });

      const replacement = tok.raw.startsWith('"')
        ? `"./${targetRelPath}"`
        : tok.raw.startsWith("'")
          ? `'./${targetRelPath}'`
          : `./${targetRelPath}`;
      replacements.push({ start: tok.start, end: tok.end, replacement });
      if (!scriptRef) scriptRef = targetRelPath;
    }
  }

  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const r = replacements[i];
    cmd = `${cmd.slice(0, r.start)}${r.replacement}${cmd.slice(r.end)}`;
  }

  return { command: cmd, scriptRef };
}

function convertHooksObject(
  rawHooksObj,
  { scope, groupName, sourcePath, sourceBaseDir, homeDir, usedScriptNames },
) {
  const group = { enabled: true };
  const unsupported = [];
  const warnings = [];
  const scriptsToCopy = [];
  const aiQueue = [];

  if (!rawHooksObj || typeof rawHooksObj !== "object") {
    return { group: null, unsupported, warnings, scriptsToCopy, aiQueue };
  }

  const eventsMap =
    rawHooksObj.hooks && typeof rawHooksObj.hooks === "object" && !Array.isArray(rawHooksObj.hooks)
      ? rawHooksObj.hooks
      : rawHooksObj;

  let addedHandlers = 0;

  for (const [eventName, entries] of Object.entries(eventsMap)) {
    const mapping = CLAUDE_EVENT_MAP[eventName];
    if (!mapping) {
      unsupported.push({
        scope,
        sourcePath,
        event: eventName,
        reason: "NO_ANTIGRAVITY_EVENT_EQUIVALENT",
      });
      continue;
    }

    if (mapping.note) {
      warnings.push({
        code: `HOOK_${mapping.mode.toUpperCase()}`,
        sourcePath,
        event: eventName,
        targetEvent: mapping.target,
        message: mapping.note,
      });
    }

    const list = Array.isArray(entries) ? entries : [];
    const targetEvent = mapping.target;
    const isGrouped = GROUPED_HOOK_EVENTS.has(targetEvent);

    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const innerHooks = Array.isArray(item.hooks) ? item.hooks : [item];
      const convertedHandlers = [];

      for (const h of innerHooks) {
        if (!h || typeof h !== "object") continue;
        const hType = h.type || "command";
        if (hType !== "command") {
          unsupported.push({
            scope,
            sourcePath,
            event: eventName,
            hookType: hType,
            reason:
              hType === "prompt"
                ? "PROMPT_HOOK_CRASHES_RUNTIME_1_5_18"
                : "UNSUPPORTED_HOOK_HANDLER_TYPE",
          });
          continue;
        }
        if (h.async === true) {
          warnings.push({
            code: "HOOK_ASYNC_DROPPED",
            sourcePath,
            event: eventName,
            message: "Antigravity command hooks are synchronous; `async: true` dropped.",
          });
        }
        if (!h.command) continue;

        const combinedCmd = combineCommandAndArgs(h.command, h.args);
        const { command, scriptRef } = normalizeHookCommand(combinedCmd, {
          scope,
          sourceBaseDir,
          homeDir,
          scriptsToCopy,
          usedScriptNames,
        });
        const timeout = Math.min(
          LIMITS.MAX_HOOK_TIMEOUT,
          Math.max(1, Number.isFinite(Number(h.timeout)) ? Number(h.timeout) : 15),
        );

        convertedHandlers.push({
          type: "command",
          command,
          timeout,
        });
        addedHandlers += 1;

        aiQueue.push({
          kind: "hook-script",
          scope,
          event: targetEvent,
          originalEvent: eventName,
          targetRelPath: scriptRef || "hooks.json",
          command,
          sourcePath,
          signals: [
            "exit-2-to-fail-open-exit-0-json",
            "snake-case-to-camel-case-stdin",
            ...(targetEvent === "Stop" ? ["stop-no-tool-call-and-continuation-guard"] : []),
          ],
        });
      }

      if (convertedHandlers.length === 0) continue;

      if (isGrouped) {
        if (!Array.isArray(group[targetEvent])) group[targetEvent] = [];
        group[targetEvent].push({
          matcher: rewriteClaudeMatcher(item.matcher || "*"),
          hooks: convertedHandlers,
        });
      } else {
        if (!Array.isArray(group[targetEvent])) group[targetEvent] = [];
        group[targetEvent].push(...convertedHandlers);
      }
    }
  }

  return {
    group: addedHandlers > 0 ? { [groupName]: group } : null,
    unsupported,
    warnings,
    scriptsToCopy,
    aiQueue,
  };
}

export function convertClaudeHooks(discovery, { extraHookFiles = [] } = {}) {
  const globalGroups = {};
  const projectGroups = {};
  const unsupported = [];
  const warnings = [];
  const scriptsToCopy = [];
  const aiQueue = [];
  const usedScriptNames = new Set();

  const mergeResult = (res, scope) => {
    if (res.group) {
      Object.assign(scope === "global" ? globalGroups : projectGroups, res.group);
    }
    unsupported.push(...res.unsupported);
    warnings.push(...res.warnings);
    scriptsToCopy.push(...res.scriptsToCopy);
    aiQueue.push(...res.aiQueue);
  };

  if (discovery.globalSettings?.portable?.hooks) {
    mergeResult(
      convertHooksObject(discovery.globalSettings.portable.hooks, {
        scope: "global",
        groupName: "migrated-claude-global-hooks",
        sourcePath: path.join(discovery.claudeDir, "settings.json"),
        sourceBaseDir: discovery.claudeDir,
        homeDir: discovery.sourceHome,
        usedScriptNames,
      }),
      "global",
    );
  }

  if (discovery.globalLocalSettings?.portable?.hooks) {
    mergeResult(
      convertHooksObject(discovery.globalLocalSettings.portable.hooks, {
        scope: "global",
        groupName: "migrated-claude-global-local-hooks",
        sourcePath: path.join(discovery.claudeDir, "settings.local.json"),
        sourceBaseDir: discovery.claudeDir,
        homeDir: discovery.sourceHome,
        usedScriptNames,
      }),
      "global",
    );
  }

  if (discovery.projectSettings?.portable?.hooks) {
    mergeResult(
      convertHooksObject(discovery.projectSettings.portable.hooks, {
        scope: "project",
        groupName: "migrated-claude-project-hooks",
        sourcePath: path.join(discovery.projectDir, ".claude/settings.json"),
        sourceBaseDir: discovery.projectDir,
        homeDir: discovery.sourceHome,
        usedScriptNames,
      }),
      "project",
    );
  }

  if (discovery.projectLocalSettings?.portable?.hooks) {
    mergeResult(
      convertHooksObject(discovery.projectLocalSettings.portable.hooks, {
        scope: "project",
        groupName: "migrated-claude-local-hooks",
        sourcePath: path.join(discovery.projectDir, ".claude/settings.local.json"),
        sourceBaseDir: discovery.projectDir,
        homeDir: discovery.sourceHome,
        usedScriptNames,
      }),
      "project",
    );
  }

  for (const extra of extraHookFiles) {
    if (!extra.filePath || !fs.existsSync(extra.filePath)) continue;
    assertPathNotHardBlocked(extra.filePath);
    const parsed = parseJsonc(readTextUtf8(extra.filePath), extra.filePath);
    mergeResult(
      convertHooksObject(parsed, {
        scope: extra.scope || "global",
        groupName: extra.groupName || "migrated-plugin-hooks",
        sourcePath: extra.filePath,
        sourceBaseDir: extra.baseDir || path.dirname(extra.filePath),
        homeDir: discovery.sourceHome,
        usedScriptNames,
      }),
      extra.scope || "global",
    );
  }

  return {
    globalHooksJson: Object.keys(globalGroups).length > 0 ? globalGroups : null,
    projectHooksJson: Object.keys(projectGroups).length > 0 ? projectGroups : null,
    unsupported,
    warnings,
    scriptsToCopy,
    aiQueue,
  };
}
