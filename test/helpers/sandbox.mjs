// Isolated temporary sandbox helper for zero-risk unit & e2e tests.
// Every test runs inside mkdtempSync(tmpdir()) with MIGRATE_KIT_TEST_MODE=1.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");
export const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins/antigravity-migrate-kit");
export const CLI_PATH = path.join(PLUGIN_ROOT, "scripts/migrate-cli.mjs");

export function createTestSandbox(prefix = "migrate-kit-test-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sourceHome = path.join(root, "source-home");
  const claudeDir = path.join(sourceHome, ".claude");
  const claudeJson = path.join(sourceHome, ".claude.json");
  const sharedAgentsSkills = path.join(sourceHome, ".agents/skills");
  const existingGemini = path.join(sourceHome, ".gemini");
  const sandboxOut = path.join(root, "sandbox-run");
  const projectDir = path.join(root, "sample-project");

  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(sharedAgentsSkills, { recursive: true });
  fs.mkdirSync(path.join(existingGemini, "config"), { recursive: true });
  fs.mkdirSync(path.join(existingGemini, "antigravity-cli"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  return {
    root,
    sourceHome,
    claudeDir,
    claudeJson,
    sharedAgentsSkills,
    existingGemini,
    sandboxOut,
    projectDir,
    writeFile(relOrAbs, content) {
      const target = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(root, relOrAbs);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
      return target;
    },
    writeJson(relOrAbs, obj) {
      return this.writeFile(relOrAbs, `${JSON.stringify(obj, null, 2)}\n`);
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
