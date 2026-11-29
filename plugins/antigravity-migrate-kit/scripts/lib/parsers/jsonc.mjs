// Zero-dependency BOM-aware JSONC & strict RFC 8259 JSON parser.

import { stripBom } from "../fs-safe.mjs";

/**
 * Strips // line comments, /* block comments * /, and trailing commas outside
 * double-quoted JSON strings.
 */
export function stripJsonc(raw) {
  const s = stripBom(String(raw || ""));
  let out = "";
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Second pass: remove trailing commas before } or ] outside strings.
  let clean = "";
  inString = false;
  escape = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      clean += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === "}" || out[k] === "]") {
        continue;
      }
    }
    clean += ch;
  }

  return clean;
}

export function parseJsonc(raw, label = "input") {
  const cleaned = stripJsonc(raw);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Failed to parse JSON/JSONC (${label}): ${err.message}`);
  }
}

export function parseStrictJson(raw, label = "input") {
  if (typeof raw === "string" && raw.charCodeAt(0) === 0xfeff) {
    throw new Error(`Strict JSON error (${label}): UTF-8 BOM is forbidden`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Strict JSON error (${label}): ${err.message}`);
  }
}
