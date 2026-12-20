import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { lintPluginBlindSpots } from "../plugins/antigravity-migrate-kit/scripts/lib/verify/blind-spots.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("Gate 2 blind-spot linter catches every agy 1.5.17–1.5.18 trap", () => {
  const sb = createTestSandbox("blind-spots-");
  after(() => sb.cleanup());

  it("flags grep_search, {a,b} globs, type: prompt, Stop loop bug, /sse, ${env:X}, bool background, BOM, symlink, invalid auth.json", () => {
    const badDir = path.join(sb.root, "bad-plugin");
    sb.writeJson(path.join(badDir, "plugin.json"), {
      name: "bad-plugin",
      version: "0.1.0",
      hooks: {}, // forbidden manifest key
    });
    sb.writeFile(
      path.join(badDir, "agents/bad-agent.md"),
      "---\nname: browser\nmodel: sonnet\ntools:\n  - grep_search\n  - Bash\n---\nBad agent\n",
    );
    sb.writeFile(
      path.join(badDir, "rules/globby.md"),
      '---\ntrigger: glob\nglobs: "src/**/*.{ts,tsx}"\n---\nRule\n',
    );
    sb.writeFile(
      path.join(badDir, "rules/agents.md"),
      "Lowercase agents.md without frontmatter fails!\n",
    );
    sb.writeFile(
      path.join(badDir, "skills/oversized/SKILL.md"),
      `\uFEFF---\nname: oversized\ndescription: too big\n---\n${"a".repeat(25_000)}\n`,
    );
    sb.writeFile(
      path.join(badDir, "scripts/stop.mjs"),
      'if (input.terminationReason === "model_stop") console.log(JSON.stringify({ decision: "continue" }));\n',
    );
    sb.writeJson(path.join(badDir, "hooks.json"), {
      g: {
        PreToolUse: [
          { matcher: "*", hooks: [{ type: "prompt", command: "node ${PLUGIN_ROOT}/x.mjs" }] },
        ],
        Stop: [{ type: "command", command: "node ./scripts/stop.mjs" }],
      },
    });
    sb.writeJson(path.join(badDir, "mcp_config.json"), {
      variables: [],
      mcpServers: {
        s1: {
          type: "sse",
          url: "https://example.com/sse",
          command: "${PLUGIN_ROOT}/srv.mjs",
          env: { K: "${env:SECRET}" },
          tools: { t1: { background: false } },
        },
      },
    });
    sb.writeJson(path.join(badDir, "auth.json"), {
      providers: { p1: { type: "magic_unsupported", delivery: "carrier_pigeon" } },
    });
    fs.symlinkSync("/tmp", path.join(badDir, "bad-link"));

    const res = lintPluginBlindSpots(badDir);
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    for (const expected of [
      "SYMLINK_FORBIDDEN",
      "UTF8_BOM_FORBIDDEN",
      "FORBIDDEN_MANIFEST_KEY",
      "AGENT_RESERVED_NAME",
      "AGENT_INVALID_MODEL",
      "AGENT_FORBIDDEN_TOOL",
      "AGENT_UNKNOWN_TOOL",
      "RULE_GLOB_BRACES",
      "RULE_MISSING_TRIGGER",
      "SKILL_EXCEEDS_24KB",
      "HOOK_PROMPT_CRASHES",
      "HOOK_PLUGIN_ROOT_VAR",
      "HOOK_STOP_LOWERCASE_REASON",
      "HOOK_STOP_MISSING_LOOP_GUARD",
      "MCP_ROOT_VARIABLES",
      "MCP_FORBIDDEN_TYPE",
      "MCP_LEGACY_SSE",
      "MCP_PLUGIN_ROOT_IN_COMMAND",
      "MCP_CLAUDE_ENV_SYNTAX",
      "MCP_BACKGROUND_BOOL",
      "AUTH_INVALID_TYPE",
      "AUTH_INVALID_DELIVERY",
    ]) {
      assert.ok(codes.has(expected), `Expected blind-spot linter to catch ${expected}`);
    }
  });

  it("catches agy 1.5.25-1.6.1 traps: MCP prefix >32/>=64/charset, dot/__pycache__, 0644 mcp_config, themes, and auth.json OAuth2", () => {
    const pDir = path.join(sb.root, "agy161-traps");
    sb.writeJson(path.join(pDir, "plugin.json"), {
      name: "demo-p",
      version: "1.0.0",
    });
    sb.writeFile(path.join(pDir, "skills/ok-skill/.gitignore"), "*.log\n");
    sb.writeFile(
      path.join(pDir, "skills/ok-skill/SKILL.md"),
      "---\nname: ok-skill\ndescription: Demo skill.\n---\nBody\n",
    );
    const mcpFile = sb.writeJson(path.join(pDir, "mcp_config.json"), {
      mcpServers: {
        "bad.dot": { url: "https://example.com/mcp" },
        ["x".repeat(25)]: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOK}" } },
        ["y".repeat(55)]: { url: "https://example.com/mcp" },
      },
    });
    if (process.platform !== "win32") fs.chmodSync(mcpFile, 0o644);
    sb.writeJson(path.join(pDir, "auth.json"), {
      providers: {
        p1: {
          type: "oauth2",
          additionalAllowedUnauthenticatedHTTPHosts: [""],
          oauth2: { authorizeUrl: "http://insecure.test/auth", tokenUrl: "https://ok.test/tok" },
        },
      },
    });
    sb.writeFile(path.join(pDir, "themes/README.md"), "# not json\n");

    const res = lintPluginBlindSpots(pDir);
    const errCodes = new Set(res.errors.map((e) => e.code));
    const warnCodes = new Set(res.warnings.map((w) => w.code));
    assert.ok(errCodes.has("MCP_PREFIX_INVALID_CHARSET"));
    assert.ok(errCodes.has("MCP_PREFIX_EXCEEDS_64"));
    assert.ok(errCodes.has("AUTH_INVALID_UNAUTH_HOSTS"));
    assert.ok(errCodes.has("AUTH_INSECURE_OAUTH_URL"));
    assert.ok(warnCodes.has("MCP_PREFIX_EXCEEDS_32"));
    assert.ok(warnCodes.has("BUNDLE_EXCLUDED_DOT_OR_PYCACHE"));
    assert.ok(warnCodes.has("THEME_NON_JSON"));
    if (process.platform !== "win32") {
      assert.ok(warnCodes.has("MCP_PERMISSIONS_TOO_OPEN"));
    }
  });
});
