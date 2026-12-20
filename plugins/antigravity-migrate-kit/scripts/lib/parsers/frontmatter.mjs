// Zero-dependency YAML frontmatter parser & canonical Antigravity serializer.
// Supports nested maps (metadata.type), block scalars (>-, |, |-), block & flow
// sequences, YAML 1.2 inline # comment stripping, and Go yaml.v3-safe serialization.

import { stripBom } from "../fs-safe.mjs";

const YAML_KV_RE = /^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*)|\s*)$/;

export function stripInlineYamlComment(val) {
  const s = String(val);
  let quote = null;
  let escape = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (escape) {
        escape = false;
      } else if (quote === '"' && ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function parseScalar(raw) {
  const trimmed = stripInlineYamlComment(raw).trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    if (trimmed[0] === '"') {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = "";
    let quote = null;
    let escape = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote) {
        cur += ch;
        if (escape) escape = false;
        else if (quote === '"' && ch === "\\") escape = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === ",") {
        items.push(parseScalar(cur));
        cur = "";
        continue;
      }
      cur += ch;
    }
    if (cur.trim() !== "") items.push(parseScalar(cur));
    return items;
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === " ") n += 1;
  return n;
}

function parseBlockScalar(lines, startIdx, parentIndent, indicator) {
  const folded = indicator.startsWith(">");
  const keepTrailing = indicator.endsWith("+");
  const explicitIndentMatch = indicator.match(/[1-9]/);
  const explicitIndent = explicitIndentMatch ? Number.parseInt(explicitIndentMatch[0], 10) : null;
  const collected = [];
  let blockIndent = explicitIndent !== null ? parentIndent + explicitIndent : null;
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      collected.push("");
      i += 1;
      continue;
    }
    const ind = indentOf(line);
    if (ind <= parentIndent) break;
    if (blockIndent === null) blockIndent = ind;
    collected.push(line.slice(Math.min(blockIndent, ind)));
    i += 1;
  }

  let value;
  if (folded) {
    const parts = [];
    let para = [];
    for (const l of collected) {
      if (l === "") {
        if (para.length) {
          parts.push(para.join(" "));
          para = [];
        }
        parts.push("");
      } else {
        para.push(l.trim());
      }
    }
    if (para.length) parts.push(para.join(" "));
    value = parts.join("\n");
  } else {
    value = collected.join("\n");
  }

  if (!keepTrailing) value = value.replace(/\n+$/, "");
  return { value, nextIdx: i };
}

function parseYamlLines(lines, startIdx, minIndent) {
  let i = startIdx;
  while (i < lines.length && (lines[i].trim() === "" || lines[i].trim().startsWith("#"))) {
    i += 1;
  }
  if (i >= lines.length) return { value: {}, nextIdx: i };

  const firstTrim = lines[i].trim();
  const isSeq = firstTrim === "-" || firstTrim.startsWith("- ");

  if (isSeq) {
    const arr = [];
    const seqIndent = indentOf(lines[i]);
    while (i < lines.length) {
      if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) {
        i += 1;
        continue;
      }
      const ind = indentOf(lines[i]);
      if (ind < seqIndent || ind < minIndent) break;
      const trimmed = lines[i].trim();
      if (!(trimmed === "-" || trimmed.startsWith("- "))) break;

      const rest = trimmed.slice(1).trim();
      if (rest === "") {
        const child = parseYamlLines(lines, i + 1, seqIndent + 1);
        arr.push(child.value);
        i = child.nextIdx;
        continue;
      }

      // Require whitespace or EOL after ':' so "- https://example.com" stays a scalar!
      const kvMatch = rest.match(YAML_KV_RE);
      if (kvMatch && !rest.startsWith('"') && !rest.startsWith("'")) {
        const itemObj = {};
        const key = kvMatch[1];
        const valRaw = (kvMatch[2] || "").trim();
        const cleanedVal = stripInlineYamlComment(valRaw).trim();
        if (/^[>|][1-9]?[+-]?$/.test(cleanedVal)) {
          const blk = parseBlockScalar(lines, i + 1, seqIndent + 1, cleanedVal);
          itemObj[key] = blk.value;
          i = blk.nextIdx;
        } else if (cleanedVal === "") {
          const child = parseYamlLines(lines, i + 1, seqIndent + 2);
          itemObj[key] = child.value;
          i = child.nextIdx;
        } else {
          itemObj[key] = parseScalar(valRaw);
          i += 1;
        }

        while (i < lines.length) {
          if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) {
            i += 1;
            continue;
          }
          const sibInd = indentOf(lines[i]);
          if (sibInd <= seqIndent) break;
          const sibTrim = lines[i].trim();
          const sibKv = sibTrim.match(YAML_KV_RE);
          if (!sibKv) break;
          const sk = sibKv[1];
          const svRaw = (sibKv[2] || "").trim();
          const svClean = stripInlineYamlComment(svRaw).trim();
          if (/^[>|][1-9]?[+-]?$/.test(svClean)) {
            const blk = parseBlockScalar(lines, i + 1, sibInd, svClean);
            itemObj[sk] = blk.value;
            i = blk.nextIdx;
          } else if (svClean === "") {
            const child = parseYamlLines(lines, i + 1, sibInd + 1);
            itemObj[sk] = child.value;
            i = child.nextIdx;
          } else {
            itemObj[sk] = parseScalar(svRaw);
            i += 1;
          }
        }
        arr.push(itemObj);
        continue;
      }

      arr.push(parseScalar(rest));
      i += 1;
    }
    return { value: arr, nextIdx: i };
  }

  const obj = {};
  const mapIndent = indentOf(lines[i]);
  while (i < lines.length) {
    if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) {
      i += 1;
      continue;
    }
    const ind = indentOf(lines[i]);
    if (ind < mapIndent || ind < minIndent) break;
    if (ind > mapIndent) {
      i += 1;
      continue;
    }

    const trimmed = lines[i].trim();
    const kv = trimmed.match(YAML_KV_RE);
    if (!kv) {
      i += 1;
      continue;
    }
    const key = kv[1];
    const valRaw = (kv[2] || "").trim();
    const cleanedValRaw = stripInlineYamlComment(valRaw).trim();

    if (/^[>|][1-9]?[+-]?$/.test(cleanedValRaw)) {
      const blk = parseBlockScalar(lines, i + 1, mapIndent, cleanedValRaw);
      obj[key] = blk.value;
      i = blk.nextIdx;
    } else if (cleanedValRaw === "") {
      let peek = i + 1;
      while (peek < lines.length && (lines[peek].trim() === "" || lines[peek].trim().startsWith("#"))) {
        peek += 1;
      }
      if (peek < lines.length && indentOf(lines[peek]) > mapIndent) {
        const child = parseYamlLines(lines, peek, mapIndent + 1);
        obj[key] = child.value;
        i = child.nextIdx;
      } else if (
        peek < lines.length &&
        indentOf(lines[peek]) === mapIndent &&
        (lines[peek].trim() === "-" || lines[peek].trim().startsWith("- "))
      ) {
        const child = parseYamlLines(lines, peek, mapIndent);
        obj[key] = child.value;
        i = child.nextIdx;
      } else {
        obj[key] = null;
        i += 1;
      }
    } else {
      obj[key] = parseScalar(valRaw);
      i += 1;
    }
  }

  return { value: obj, nextIdx: i };
}

export function splitFrontmatter(raw) {
  const normalized = stripBom(String(raw || "")).replace(/\r\n/g, "\n");
  // Handle empty frontmatter `---\n---` before any later `---` horizontal rules in the body!
  const emptyMatch = normalized.match(/^---[ \t]*\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (emptyMatch) {
    return {
      hasFrontmatter: true,
      frontmatterRaw: "",
      data: {},
      body: emptyMatch[1] !== undefined ? emptyMatch[1] : "",
    };
  }
  const match = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!match) {
    return {
      hasFrontmatter: false,
      frontmatterRaw: "",
      data: {},
      body: normalized,
    };
  }
  const fmRaw = match[1];
  const body = match[2] !== undefined ? match[2] : "";
  const lines = fmRaw.split("\n");
  const parsed = parseYamlLines(lines, 0, 0);
  return {
    hasFrontmatter: true,
    frontmatterRaw: fmRaw,
    data: parsed.value && typeof parsed.value === "object" ? parsed.value : {},
    body,
  };
}

function formatYamlScalar(val, { forceQuote = false } = {}) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const s = String(val);
  const needsQuote =
    forceQuote ||
    s === "" ||
    /^[\s]|[\s]$/.test(s) ||
    /^[-?]\s/.test(s) ||
    /^(?:---|\.\.\.)$/.test(s) ||
    /[:#{}[\],&*?|>!%@`"'\\]/.test(s) ||
    /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(s);
  return needsQuote ? JSON.stringify(s) : s;
}

function serializeYamlEntry(key, val, indent = 0) {
  const pad = " ".repeat(indent);
  if (val === undefined) return [];
  if (Array.isArray(val)) {
    if (val.length === 0) return [`${pad}${key}: []`];
    const lines = [`${pad}${key}:`];
    for (const item of val) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item);
        if (entries.length === 0) {
          lines.push(`${pad}  - {}`);
        } else {
          const [fk, fv] = entries[0];
          const firstRendered = serializeYamlEntry(fk, fv, 0)
            .flatMap((line) => line.split("\n"));
          lines.push(`${pad}  - ${firstRendered[0]}`);
          for (let j = 1; j < firstRendered.length; j += 1) {
            lines.push(`${pad}    ${firstRendered[j]}`);
          }
          for (let e = 1; e < entries.length; e += 1) {
            const [ek, ev] = entries[e];
            lines.push(...serializeYamlEntry(ek, ev, indent + 4));
          }
        }
      } else {
        lines.push(`${pad}  - ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }

  if (val && typeof val === "object") {
    const entries = Object.entries(val);
    if (entries.length === 0) return [`${pad}${key}: {}`];
    const lines = [`${pad}${key}:`];
    for (const [ck, cv] of entries) {
      lines.push(...serializeYamlEntry(ck, cv, indent + 2));
    }
    return lines;
  }

  const forceQuote = key === "globs" || key === "glob";
  if (typeof val === "string" && val.includes("\n") && !forceQuote) {
    const rawLines = val.split("\n");
    const firstNonEmpty = rawLines.find((l) => l.length > 0) || "";
    const indicator = /^\s/.test(firstNonEmpty) ? "|-2" : "|-";
    return [
      `${pad}${key}: ${indicator}`,
      ...rawLines.map((line) => (line === "" ? "" : `${pad}  ${line}`)),
    ];
  }

  // Always emit safe JSON-quoted scalar for single-line strings >90 chars or globs (Go yaml.v3 safe!).
  return [
    `${pad}${key}: ${formatYamlScalar(val, {
      forceQuote: forceQuote || (typeof val === "string" && val.length > 90),
    })}`,
  ];
}

export function stringifyFrontmatter(obj) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    lines.push(...serializeYamlEntry(k, v, 0));
  }
  lines.push("---");
  return lines.join("\n");
}

export function composeMarkdown(frontmatterObj, body) {
  const cleanBody = String(body || "").replace(/^\n+/, "");
  if (!frontmatterObj || Object.keys(frontmatterObj).length === 0) {
    return cleanBody.endsWith("\n") ? cleanBody : `${cleanBody}\n`;
  }
  const fm = stringifyFrontmatter(frontmatterObj);
  const full = `${fm}\n\n${cleanBody}`;
  return full.endsWith("\n") ? full : `${full}\n`;
}
