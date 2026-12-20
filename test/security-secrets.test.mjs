import assert from "node:assert/strict";
import fs from "node:fs";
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

  it("blocks .env* (allowing .env.example), catches .env/YAML secrets, scans >2MB text files, and handles MCP variable collisions/cwd", () => {
    assert.throws(() => assertPathNotHardBlocked("/repo/.env"), SecurityBlockError);
    assert.throws(() => assertPathNotHardBlocked("/repo/.env.production"), SecurityBlockError);
    assert.doesNotThrow(() => assertPathNotHardBlocked("/repo/.env.example"));
    assert.doesNotThrow(() => assertPathNotHardBlocked("/repo/.env.template"));

    // Preserve pre-existing variables[], avoid name collision (_2), scan command, warn on cwd
    const dupValA = ["synthetic", "tok", "alpha", "123456"].join("_");
    const dupValB = ["synthetic", "tok", "beta", "654321"].join("_");
    const ext = extractSecretsFromMcpServer("svc", {
      command: "${env:CUSTOM_BIN}",
      cwd: "${env:PROJECT_WORKDIR}",
      variables: [{ name: "EXISTING_VAR", title: "Existing", description: "Keep me" }],
      headers: { Authorization: `Bearer ${dupValA}` },
      env: { AUTH_TOKEN: dupValB },
    });
    const varNames = ext.variables.map((v) => v.name);
    assert.ok(varNames.includes("EXISTING_VAR"), "must preserve pre-existing variables[]");
    assert.ok(varNames.includes("CUSTOM_BIN"), "must extract ${env:...} from command");
    assert.ok(varNames.includes("SVC_AUTH_TOKEN"));
    assert.ok(varNames.includes("SVC_AUTH_TOKEN_2"), `expected collision suffix _2 in ${varNames}`);
    assert.ok(ext.warnings.some((w) => w.code === "MCP_ENV_IN_CWD_UNSUPPORTED"));

    // Gate 3: shell/YAML assignment detection + >2MB streaming text scan
    const bigStage = path.join(sb.root, "big-scan-stage");
    fs.mkdirSync(bigStage, { recursive: true });
    const fakeGhTok = ["synthetic", "github", "secret", "999999"].join("_");
    const bigText =
      "# Large log file\n" +
      "const ok = process.env.GITHUB_TOKEN;\n" +
      '{"max_tokens": "1234567890"}\n' +
      "a".repeat(2_200_000) +
      `\nexport GITHUB_TOKEN="${fakeGhTok}"\n`;
    fs.writeFileSync(path.join(bigStage, "large-notes.md"), bigText);
    const bigScan = scanTreeForSecrets(bigStage);
    assert.equal(bigScan.ok, false);
    assert.ok(
      bigScan.leaks.some((l) => l.rule === "literal-env-secret:GITHUB_TOKEN"),
      JSON.stringify(bigScan.leaks),
    );
  });
});
