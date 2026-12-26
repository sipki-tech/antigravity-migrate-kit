import fs from "node:fs";
import path from "node:path";
import { SEMVER_RE } from "../../constants.mjs";
import { readTextUtf8, slugifyKebab } from "../../fs-safe.mjs";
import { parseJsonc } from "../../parsers/jsonc.mjs";
import { assertPathNotHardBlocked } from "../../security/allowlist.mjs";

function normalizeHttpsUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^git\+https:\/\//i, "https://");
  return /^https:\/\//i.test(trimmed) ? trimmed : null;
}

function sanitizePluginManifestMeta(manifest, { pluginId, kebabName, fallbackVersion }) {
  const rawDisplay = String(manifest?.displayName || manifest?.name || kebabName)
    .replace(/^Antigravity\s+/i, "")
    .trim();
  const displayName = rawDisplay || kebabName;

  const rawVer =
    typeof manifest?.version === "string" && SEMVER_RE.test(manifest.version.trim())
      ? manifest.version.trim()
      : typeof fallbackVersion === "string" && SEMVER_RE.test(fallbackVersion.trim())
        ? fallbackVersion.trim()
        : "0.1.0";

  const description =
    typeof manifest?.description === "string" && manifest.description.trim()
      ? manifest.description.trim().slice(0, 300)
      : `Migrated from Claude Code plugin "${pluginId}".`;

  const meta = {
    displayName,
    version: rawVer,
    description,
    category:
      typeof manifest?.category === "string" && manifest.category.trim()
        ? manifest.category.trim()
        : "Developer Tools",
  };

  if (typeof manifest?.author === "string" && manifest.author.trim()) {
    meta.author = manifest.author.trim();
  } else if (
    manifest?.author &&
    typeof manifest.author === "object" &&
    typeof manifest.author.name === "string" &&
    manifest.author.name.trim()
  ) {
    meta.author = { name: manifest.author.name.trim() };
    const safeAuthorUrl = normalizeHttpsUrl(manifest.author.url);
    if (safeAuthorUrl) meta.author.url = safeAuthorUrl;
  }

  const safeHomepage = normalizeHttpsUrl(manifest?.homepage);
  if (safeHomepage) meta.homepage = safeHomepage;

  if (typeof manifest?.repository === "string") {
    const safeRepo = normalizeHttpsUrl(manifest.repository);
    if (safeRepo) meta.repository = safeRepo;
  } else if (manifest?.repository && typeof manifest.repository === "object") {
    const safeRepoUrl = normalizeHttpsUrl(manifest.repository.url);
    if (safeRepoUrl) {
      meta.repository = {
        type: typeof manifest.repository.type === "string" ? manifest.repository.type : "git",
        url: safeRepoUrl,
      };
    }
  }

  if (typeof manifest?.license === "string" && manifest.license.trim()) {
    meta.license = manifest.license.trim();
  }

  if (Array.isArray(manifest?.keywords)) {
    const cleanKeywords = manifest.keywords
      .filter((k) => typeof k === "string" && k.trim())
      .map((k) => k.trim());
    if (cleanKeywords.length > 0) meta.keywords = cleanKeywords;
  }

  return meta;
}

export function inspectClaudePluginDirectory(pluginId, installPath, { enabled, scope, version }) {
  const kebabName = slugifyKebab(pluginId.split("@")[0]);
  const record = {
    id: pluginId,
    name: kebabName,
    scope: scope || "user",
    version: version || "0.0.0",
    enabled,
    installPath,
    status: "PORTABLE",
    shouldImport: false,
    reason: null,
    manifestMeta: sanitizePluginManifestMeta(null, {
      pluginId,
      kebabName,
      fallbackVersion: version,
    }),
    claudeMdPath: null,
    rulesDir: null,
    skillDirs: [],
    commandDirs: [],
    agentDirs: [],
    hookFiles: [],
    mcpServers: [],
  };

  if (!installPath || !fs.existsSync(installPath)) {
    record.status = "MISSING_INSTALL_PATH";
    record.reason = "installPath no longer exists on disk.";
    return record;
  }

  const manifestPath = path.join(installPath, ".claude-plugin/plugin.json");
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    assertPathNotHardBlocked(manifestPath);
    try {
      manifest = parseJsonc(readTextUtf8(manifestPath), manifestPath);
    } catch {
      manifest = null;
    }
  }
  record.manifestMeta = sanitizePluginManifestMeta(manifest, {
    pluginId,
    kebabName,
    fallbackVersion: version,
  });

  const checkSub = (rel) => {
    const p = path.join(installPath, rel);
    return fs.existsSync(p) ? p : null;
  };

  const targetScope = scope === "project" ? "project" : "global";

  const claudeMdPath = checkSub("CLAUDE.md");
  if (claudeMdPath && fs.statSync(claudeMdPath).isFile()) {
    record.claudeMdPath = claudeMdPath;
  }

  const rulesDir = checkSub("rules");
  if (rulesDir && fs.statSync(rulesDir).isDirectory()) {
    record.rulesDir = rulesDir;
  }

  const skillsDir = checkSub("skills");
  if (skillsDir) {
    record.skillDirs.push({ dir: skillsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const commandsDir = checkSub("commands") || checkSub("slash-commands");
  if (commandsDir) {
    record.commandDirs.push({ dir: commandsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const agentsDir = checkSub("agents");
  if (agentsDir) {
    record.agentDirs.push({ dir: agentsDir, scope: targetScope, origin: `claude-plugin:${pluginId}` });
  }

  const hooksFile = checkSub("hooks/hooks.json");
  if (hooksFile) {
    record.hookFiles.push({
      filePath: hooksFile,
      baseDir: installPath,
      scope: targetScope,
      groupName: `claude-plugin-${record.name}`,
    });
  }

  const mcpFile = checkSub(".mcp.json");
  if (mcpFile) {
    assertPathNotHardBlocked(mcpFile);
    try {
      const m = parseJsonc(readTextUtf8(mcpFile), mcpFile);
      const servers = m?.mcpServers || m;
      if (servers && typeof servers === "object") {
        for (const [k, v] of Object.entries(servers)) {
          if (v && typeof v === "object") {
            record.mcpServers.push({ name: k, config: v, sourceLabel: `claude-plugin:${pluginId}` });
          }
        }
      }
    } catch {
      // Ignore invalid plugin .mcp.json.
    }
  }

  if (manifest?.mcpServers && typeof manifest.mcpServers === "object") {
    for (const [k, v] of Object.entries(manifest.mcpServers)) {
      if (v && typeof v === "object") {
        record.mcpServers.push({ name: k, config: v, sourceLabel: `claude-plugin:${pluginId}` });
      }
    }
  }

  const hasPortableComponents =
    Boolean(record.claudeMdPath) ||
    Boolean(record.rulesDir) ||
    record.skillDirs.length > 0 ||
    record.commandDirs.length > 0 ||
    record.agentDirs.length > 0 ||
    record.hookFiles.length > 0 ||
    record.mcpServers.length > 0;

  const isLspPlugin =
    /-lsp(?:@|$)/i.test(pluginId) ||
    Boolean(manifest?.lspServers) ||
    (!hasPortableComponents && /lsp/i.test(pluginId));

  if (isLspPlugin && !hasPortableComponents) {
    record.status = "UNSUPPORTED_LSP";
    record.reason = "Claude Code LSP plugin has no Antigravity plugin equivalent; configure native IDE/language server instead.";
  } else if (!enabled) {
    record.status = "DISABLED_PLUGIN";
    record.reason = "Installed in Claude cache but not enabled in settings.json enabledPlugins (pass --include-disabled-plugins to convert).";
  } else if (!hasPortableComponents) {
    record.status = "NO_PORTABLE_COMPONENTS";
    record.reason = "No skills, commands, agents, hooks, rules, or MCP servers found inside plugin directory.";
  }

  return record;
}

export function discoverAndParseClaudePluginsV2(
  discovery,
  { includeDisabledPlugins = false, standaloneClaudePluginDir = null } = {},
) {
  const plugins = [];
  const extraClaudeMdPaths = [];
  const extraRuleDirs = [];
  const extraSkillDirs = [];
  const extraCommandDirs = [];
  const extraAgentDirs = [];
  const extraHookFiles = [];
  const extraMcps = [];

  if (standaloneClaudePluginDir) {
    const abs = path.resolve(standaloneClaudePluginDir);
    const rec = inspectClaudePluginDirectory(path.basename(abs), abs, {
      enabled: true,
      scope: "standalone",
      version: "0.0.0",
    });
    rec.shouldImport = rec.status === "PORTABLE";
    plugins.push(rec);
    if (rec.shouldImport) {
      if (rec.claudeMdPath) extraClaudeMdPaths.push(rec.claudeMdPath);
      if (rec.rulesDir) extraRuleDirs.push(rec.rulesDir);
      extraSkillDirs.push(...rec.skillDirs);
      extraCommandDirs.push(...rec.commandDirs);
      extraAgentDirs.push(...rec.agentDirs);
      extraHookFiles.push(...rec.hookFiles);
      extraMcps.push(...rec.mcpServers);
    }
    return {
      plugins,
      extraClaudeMdPaths,
      extraRuleDirs,
      extraSkillDirs,
      extraCommandDirs,
      extraAgentDirs,
      extraHookFiles,
      extraMcps,
    };
  }

  if (!discovery.claudeDirExists) {
    return {
      plugins,
      extraClaudeMdPaths,
      extraRuleDirs,
      extraSkillDirs,
      extraCommandDirs,
      extraAgentDirs,
      extraHookFiles,
      extraMcps,
    };
  }

  const installedPath = path.join(discovery.claudeDir, "plugins/installed_plugins.json");
  if (!fs.existsSync(installedPath)) {
    return {
      plugins,
      extraClaudeMdPaths,
      extraRuleDirs,
      extraSkillDirs,
      extraCommandDirs,
      extraAgentDirs,
      extraHookFiles,
      extraMcps,
    };
  }

  assertPathNotHardBlocked(installedPath);
  const raw = parseJsonc(readTextUtf8(installedPath), installedPath);
  const enabledMap = {
    ...(discovery.globalSettings?.portable?.enabledPlugins || {}),
    ...(discovery.globalLocalSettings?.portable?.enabledPlugins || {}),
    ...(discovery.projectSettings?.portable?.enabledPlugins || {}),
    ...(discovery.projectLocalSettings?.portable?.enabledPlugins || {}),
  };
  const entriesObj = raw?.plugins && typeof raw.plugins === "object" ? raw.plugins : raw;

  for (const [pluginId, entryVal] of Object.entries(entriesObj || {})) {
    if (pluginId === "version") continue;
    const list = (Array.isArray(entryVal) ? entryVal : [entryVal]).filter(
      (x) => x && typeof x === "object",
    );
    if (list.length === 0) continue;
    const primary =
      (discovery.projectDir &&
        list.find((e) => e.projectPath && path.resolve(e.projectPath) === path.resolve(discovery.projectDir))) ||
      list.find((e) => e.scope === "user" && e.installPath && fs.existsSync(e.installPath)) ||
      list.find((e) => e.scope === "user") ||
      list[0];

    const enabled = enabledMap[pluginId] === true;
    const rec = inspectClaudePluginDirectory(pluginId, primary.installPath, {
      enabled,
      scope: primary.scope,
      version: primary.version,
    });

    const shouldImport =
      rec.status === "PORTABLE" ||
      (rec.status === "DISABLED_PLUGIN" && includeDisabledPlugins);
    rec.shouldImport = shouldImport;
    plugins.push(rec);

    if (shouldImport) {
      if (rec.claudeMdPath) extraClaudeMdPaths.push(rec.claudeMdPath);
      if (rec.rulesDir) extraRuleDirs.push(rec.rulesDir);
      extraSkillDirs.push(...rec.skillDirs);
      extraCommandDirs.push(...rec.commandDirs);
      extraAgentDirs.push(...rec.agentDirs);
      extraHookFiles.push(...rec.hookFiles);
      extraMcps.push(...rec.mcpServers);
    }
  }

  return {
    plugins,
    extraClaudeMdPaths,
    extraRuleDirs,
    extraSkillDirs,
    extraCommandDirs,
    extraAgentDirs,
    extraHookFiles,
    extraMcps,
  };
}
