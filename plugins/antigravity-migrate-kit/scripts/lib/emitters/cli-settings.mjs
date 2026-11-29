// Non-destructive merger for ~/.gemini/antigravity-cli/settings.json.
// Enforces broken+live symlink refusal (#1275), write-guard before mkdir, mode 0600, atomic rename.

import fs from "node:fs";
import { readTextUtf8, writeJsonAtomic } from "../fs-safe.mjs";
import { parseJsonc } from "../parsers/jsonc.mjs";

export function mergeCliSettingsPermissions(
  settingsPath,
  patch,
  { writePolicy = {}, dryRun = false } = {},
) {
  let lst = null;
  try {
    lst = fs.lstatSync(settingsPath);
  } catch {
    lst = null;
  }

  if (lst && lst.isSymbolicLink()) {
    throw new Error(
      `SYMLINK REFUSAL (#1275): ${settingsPath} is a symlink. Refusing to overwrite a symlinked Antigravity settings.json.`,
    );
  }

  const existed = Boolean(lst);
  const result = {
    settingsPath,
    existed,
    added: { allow: [], ask: [], deny: [] },
    skippedExisting: { allow: [], ask: [], deny: [] },
    changed: false,
  };

  let current = {};
  if (existed) {
    current = parseJsonc(readTextUtf8(settingsPath), settingsPath) || {};
  }

  const next = structuredClone(current);
  if (!next.permissions || typeof next.permissions !== "object") {
    next.permissions = {};
  }

  for (const bucket of ["deny", "ask", "allow"]) {
    const incoming = Array.isArray(patch?.[bucket]) ? patch[bucket] : [];
    if (incoming.length === 0) continue;
    const existingArr = Array.isArray(next.permissions[bucket]) ? [...next.permissions[bucket]] : [];
    const existingSet = new Set(existingArr);

    for (const rule of incoming) {
      if (existingSet.has(rule)) {
        result.skippedExisting[bucket].push(rule);
      } else {
        existingArr.push(rule);
        existingSet.add(rule);
        result.added[bucket].push(rule);
        result.changed = true;
      }
    }
    next.permissions[bucket] = existingArr;
  }

  // Note: writeJsonAtomic checks assertSafeWritePath BEFORE creating parent dirs!
  if (!dryRun && result.changed) {
    writeJsonAtomic(settingsPath, next, { mode: 0o600, writePolicy });
  }

  return result;
}
