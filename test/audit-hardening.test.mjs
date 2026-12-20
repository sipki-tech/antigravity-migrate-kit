import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  buildFailOpenIoHelperSource,
  buildPermissionGuardScriptSource,
} from "../plugins/antigravity-migrate-kit/scripts/lib/emitters/hook-templates.mjs";
import {
  assertSafeWritePath,
  safeCopyDirectoryMaterialized,
} from "../plugins/antigravity-migrate-kit/scripts/lib/fs-safe.mjs";
import {
  composeMarkdown,
  splitFrontmatter,
} from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/frontmatter.mjs";
import { rewriteAtIncludes } from "../plugins/antigravity-migrate-kit/scripts/lib/parsers/markdown.mjs";
import { resolveExecutionContext, runAgy } from "../plugins/antigravity-migrate-kit/scripts/lib/sandbox.mjs";
import {
  isHardBlockedPath,
} from "../plugins/antigravity-migrate-kit/scripts/lib/security/allowlist.mjs";
import {
  extractSecretsFromMcpServer,
  scanTextForSecrets,
} from "../plugins/antigravity-migrate-kit/scripts/lib/security/secrets.mjs";
import { convertSingleMcpServer, findExistingMcpMatch } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/mcp.mjs";
import { translatePermissionRule } from "../plugins/antigravity-migrate-kit/scripts/lib/sources/claude/permissions.mjs";
import { parseCliArgs } from "../plugins/antigravity-migrate-kit/scripts/migrate-cli.mjs";
import { createTestSandbox } from "./helpers/sandbox.mjs";

describe("adversarial audit hardening regressions (all meta-payload-auditor blockers)", () => {
  const sb = createTestSandbox("audit-hardening-");
  after(() => sb.cleanup());

  it("blocks symlinks pointing to .credentials.json or .pem inside safeCopyDirectoryMaterialized and strips BOMs", () => {
    const src = path.join(sb.root, "skill-src");
    const dst = path.join(sb.root, "skill-dst");
    const fakeCred = sb.writeFile(path.join(sb.root, ".credentials.json"), '{"secret":"never-copy"}');
    const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----\nabc\n"].join("");
    const fakeKey = sb.writeFile(path.join(sb.root, "tls.pem"), pemHeader);
    sb.writeFile(path.join(src, "bom.md"), "\uFEFF# Clean after BOM strip\n");
    fs.symlinkSync(fakeCred, path.join(src, "innocent-link.json"));
    fs.symlinkSync(fakeKey, path.join(src, "cert-link.txt"));

    const stats = safeCopyDirectoryMaterialized(src, dst, {
      writePolicy: { allowRealHomeWrites: false, allowedWriteRoots: [sb.root] },
    });
    assert.equal(stats.skippedHardBlocked.length, 2);
    assert.equal(fs.existsSync(path.join(dst, "innocent-link.json")), false);
    assert.equal(fs.existsSync(path.join(dst, "cert-link.txt")), false);
    const bomBuf = fs.readFileSync(path.join(dst, "bom.md"));
    assert.notEqual(bomBuf[0], 0xef);
  });

  it("treats allowedWriteRoots: [] as deny-all and blocks mutating agy calls without isolated targetHome in test mode", () => {
    assert.throws(
      () => assertSafeWritePath(path.join(sb.root, "x.txt"), { allowedWriteRoots: [] }),
      /SAFETY BLOCK/,
    );
    assert.throws(
      () => runAgy(["plugin", "install", sb.root], {}),
      /SAFETY BLOCK/,
    );
    assert.throws(
      () => resolveExecutionContext({ sandbox: sb.sandboxOut, live: true }),
      /Conflicting target flags/,
    );
  });

  it("redacts SSE query/URL-encoded/header/serverUrl BEFORE wrapping with mcp-remote, drops oauth on /sse, and redacts oauth on Streamable HTTP", () => {
    const headerFixture = ["live", "secret", "header", "12345678"].join("_");
    const oauthFixture = ["oauth", "client", "secret", "value", "999"].join("_");
    const sseUrl = ["https://user:p%40ss@api.example.com/v1/sse?", "api_key", "=abc%2B123%2Fdef%3D"].join("");
    const res = convertSingleMcpServer("legacy-api", {
      type: "sse",
      serverUrl: sseUrl,
      headers: { "x-api-key": headerFixture },
      oauth: { clientSecret: oauthFixture },
    });
    assert.equal(res.supported, true);
    assert.equal(res.config.command, "npx");
    assert.equal("headers" in res.config, false);
    assert.equal("oauth" in res.config, false, "stdio mcp-remote must not keep oauth block");
    assert.ok(res.warnings.some((w) => w.code === "MCP_SSE_OAUTH_DROPPED"));
    assert.ok(res.config.args.includes("--header"));
    assert.ok(res.variables.length >= 3);
    const serialized = JSON.stringify(res.config);
    assert.equal(serialized.includes("abc%2B123"), false);
    assert.equal(serialized.includes(headerFixture), false);
    assert.equal(serialized.includes(oauthFixture), false);
    assert.equal(serialized.includes("p%40ss"), false);

    // Streamable HTTP keeps redacted oauth block with variables[]
    const httpOauth = convertSingleMcpServer("http-oauth", {
      type: "http",
      url: "https://api.example.com/mcp",
      oauth: { clientSecret: oauthFixture },
    });
    assert.equal(httpOauth.supported, true);
    assert.equal(httpOauth.config.oauth.clientSecret, "${HTTP_OAUTH_OAUTH_CLIENTSECRET}");
    assert.ok(httpOauth.variables.some((v) => v.name === "HTTP_OAUTH_OAUTH_CLIENTSECRET"));

    // Fallback query redaction when host contains ${VAR} (new URL throws)
    const dynUrl = ["https://${DYN_HOST}/mcp?", "token", "=rawsecret12345678"].join("");
    const dyn = extractSecretsFromMcpServer("dyn", {
      url: dynUrl,
    });
    assert.equal(dyn.sanitizedCfg.url, "https://${DYN_HOST}/mcp?token=${DYN_TOKEN}");
  });

  it("Gate 3 catches lowercase headers, camelCase keys, ApiKey scheme, URL passwords & query secrets", () => {
    const obj1 = {
      ["x-api-" + "key"]: ["synthetic", "lower", "1234"].join("_"),
      ["access" + "Token"]: ["synthetic", "camel", "987654"].join("_"),
    };
    const obj2 = {
      Authorization: ["ApiKey", "syntheticapikey123456"].join(" "),
    };
    const queryUrl = ["https://admin:topsecret@db.example.com/mcp?", "api_key", "=queryfixture12345"].join("");
    const text = [JSON.stringify(obj1), JSON.stringify(obj2), queryUrl].join("\n");
    const leaks = scanTextForSecrets(text, "test.json");
    assert.ok(leaks.length >= 5, `Expected >=5 leaks, got ${JSON.stringify(leaks)}`);
  });

  it("blocks credential paths in rewriteAtIncludes and does not block repos under /Users/alice/backups/my-repo", () => {
    const res = rewriteAtIncludes("Read @~/.claude/.credentials.json please.", {
      homeDir: sb.sourceHome,
    });
    assert.deepEqual(res.blockedIncludes, ["~/.claude/.credentials.json"]);
    assert.doesNotMatch(res.body, /\.credentials\.json/);
    assert.equal(isHardBlockedPath("/Users/alice/backups/my-repo/README.md"), false);
    assert.equal(isHardBlockedPath("/Users/alice/.claude/backups/.claude.json.backup.1"), true);
  });

  it("preserves URLs and colons in YAML sequence items and serializes multiline strings safely for Go yaml.v3", () => {
    const md = `---\nname: test\nitems:\n  - https://example.com\n  - Bash(git:*)\n---\nBody\n`;
    const parsed = splitFrontmatter(md);
    assert.deepEqual(parsed.data.items, ["https://example.com", "Bash(git:*)"]);

    const composed = composeMarkdown(
      { description: "  indented line 1\nline 2" },
      "Body",
    );
    assert.match(composed, /description: \|-2/);
  });

  it("permission-guard.mjs matches repo-relative Claude Read(.env.*) against Antigravity absolute args.Path via input.cwd", () => {
    const rule = translatePermissionRule("Read(.env.*)", { bucket: "deny" });
    const dir = path.join(sb.root, "guard-abs-test");
    sb.writeFile(path.join(dir, "hook-io.mjs"), buildFailOpenIoHelperSource());
    const guardPath = sb.writeFile(
      path.join(dir, "permission-guard.mjs"),
      buildPermissionGuardScriptSource([rule]),
    );

    const res = spawnSync(process.execPath, [guardPath], {
      input: JSON.stringify({
        cwd: "/repo/myapp",
        toolCall: { name: "read_file", args: { Path: "/repo/myapp/.env.production" } },
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).decision, "deny");
  });

  it("prevents single-token MCP false dedupe (github-enterprise vs github) and validates CLI flags strictly", () => {
    const match = findExistingMcpMatch(
      "github-enterprise",
      { url: "https://ghe.corp.com/mcp" },
      [{ name: "github", urlHostPath: "api.github.com/mcp", argsPkg: null, envKeys: [] }],
      "auto",
    );
    assert.equal(match, null);

    assert.throws(() => parseCliArgs(["stage", "--sandbox"]), /requires a value/);
  });
});
