// Sandbox-first execution context & HOME-isolated agy CLI runner.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getRealUserHome, isPathInside } from "./fs-safe.mjs";

const MUTATING_AGY_PLUGIN_CMDS = new Set([
  "install",
  "uninstall",
  "enable",
  "disable",
  "import",
]);

export function resolveExecutionContext(opts = {}) {
  const realHome = getRealUserHome();
  const testMode = process.env.MIGRATE_KIT_TEST_MODE === "1";

  const modesSelected = [Boolean(opts.sandbox), Boolean(opts.targetHome), Boolean(opts.live)].filter(
    Boolean,
  ).length;
  if (modesSelected > 1) {
    throw new Error(
      "Conflicting target flags: specify at most one of --sandbox, --target-home, or --live.",
    );
  }

  if (opts.sandbox) {
    const sandboxDir = path.resolve(opts.sandbox);
    const stagingDir = opts.out ? path.resolve(opts.out) : path.join(sandboxDir, "staging");
    const targetHome = path.join(sandboxDir, "home");
    const targetGemini = path.join(targetHome, ".gemini");
    const smokeWorkspace = path.join(sandboxDir, "workspace");
    const projectOverlaysDir = path.join(sandboxDir, "project-overlays");
    const backupDir = opts.backupDir
      ? path.resolve(opts.backupDir)
      : path.join(sandboxDir, "backups");

    const allowedWriteRoots = [sandboxDir];
    if (!isPathInside(stagingDir, sandboxDir)) allowedWriteRoots.push(stagingDir);
    if (!isPathInside(backupDir, sandboxDir)) allowedWriteRoots.push(backupDir);

    return {
      mode: "sandbox",
      sandboxDir,
      stagingDir,
      targetHome,
      targetGemini,
      smokeWorkspace,
      projectOverlaysDir,
      backupDir,
      writePolicy: {
        allowRealHomeWrites: false,
        allowedWriteRoots,
      },
    };
  }

  if (opts.targetHome) {
    const targetHome = path.resolve(opts.targetHome);
    if (isPathInside(targetHome, path.join(realHome, ".gemini")) || targetHome === realHome) {
      throw new Error(
        `Refusing --target-home pointing to real home (${targetHome}). Pass --live explicitly for global ~/.gemini.`,
      );
    }
    const targetGemini = path.join(targetHome, ".gemini");
    const backupDir = opts.backupDir
      ? path.resolve(opts.backupDir)
      : path.join(targetHome, ".antigravity-migrate-backups");
    const stagingDir = opts.out ? path.resolve(opts.out) : path.join(targetHome, "staging");
    const allowedWriteRoots = [targetHome, backupDir, stagingDir];
    return {
      mode: "target-home",
      sandboxDir: null,
      stagingDir,
      targetHome,
      targetGemini,
      smokeWorkspace: path.join(targetHome, "smoke-workspace"),
      projectOverlaysDir: path.join(targetHome, "project-overlays"),
      backupDir,
      writePolicy: {
        allowRealHomeWrites: false,
        allowedWriteRoots,
      },
    };
  }

  if (opts.live) {
    if (testMode) {
      throw new Error(
        "SAFETY BLOCK: --live is forbidden when MIGRATE_KIT_TEST_MODE=1. Use --sandbox <dir> or --target-home <dir>.",
      );
    }
    const targetHome = realHome;
    const targetGemini = path.join(realHome, ".gemini");
    const backupDir = opts.backupDir
      ? path.resolve(opts.backupDir)
      : path.join(realHome, ".antigravity-migrate-backups");
    const stagingDir = opts.out ? path.resolve(opts.out) : null;
    return {
      mode: "live",
      sandboxDir: null,
      stagingDir,
      targetHome,
      targetGemini,
      smokeWorkspace: null,
      projectOverlaysDir: null,
      backupDir,
      writePolicy: {
        allowRealHomeWrites: true,
        allowedWriteRoots: null,
      },
    };
  }

  return {
    mode: "unspecified",
    sandboxDir: null,
    stagingDir: opts.out ? path.resolve(opts.out) : null,
    targetHome: null,
    targetGemini: null,
    smokeWorkspace: null,
    projectOverlaysDir: null,
    backupDir: opts.backupDir ? path.resolve(opts.backupDir) : null,
    writePolicy: {
      allowRealHomeWrites: false,
      allowedWriteRoots: opts.out ? [path.resolve(opts.out)] : [],
    },
  };
}

export function resolveAgyBinary() {
  if (process.env.MIGRATE_KIT_AGY_BIN) {
    return process.env.MIGRATE_KIT_AGY_BIN;
  }
  const probe = spawnSync("agy", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (!probe.error && probe.status === 0) return "agy";
  const localBin = path.join(getRealUserHome(), ".local/bin/agy");
  if (fs.existsSync(localBin)) return localBin;
  return null;
}

/**
 * Runs an `agy` subcommand with isolated HOME when targetHome is provided.
 * Hard-blocks mutating `agy plugin` subcommands against real HOME under MIGRATE_KIT_TEST_MODE=1.
 */
export function runAgy(args, { targetHome, cwd, timeoutMs = 30_000 } = {}) {
  const isMutating =
    Array.isArray(args) &&
    (args[0] === "plugin" || args[0] === "plugins") &&
    MUTATING_AGY_PLUGIN_CMDS.has(args[1]);

  if (isMutating && process.env.MIGRATE_KIT_TEST_MODE === "1") {
    const realHome = getRealUserHome();
    if (
      !targetHome ||
      path.resolve(targetHome) === realHome ||
      isPathInside(targetHome, path.join(realHome, ".gemini")) ||
      isPathInside(path.join(targetHome, ".gemini"), path.join(realHome, ".gemini"))
    ) {
      throw new Error(
        `SAFETY BLOCK: Refusing mutating \`agy ${args.join(" ")}\` against real HOME in MIGRATE_KIT_TEST_MODE=1.`,
      );
    }
  }

  const bin = resolveAgyBinary();
  if (!bin) {
    return {
      available: false,
      status: null,
      stdout: "",
      stderr: "agy binary not found on PATH",
    };
  }

  const env = { ...process.env };
  if (targetHome) {
    if (isMutating) {
      fs.mkdirSync(targetHome, { recursive: true });
    }
    if (isMutating || fs.existsSync(targetHome)) {
      env.HOME = path.resolve(targetHome);
    }
  }

  const res = spawnSync(bin, args, {
    cwd: cwd || process.cwd(),
    env,
    encoding: "utf8",
    timeout: timeoutMs,
  });

  return {
    available: true,
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error ? res.error.message : null,
  };
}
