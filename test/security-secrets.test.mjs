import assert from "node:assert/strict";
import path from "node:path";
import { after, describe, it } from "node:test";
import { assertSafeWritePath, getRealUserHome } from "../plugins/antigravity-migrate-kit/scripts/lib/fs-safe.mjs";
import { resolveExecutionContext } from "../plugins/antigravity-migrate-kit/scripts/lib/sandbox.mjs";
import {
  assertPathNotHardBlocked,
  classifyClaudeTopEntry,
  filterClaudeJsonSafe,
  SecurityBlockError,
} from "../plugins/antigravity-migrate-kit/scripts/lib/security/allowlist.mjs";
import {
  extractSecretsFromMcpServer,
  scanTreeForSecrets,
} from "../plugins/antigravity-migrate-kit/scripts/lib/security/secrets.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("security: allowlist, hard-blocks, real-home write-guard, secret redaction", () => {
  const sb = createTestSandbox("security-");
  after(() => sb.cleanup());

  it("hard-blocks all credential, backup, key, and heapsnapshot paths", () => {
    for (const p of [
      "/Users/demo/.claude/.credentials.json",
      "/Users/demo/.claude/.credentials.lock",
      "/Users/demo/.claude/daemon/control.key",
      "/Users/demo/.claude/backups/.claude.json.backup.1234",
      "/Users/demo/.claude/crash.heapsnapshot",
      "/Users/demo/.claude/history.jsonl",
    ]) {
      assert.throws(() => assertPathNotHardBlocked(p), SecurityBlockError);
    }
    assert.equal(classifyClaudeTopEntry(".credentials.json"), "HARD_BLOCK");
    assert.equal(classifyClaudeTopEntry("skills"), "PORTABLE");
    assert.equal(classifyClaudeTopEntry("session-env"), "EPHEMERAL");
  });

  it("filters ~/.claude.json dropping oauthAccount and caches while preserving mcpServers & projects", () => {
    const safe = filterClaudeJsonSafe({
      oauthAccount: { emailAddress: "x@y.z", accountUuid: "secret" },
      userID: "u-123",
      growthBookCache: { a: 1 },
      diffTool: "delta",
      mcpServers: { cloudflare: { type: "http", url: "https://mcp.cloudflare.com/mcp" } },
      projects: { "/tmp/p": { mcpServers: { localSrv: { url: "https://a.test/mcp" } }, history: ["drop"] } },
    });
    assert.ok(safe.blockedKeysPresent.includes("oauthAccount"));
    assert.ok(safe.blockedKeysPresent.includes("userID"));
    assert.equal(safe.globalConfig.diffTool, "delta");
    assert.ok(safe.mcpServers.cloudflare);
    assert.equal("history" in safe.projects["/tmp/p"], false);
    assert.equal("oauthAccount" in safe, false);
  });

  it("blocks ANY write inside real ~/.gemini or real ~/.claude in test/sandbox mode", () => {
    const realHome = getRealUserHome();
    assert.throws(
      () => assertSafeWritePath(path.join(realHome, ".gemini/config/plugins/x/plugin.json"), { allowRealHomeWrites: false }),
      /SAFETY BLOCK/,
    );
    assert.throws(
      () => assertSafeWritePath(path.join(realHome, ".claude/settings.json"), { allowRealHomeWrites: true }),
      /SAFETY BLOCK/,
    );
    // Under MIGRATE_KIT_TEST_MODE=1, even --live must be refused.
    assert.throws(() => resolveExecutionContext({ live: true }), /SAFETY BLOCK/);
  });

  it("redacts Bearer headers, secret env keys, and ${env:X} into variables[] without echoing secrets", () => {
    const fakeToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const fakeBearer = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const { sanitizedCfg, variables, redactedLocations } = extractSecretsFromMcpServer("social", {
      url: "https://api.example.com/mcp",
      headers: {
        Authorization: ["Bearer", fakeBearer].join(" "),
      },
      env: {
        API_KEY: fakeToken,
        SAFE_URL: "https://gitlab.example.com/api/v4",
        EXTERNAL_REF: "${env:MY_EXTERNAL_TOKEN:-fallback}",
      },
    });

    assert.equal(sanitizedCfg.headers.Authorization, "Bearer ${SOCIAL_AUTH_TOKEN}");
    assert.equal(sanitizedCfg.env.API_KEY, "${SOCIAL_API_KEY}");
    assert.equal(sanitizedCfg.env.SAFE_URL, "https://gitlab.example.com/api/v4");
    assert.equal(sanitizedCfg.env.EXTERNAL_REF, "${MY_EXTERNAL_TOKEN}");
    assert.equal(variables.length, 3);
    assert.ok(redactedLocations.length >= 3);

    const serialized = JSON.stringify({ sanitizedCfg, variables, redactedLocations });
    assert.equal(serialized.includes(fakeToken), false);
    assert.equal(serialized.includes(fakeBearer), false);
  });

  it("Zero-Secret Leak Gate detects planted secrets in staged files", () => {
    const stageDir = path.join(sb.root, "leak-stage");
    const plantedAuth = ["Bearer", "synthetic_live_token_12345"].join(" ");
    sb.writeFile(
      path.join(stageDir, "mcp_config.json"),
      JSON.stringify({
        mcpServers: { bad: { headers: { Authorization: plantedAuth } } },
      }),
    );
    const scan = scanTreeForSecrets(stageDir);
    assert.equal(scan.ok, false);
    assert.ok(scan.leaks.length >= 1);

    // Doc examples (ellipsis, JS identifier, placeholders) must NOT false-positive.
    const cleanDir = path.join(sb.root, "clean-doc-stage");
    sb.writeFile(
      path.join(cleanDir, "guide.md"),
      "Use `X-Auth-Token`, not `Authorization: Bearer …`.\nhttpClient.get(url, { headers: { Authorization: token } })\nAuthorization: Bearer ${SOCIAL_AUTH_TOKEN}\n",
    );
    const cleanScan = scanTreeForSecrets(cleanDir);
    assert.equal(cleanScan.ok, true);
    assert.equal(cleanScan.leaks.length, 0);
  });
});
