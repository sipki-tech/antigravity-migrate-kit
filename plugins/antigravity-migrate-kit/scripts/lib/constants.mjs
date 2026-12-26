// Canonical registries, limits, allowlists, and agy 1.6.1 runtime invariants.

export const PLUGIN_VERSION = "0.3.0";

export const DEFAULT_CORE_PLUGIN_NAME = "claude-kit";
export const DEFAULT_MCP_PLUGIN_NAME = "claude-mcp";

export const LIMITS = Object.freeze({
  MAX_FILE_BYTES: 24_000,
  WARN_BODY_BYTES: 20_000,
  SAFE_SKILL_SPLIT_BYTES: 19_500,
  MAX_ALWAYS_ON_TOKENS: 20_000,
  SAFE_ALWAYS_ON_TOKENS: 14_000,
  WARN_ALWAYS_ON_LINES: 150,
  MAX_USER_PREFS_BYTES: 4_000,
  MAX_HOOK_TIMEOUT: 30,
  MAX_SUGGESTED_PROMPTS: 3,
  DEFAULT_MEMORY_MAX_AGE_DAYS: 180,
  MCP_PREFIX_WARN_LEN: 32,
  MCP_PREFIX_MAX_LEN: 64,
  MAX_SKILLS_CATALOG_BYTES: 40_000,
  WARN_SKILLS_CATALOG_BYTES: 34_000,
  MASS_DISABLE_MODEL_MIN_COUNT: 10,
  MASS_DISABLE_MODEL_RATIO: 0.5,
});

export const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SEMVER_RE = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
export const SHA256_RE = /^[a-f0-9]{64}$/i;
export const MCP_PREFIX_CHARSET_RE = /^[A-Za-z0-9_-]+$/;

// Exact 19 canonical native subagent tools in agy 1.5.17 / 1.5.18.
export const NATIVE_AGENT_TOOLS = new Set([
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "manage_task",
  "search_web",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "ask_question",
  "update_steps",
  "schedule",
  "run_workflow",
  "swarm",
  "call_mcp_tool",
  "list_resources",
  "read_resource",
  "generate_image",
]);

export const FORBIDDEN_AGENT_TOOLS = Object.freeze({
  grep_search: "silently dropped in agy 1.5.17–1.5.18 (grants 0 search tools) — use run_command + sandbox",
  view_file: "legacy IDE alias — use read_file",
  replace_file_content: "legacy IDE alias — use edit_file",
  multi_replace_file_content: "legacy IDE alias — use edit_file",
  write_to_file: "legacy IDE alias — use write_file",
  find_by_name: "retired in agy 1.2.7 — use run_command",
  list_dir: "retired in agy 1.2.7 — use run_command",
});

export const RESERVED_AGENT_NAMES = new Set([
  "self",
  "browser",
  "research",
  "deepagent",
  "review-agent",
  "image-generator",
]);

export const VALID_MODEL_TIERS = new Set(["inherit", "flash_lite", "flash", "pro"]);
export const VALID_EXEC_POLICIES = new Set(["off", "auto", "eager", "sandbox"]);
export const VALID_RULE_TRIGGERS = new Set(["always_on", "model_decision", "glob", "manual"]);

export const KNOWN_HOOK_EVENTS = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "PostInvocation",
  "Stop",
];
export const GROUPED_HOOK_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
export const BUILTIN_MCP_COMMANDS = new Set(["node", "npx"]);
export const VALID_AUTH_TYPES = new Set(["oauth2", "api_key"]);
export const VALID_AUTH_DELIVERIES = new Set(["", "env"]);
export const ALLOWED_AUTH_PROVIDER_KEYS = new Set([
  "type",
  "domains",
  "clis",
  "oauth2",
  "ssoproxy",
  "delivery",
  "env",
  "optional",
  "basicAuthUsers",
  "additionalAllowedUnauthenticatedHTTPHosts",
  "identity",
  "setupUrl",
]);

export const STALE_CLAUDE_SKILL_PATH_RE =
  /(?:\$\{HOME\}|\$HOME|~|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+)\/\.claude\/skills\/|\$\{CLAUDE_SKILL_DIR\}|\$\{CLAUDE_PLUGIN_ROOT\}/;

export const ALLOWED_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "display_name",
  "description",
  "version",
  "logo",
  "suggestedPrompts",
  "suggested_prompts",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "category",
  "disabled",
  "skills",
  "extensions",
  "source",
  "sourcePath",
  "source_path",
]);

// Claude Code 12 official Global config keys inside ~/.claude.json.
export const CLAUDE_GLOBAL_CONFIG_KEYS = new Set([
  "autoConnectIde",
  "autoInstallIdeExtension",
  "claudeInChromeDefaultEnabled",
  "copyFullResponse",
  "copyOnSelect",
  "defaultToAgentsView",
  "diffTool",
  "externalEditorContext",
  "leftArrowOpensAgents",
  "permissionExplainerEnabled",
  "prStatusFooterEnabled",
  "teammateDefaultModel",
]);

// Strictly portable subset of Claude settings.json keys.
export const CLAUDE_PORTABLE_SETTINGS_KEYS = new Set([
  "model",
  "modelSettings",
  "effortLevel",
  "permissions",
  "hooks",
  "env",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "outputStyle",
  "autoMemoryEnabled",
  "autoMemoryDirectory",
  "claudeMdExcludes",
  "defaultShell",
  "language",
  "respectGitignore",
  "plansDirectory",
  "mcpServers",
  "autoMode",
  "inputNeededNotifEnabled",
  "agentPushNotifEnabled",
  "theme",
]);

// Class (c): HARD-BLOCKED credential/policy paths — NEVER read or copied.
export const HARD_BLOCK_BASENAMES = new Set([
  ".credentials.json",
  ".credentials.lock",
  "control.key",
  "history.jsonl",
  "managed-settings.json",
  "managed-mcp.json",
]);

export const HARD_BLOCK_DIRS = new Set([
  "backups",
]);

export const HARD_BLOCK_EXTENSIONS = [
  ".heapsnapshot",
  ".pem",
  ".p12",
  ".key",
];

export const HARD_BLOCK_CLAUDE_JSON_KEYS = new Set([
  "oauthAccount",
  "userID",
  "machineID",
  "metricsStatusCacheByPrincipal",
  "passesEligibilityCache",
  "replBridgePlaceholders",
  "bridgeOauthDead",
]);

export const HARD_BLOCK_SETTINGS_KEYS = new Set([
  "apiKeyHelper",
  "otelHeadersHelper",
  "awsCredentialExport",
  "gcpAuthRefresh",
]);

// Class (b): Ephemeral runtime state & caches — skipped cleanly.
export const EPHEMERAL_CLAUDE_ENTRIES = new Set([
  "sessions",
  "session-env",
  "shell-snapshots",
  "file-history",
  "plans",
  "paste-cache",
  "uploads",
  "tasks",
  "jobs",
  "state",
  "chrome",
  "cache",
  "debug",
  "telemetry",
  "stats-cache.json",
  "usage-data",
  "feedback",
  "feedback-bundles",
  "remote-settings.json",
  "policy-limits.json",
  "gh-pr-status-cache.json",
  "mcp-needs-auth-cache.json",
  "daemon.log",
  "daemon",
  "ide",
  "todos",
  "statsig",
  "logs",
  "image-cache",
  ".last-cleanup",
  ".last-update-result.json",
  ".DS_Store",
]);

// Claude tool -> Antigravity tool translation table.
export const CLAUDE_TOOL_MAP = Object.freeze({
  Bash: { tools: ["run_command"], kind: "direct", needsShellPolicy: true },
  PowerShell: { tools: ["run_command"], kind: "direct", needsShellPolicy: true },
  Read: { tools: ["read_file"], kind: "direct" },
  Write: { tools: ["write_file"], kind: "direct" },
  Edit: { tools: ["edit_file"], kind: "direct" },
  MultiEdit: { tools: ["edit_file"], kind: "direct" },
  Grep: { tools: ["run_command"], kind: "adapted-search", needsSandbox: true },
  Glob: { tools: ["run_command"], kind: "adapted-search", needsSandbox: true },
  LS: { tools: ["run_command"], kind: "adapted-search", needsSandbox: true },
  WebSearch: { tools: ["search_web"], kind: "direct" },
  WebFetch: { tools: ["invoke_subagent"], kind: "adapted-webfetch", addsAgent: "browser" },
  Agent: { tools: ["invoke_subagent"], kind: "direct" },
  Task: { tools: ["invoke_subagent"], kind: "direct" },
  TodoWrite: { tools: ["update_steps"], kind: "conceptual" },
  TaskCreate: { tools: ["update_steps"], kind: "conceptual" },
  TaskGet: { tools: ["update_steps"], kind: "conceptual" },
  TaskList: { tools: ["update_steps"], kind: "conceptual" },
  TaskUpdate: { tools: ["update_steps"], kind: "conceptual" },
  TaskStop: { tools: ["manage_task"], kind: "direct" },
  Monitor: { tools: ["manage_task"], kind: "direct" },
  AskUserQuestion: { tools: ["ask_question"], kind: "policy-inversion" },
  SendMessage: { tools: ["send_message"], kind: "direct" },
  ListMcpResourcesTool: { tools: ["list_resources"], kind: "direct" },
  ReadMcpResourceTool: { tools: ["read_resource"], kind: "direct" },
  CronCreate: { tools: ["schedule"], kind: "direct" },
  CronList: { tools: ["schedule"], kind: "direct" },
  CronDelete: { tools: ["schedule"], kind: "direct" },
  Workflow: { tools: ["run_workflow"], kind: "direct" },
  NotebookEdit: { tools: ["edit_file", "run_command"], kind: "partial" },
  Skill: { tools: [], kind: "frontmatter-shift" },
  LSP: { tools: [], kind: "unsupported" },
  EnterWorktree: { tools: [], kind: "unsupported" },
  EnterPlanMode: { tools: [], kind: "unsupported" },
  Artifact: { tools: [], kind: "unsupported" },
});

// Dual-surface portable hook matcher replacements (CLI + IDE tool names).
export const CLAUDE_HOOK_MATCHER_MAP = Object.freeze({
  Bash: "run_command",
  PowerShell: "run_command",
  Read: "read_file|view_file",
  Write: "write_file|write_to_file",
  Edit: "edit_file|replace_file_content|multi_replace_file_content",
  MultiEdit: "edit_file|replace_file_content|multi_replace_file_content",
  WebSearch: "search_web",
  Agent: "invoke_subagent",
  Task: "invoke_subagent",
  AskUserQuestion: "ask_question",
});

export const DUAL_HARNESS_ALLOWED_SHADOW_RE = [
  /\.mcp\.json/i,
  /hooks\/hooks\.json/i,
  /^commands(\/|$)/i,
  /^AGENTS\.md$/i,
  /^CLAUDE\.md$/i,
  /\.claude-plugin/i,
];
