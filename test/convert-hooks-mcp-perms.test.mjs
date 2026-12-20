import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  buildFailOpenIoHelperSource,
  buildPermissionGuardScriptSource,
} from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/hook-templates.mjs";
import { discoverClaudeEnvironment } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/discover.mjs";
import { convertClaudeHooks } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/hooks.mjs";
import {
  convertClaudeMcps,
  convertSingleMcpServer,
  extractMcpSignature,
  normalizeAndShortenMcpName,
} from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/mcp.mjs";
import { translatePermissionRule } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/permissions.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("hooks, MCP, and permissions converters + generated hook e2e wire tests", () => {
  const sb = createTestSandbox("hooks-mcp-perms-");
  after(() => sb.cleanup());

  it("converts hooks, rejects type: prompt & SessionEnd, and rewrites matchers", () => {
    sb.writeJson(path.join(sb.claudeDir, "settings.json"), {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash|Edit",
            hooks: [
              { type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs", timeout: 45 },
              { type: "prompt", prompt: "Should crash in agy 1.5.18" },
            ],
          },
        ],
        Stop: [{ hooks: [{ type: "command", command: "node ./stop.mjs" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "echo bye" }] }],
      },
    });

    const disc = discoverClaudeEnvironment({ sourceHome: sb.sourceHome });
    const res = convertClaudeHooks(disc);
    assert.ok(res.globalHooksJson);
    const grp = res.globalHooksJson["migrated-claude-global-hooks"];
    assert.equal(grp.PreToolUse[0].matcher, "run_command|(?:edit_file|replace_file_content|multi_replace_file_content)");
    assert.equal(grp.PreToolUse[0].hooks.length, 1);
    assert.equal(grp.PreToolUse[0].hooks[0].timeout, 30); // clamped <= 30
    assert.equal(grp.PreToolUse[0].hooks[0].command, "node ./scripts/check.mjs");
    assert.ok(Array.isArray(grp.Stop));
    assert.equal(grp.Stop[0].type, "command");
    assert.ok(res.unsupported.some((u) => u.reason === "PROMPT_HOOK_CRASHES_RUNTIME_1_5_18"));
    assert.ok(res.unsupported.some((u) => u.event === "SessionEnd"));
  });

  it("converts MCP servers: strip type, /sse -> mcp-remote, PLUGIN_ROOT command->args, boolean background, fuzzy dedupe", () => {
    const sseRes = convertSingleMcpServer("legacy-sse", {
      type: "sse",
      url: "https://example.com/v1/sse",
    });
    assert.equal(sseRes.supported, true);
    assert.equal(sseRes.config.command, "npx");
    assert.deepEqual(sseRes.config.args, ["-y", "mcp-remote", "https://example.com/v1/sse"]);
    assert.equal("type" in sseRes.config, false);

    const rootCmdRes = convertSingleMcpServer("local-srv", {
      type: "stdio",
      command: "${CLAUDE_PLUGIN_ROOT}/bin/srv.mjs",
      args: ["--port", "3000"],
      tools: { query: { eager: true, background: false } },
    });
    assert.equal(rootCmdRes.config.command, "node");
    assert.equal(rootCmdRes.config.args[0], "${PLUGIN_ROOT}/bin/srv.mjs");
    assert.equal(rootCmdRes.config.tools.query.background, "off");

    const wsRes = convertSingleMcpServer("ws-srv", { type: "ws", url: "wss://example.com/ws" });
    assert.equal(wsRes.supported, false);

    // Fuzzy dedupe against existing ~/.gemini/config/mcp_config.json
    sb.writeJson(path.join(sb.existingGemini, "config/mcp_config.json"), {
      mcpServers: {
        "gitlab-acme-mcp": { command: "npx", args: ["-y", "gitlab-mcp"] },
        "mcp-acme-atlassian": {
          command: "uvx",
          args: ["mcp-atlassian"],
          env: { JIRA_URL: "https://jira.example.com", CONFLUENCE_URL: "https://wiki.example.com" },
        },
      },
    });
    sb.writeJson(sb.claudeJson, {
      mcpServers: {
        "mcp-acme-gitlab": { command: "npx", args: ["-y", "other-pkg"] },
        "mcp-atlassian": {
          command: "uvx",
          args: ["other"],
          env: { JIRA_URL: "https://jira.example.com", CONFLUENCE_URL: "https://wiki.example.com" },
        },
        cloudflare: { type: "http", url: "https://mcp.cloudflare.com/mcp" },
        social: {
          type: "http",
          url: "https://social.example.com/mcp",
          headers: { Authorization: ["Bearer", "synthetic_value_abcdef123456"].join(" ") },
        },
      },
    });
    const disc = discoverClaudeEnvironment({ sourceHome: sb.sourceHome });
    const mcpRes = convertClaudeMcps(disc, { dedupeMode: "auto" });
    assert.equal(mcpRes.skippedDuplicates.length, 2);
    assert.ok(mcpRes.secretFreeGlobal.cloudflare);
    assert.equal("type" in mcpRes.secretFreeGlobal.cloudflare, false);
    assert.ok(mcpRes.secretBearingGlobal.social);
    assert.equal(mcpRes.secretBearingGlobal.social.headers.Authorization, "Bearer ${SOCIAL_AUTH_TOKEN}");
  });

  it("translates permissions and runs fail-open e2e spawnSync wire tests on generated permission-guard.mjs", () => {
    assert.equal(translatePermissionRule("Bash(git status *)").translated, "command(git status)");
    assert.equal(
      translatePermissionRule("Bash(npm run build)").translated,
      "command(regex:^npm run build$)",
    );
    assert.equal(translatePermissionRule("mcp__pencil").translated, "mcp(pencil/*)");
    assert.equal(
      translatePermissionRule("mcp__tobari__window_checkpoint").translated,
      "mcp(tobari/window_checkpoint)",
    );
    const globGuard = translatePermissionRule("Read(**/.env*)", { bucket: "deny" });
    assert.equal(globGuard.kind, "hook-guard");

    const scriptDir = path.join(sb.root, "hook-wire");
    sb.writeFile(path.join(scriptDir, "hook-io.mjs"), buildFailOpenIoHelperSource());
    const guardPath = sb.writeFile(
      path.join(scriptDir, "permission-guard.mjs"),
      buildPermissionGuardScriptSource([globGuard]),
    );

    const runWith = (stdin) =>
      spawnSync(process.execPath, [guardPath], { input: stdin, encoding: "utf8", timeout: 10_000 });

    // 1. Real agy 1.5.18 camelCase payload -> DENY
    const denyRes = runWith(
      JSON.stringify({
        conversationId: "c1",
        hookEventName: "PreToolUse",
        toolCall: { id: "t1", name: "read_file", args: { Path: "apps/web/.env.local" } },
      }),
    );
    assert.equal(denyRes.status, 0);
    assert.equal(JSON.parse(denyRes.stdout).decision, "deny");

    // 2. Allowed file -> ALLOW
    const allowRes = runWith(
      JSON.stringify({
        toolCall: { id: "t2", name: "read_file", args: { Path: "src/index.ts" } },
      }),
    );
    assert.equal(allowRes.status, 0);
    assert.equal(JSON.parse(allowRes.stdout).decision, "allow");

    // 3. Junk JSON, malformed non-JSON, empty stdin -> ALWAYS exit 0 valid JSON (fail-open!)
    for (const bad of ['{"totally":"unexpected"}', "not json at all", ""]) {
      const r = runWith(bad);
      assert.equal(r.status, 0);
      assert.equal(JSON.parse(r.stdout).decision, "allow");
    }
  });

  it("shortens long MCP names <=32 chars, avoids sh -c injection, improves signature dedupe, and hardens permission-guard", () => {
    // 1. Deterministic MCP prefix shortening <= 32 chars
    const used = new Set();
    const s1 = normalizeAndShortenMcpName("super-long-enterprise-analytics-server.v2", "claude-kit", used);
    assert.ok(s1.renamed);
    assert.ok(s1.prefixLength <= 32, `prefix length ${s1.prefixLength} must be <= 32`);
    assert.match(s1.name, /^[A-Za-z0-9_-]+$/);

    // 2. Shell-safe ${PLUGIN_ROOT} wrapper for extensionless binary
    const binRes = convertSingleMcpServer("my-bin", {
      command: "${CLAUDE_PLUGIN_ROOT}/bin/my-srv",
      args: ["--flag", "val"],
    });
    assert.equal(binRes.config.command, "sh");
    assert.equal(binRes.config.args[1], 'bin="$1"; shift; exec "$bin" "$@"');
    assert.equal(binRes.config.args[3], "${PLUGIN_ROOT}/bin/my-srv");

    // 3. extractMcpSignature skips wrappers/flags/index.js and extracts mcp-remote URL
    const sig1 = extractMcpSignature({
      command: "npx",
      args: ["-y", "mcp-remote", "https://api.example.com/v1/sse", "--header", "X-Foo: bar"],
    });
    assert.equal(sig1.urlHostPath, "api.example.com/v1/sse");
    assert.equal(sig1.argsPkg, null);

    const sig2 = extractMcpSignature({
      command: "docker",
      args: ["run", "-e", "SECRET=1", "ghcr.io/org/mcp-img", "index.js"],
    });
    assert.equal(sig2.argsPkg, "ghcr.io/org/mcp-img");

    // 4. permission-guard: eager mcp_*, path traversal ./sub/../.env, and exact-domain scoping
    const mcpRule = translatePermissionRule("mcp__stripe__create_charge", {
      bucket: "deny",
      teamShared: true,
      mcpServerNameMap: { stripe: { renamed: "stripe", targetPlugin: "claude-mcp" } },
    });
    const envRule = translatePermissionRule("Read(.env)", { bucket: "deny", teamShared: true });
    const domRule = translatePermissionRule("WebFetch(domain:evil.test)", { bucket: "deny", teamShared: true });

    const dir = path.join(sb.root, "guard-v020");
    sb.writeFile(path.join(dir, "hook-io.mjs"), buildFailOpenIoHelperSource());
    const guardPath = sb.writeFile(
      path.join(dir, "permission-guard.mjs"),
      buildPermissionGuardScriptSource([mcpRule, envRule, domRule]),
    );
    const runGuard = (payload) =>
      JSON.parse(
        spawnSync(process.execPath, [guardPath], {
          input: JSON.stringify(payload),
          encoding: "utf8",
          timeout: 10_000,
        }).stdout,
      );

    // Eager mcp_<plugin>_<server>_<tool> blocked!
    assert.equal(
      runGuard({ toolCall: { name: "mcp_claude-mcp_stripe_create_charge", args: {} } }).decision,
      "deny",
    );
    // Traversal ./sub/../.env blocked!
    assert.equal(
      runGuard({ cwd: "/repo", toolCall: { name: "read_file", args: { Path: "./sub/../.env" } } }).decision,
      "deny",
    );
    // exact-domain blocks read_url, NOT read_file mentioning the domain!
    assert.equal(
      runGuard({ toolCall: { name: "read_url", args: { url: "https://evil.test/page" } } }).decision,
      "deny",
    );
    assert.equal(
      runGuard({ toolCall: { name: "read_file", args: { Path: "docs/https://evil.test" } } }).decision,
      "allow",
    );
  });
});
