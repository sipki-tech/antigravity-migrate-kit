// Fence-aware Markdown utilities:
// - HTML comment stripping outside code fences
// - Bare @path -> @[label](path) rewriter with hard-block credential guard
// - Lossless >19.5 KB skill splitter into references/*.md
// - Semantic-port signal detector (!`cmd`, $ARGUMENTS, $0, Claude tool prose)

import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../constants.mjs";
import { isPathInside, slugifyKebab, stripBom } from "../fs-safe.mjs";
import { isHardBlockedPath } from "../security/allowlist.mjs";

/**
 * Splits markdown into line tokens annotated with `inFence`.
 * Rejects backtick info strings containing `` ` `` (CommonMark: inline ```` ```code``` ```` is NOT a fence).
 */
export function annotateCodeFences(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  let fenceChar = null;
  let fenceLen = 0;
  const annotated = [];

  for (const line of lines) {
    const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!fenceChar && openMatch) {
      const char = openMatch[1][0];
      const info = openMatch[2] || "";
      if (char === "`" && info.includes("`")) {
        annotated.push({ line, inFence: false, isFenceDelimiter: false });
        continue;
      }
      fenceChar = char;
      fenceLen = openMatch[1].length;
      annotated.push({ line, inFence: true, isFenceDelimiter: true });
      continue;
    }
    if (fenceChar) {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        annotated.push({ line, inFence: true, isFenceDelimiter: true });
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
      annotated.push({ line, inFence: true, isFenceDelimiter: false });
      continue;
    }
    annotated.push({ line, inFence: false, isFenceDelimiter: false });
  }
  return annotated;
}

export function stripHtmlCommentsOutsideFences(markdown) {
  const annotated = annotateCodeFences(markdown);
  const out = [];
  let inComment = false;

  for (const { line, inFence } of annotated) {
    if (inFence) {
      out.push(line);
      continue;
    }
    let cur = line;
    if (inComment) {
      const endIdx = cur.indexOf("-->");
      if (endIdx === -1) continue;
      cur = cur.slice(endIdx + 3);
      inComment = false;
    }
    cur = cur.replace(/<!--[\s\S]*?-->/g, "");
    const startIdx = cur.indexOf("<!--");
    if (startIdx !== -1) {
      cur = cur.slice(0, startIdx);
      inComment = true;
    }
    out.push(cur);
  }
  return out.join("\n");
}

function replaceOutsideInlineCode(line, replacer) {
  const parts = line.split(/(`[^`]*`)/g);
  return parts.map((p, idx) => (idx % 2 === 1 ? p : replacer(p))).join("");
}

/**
 * Rewrites Claude bare `@path/to/file` includes to Antigravity `@[label](path/to/file)`
 * while blocking credential paths and ignoring emails, @scope/pkg, and code fences/inline code.
 */
export function rewriteAtIncludes(
  markdown,
  { baseDir = null, homeDir = null, workspaceScoped = false, workspaceRoot = null } = {},
) {
  const annotated = annotateCodeFences(markdown);
  const rewrittenPaths = [];
  const blockedIncludes = [];
  const outsideWorkspaceIncludes = [];
  let expandedExtraBytes = 0;

  const outLines = annotated.map(({ line, inFence }) => {
    if (inFence) return line;
    return replaceOutsideInlineCode(line, (segment) =>
      segment.replace(
        /(^|[\s(])@((?:\.\.?\/|~\/|\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?=$|[\s),.;:])/g,
        (full, prefix, rawPath) => {
          if (
            !/^(?:\.\.?\/|~\/|\/)/.test(rawPath) &&
            !/\.(?:md|txt|json|yaml|yml|toml|rules)$/i.test(rawPath)
          ) {
            return full;
          }

          let candidate = rawPath;
          if (rawPath.startsWith("~/") && homeDir) {
            candidate = path.join(homeDir, rawPath.slice(2));
          } else if (path.isAbsolute(rawPath)) {
            candidate = rawPath;
          } else if (baseDir) {
            candidate = path.resolve(baseDir, rawPath);
          }

          // Hard-block check on lexical path AND realpath before reading or turning into active include!
          let realCand = candidate;
          try {
            if (fs.existsSync(candidate)) realCand = fs.realpathSync(candidate);
          } catch {
            realCand = candidate;
          }
          if (
            isHardBlockedPath(rawPath) ||
            isHardBlockedPath(candidate) ||
            isHardBlockedPath(realCand)
          ) {
            blockedIncludes.push(rawPath);
            return `${prefix}[blocked-credential-include-removed]`;
          }

          // Antigravity 1.5.32+ blocks workspace-scoped @[label](path) includes outside workspace root (~, ../, /).
          if (workspaceScoped) {
            const lexicalOutside = rawPath.startsWith("~/") || rawPath.startsWith("/") || rawPath.startsWith("../");
            const resolvedOutside = workspaceRoot ? !isPathInside(realCand, workspaceRoot) : false;
            if (lexicalOutside || resolvedOutside) {
              outsideWorkspaceIncludes.push(rawPath);
              return `${prefix}\`${rawPath}\``;
            }
          }

          const label = path.basename(rawPath);
          rewrittenPaths.push(rawPath);

          try {
            if (fs.existsSync(realCand) && fs.statSync(realCand).isFile()) {
              const incRaw = stripBom(fs.readFileSync(realCand, "utf8"));
              const withoutFm = incRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
              expandedExtraBytes += Buffer.byteLength(withoutFm, "utf8");
            }
          } catch {
            // Ignore unreadable includes during size estimation.
          }

          return `${prefix}@[${label}](${rawPath})`;
        },
      ),
    );
  });

  const body = outLines.join("\n");
  return {
    body,
    rewrittenPaths,
    blockedIncludes,
    outsideWorkspaceIncludes,
    bodyBytes: Buffer.byteLength(body, "utf8"),
    expandedBytes: Buffer.byteLength(body, "utf8") + expandedExtraBytes,
  };
}

const CORE_SECTION_PRIORITY_RE =
  /^(?:goal|overview|purpose|when to use|quick start|instructions|workflow|procedure|steps|the run|process|methodology|execution|usage|definition of done|constraints|guardrails|rules|safety|input parameters)$/i;

function splitByHeadingLevel(markdown, level) {
  const annotated = annotateCodeFences(markdown);
  const prefix = `${"#".repeat(level)} `;
  const sections = [];
  let curTitle = null;
  let curLines = [];

  for (const { line, inFence } of annotated) {
    if (!inFence && line.startsWith(prefix) && !line.startsWith(`${"#".repeat(level + 1)}`)) {
      sections.push({ title: curTitle, content: curLines.join("\n") });
      curTitle = line.slice(prefix.length).trim();
      curLines = [line];
    } else {
      curLines.push(line);
    }
  }
  sections.push({ title: curTitle, content: curLines.join("\n") });
  return sections;
}

function splitChunkByParagraphsOutsideFences(text, maxChunkBytes) {
  const annotated = annotateCodeFences(text);
  const chunks = [];
  let current = [];
  let currentBytes = 0;

  for (const { line, inFence } of annotated) {
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    const canBreak = !inFence && line.trim() === "";
    if (currentBytes + lineBytes > maxChunkBytes && current.length > 0 && !inFence) {
      chunks.push(current.join("\n").trimEnd());
      current = [];
      currentBytes = 0;
    }
    current.push(line);
    currentBytes += lineBytes;
    if (canBreak && currentBytes >= maxChunkBytes * 0.85) {
      chunks.push(current.join("\n").trimEnd());
      current = [];
      currentBytes = 0;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n").trimEnd());
  return chunks.filter(Boolean);
}

export function splitOversizedMarkdown(
  body,
  { maxBytes = LIMITS.SAFE_SKILL_SPLIT_BYTES, existingRefFiles = new Set() } = {},
) {
  const clean = String(body || "").replace(/\r\n/g, "\n");
  const initialBytes = Buffer.byteLength(clean, "utf8");
  if (initialBytes <= maxBytes) {
    return {
      wasSplit: false,
      body: clean,
      references: [],
      originalBytes: initialBytes,
      finalBytes: initialBytes,
    };
  }

  const usedNames = new Set(Array.from(existingRefFiles).map((n) => n.toLowerCase()));
  const nextRefFileName = (title, idx) => {
    const base = slugifyKebab(title || `section-${idx}`, `section-${idx}`);
    let name = `${base}.md`;
    let n = 2;
    while (usedNames.has(name.toLowerCase())) {
      name = `${base}-${n}.md`;
      n += 1;
    }
    usedNames.add(name.toLowerCase());
    return name;
  };

  let sections = splitByHeadingLevel(clean, 2);
  if (sections.length <= 2) {
    const h3 = splitByHeadingLevel(clean, 3);
    if (h3.length > sections.length) sections = h3;
  }

  const intro = sections[0]?.title === null ? sections[0].content : "";
  const titled = sections[0]?.title === null ? sections.slice(1) : sections;

  const kept = [];
  const extracted = [];
  const indexReserve = 2_000;
  const targetBudget = Math.max(4_000, maxBytes - indexReserve);

  let introText = intro;
  if (Buffer.byteLength(introText, "utf8") > targetBudget) {
    const introChunks = splitChunkByParagraphsOutsideFences(introText, Math.floor(targetBudget * 0.6));
    introText = introChunks[0] || "";
    for (let c = 1; c < introChunks.length; c += 1) {
      const fileName = nextRefFileName(`overview-part-${c + 1}`, c);
      extracted.push({
        fileName,
        title: `Overview (Part ${c + 1})`,
        content: `${introChunks[c].trim()}\n`,
      });
    }
  }

  let currentBytes = Buffer.byteLength(introText, "utf8");

  const annotatedSections = titled.map((sec, idx) => ({
    ...sec,
    idx,
    bytes: Buffer.byteLength(sec.content, "utf8"),
    isCore: CORE_SECTION_PRIORITY_RE.test(sec.title || ""),
  }));

  const staySet = new Set();
  const partialCoreContent = new Map();

  for (const sec of annotatedSections.filter((s) => s.isCore)) {
    if (currentBytes + sec.bytes + 2 <= targetBudget) {
      staySet.add(sec.idx);
      currentBytes += sec.bytes + 2;
      continue;
    }
    // If an oversized core section (e.g. `## The run`) has `### ` sub-headings, split at H3
    // so core steps stay in SKILL.md and only bulky sub-steps move to references/.
    const subParts = splitByHeadingLevel(sec.content, 3);
    if (subParts.length > 2) {
      const subLead = subParts[0]?.title === null ? subParts[0].content : "";
      const subItems = subParts[0]?.title === null ? subParts.slice(1) : subParts;
      const keptSubs = [];
      let subBytes = Buffer.byteLength(subLead, "utf8");
      if (currentBytes + subBytes + 2 <= targetBudget) {
        const subRefNotes = [];
        for (let si = 0; si < subItems.length; si += 1) {
          const item = subItems[si];
          const itemBytes = Buffer.byteLength(item.content, "utf8");
          if (currentBytes + subBytes + itemBytes + 4 <= targetBudget) {
            keptSubs.push(item.content);
            subBytes += itemBytes + 2;
          } else {
            const fileName = nextRefFileName(item.title || `${sec.title}-part-${si + 1}`, si + 1);
            extracted.push({
              fileName,
              title: item.title || `${sec.title} (Part ${si + 1})`,
              content: `${item.content.trim()}\n`,
            });
            subRefNotes.push(`### ${item.title || `Part ${si + 1}`}\n\nSee \`references/${fileName}\` via \`read_file\`.`);
          }
        }
        if (keptSubs.length > 0) {
          const assembledCore = [subLead.trimEnd(), ...keptSubs.map((s) => s.trimEnd()), ...subRefNotes]
            .filter(Boolean)
            .join("\n\n");
          partialCoreContent.set(sec.idx, assembledCore);
          staySet.add(sec.idx);
          currentBytes += Buffer.byteLength(assembledCore, "utf8") + 2;
        }
      }
    }
  }
  for (const sec of annotatedSections.filter((s) => !s.isCore)) {
    if (currentBytes + sec.bytes + 2 <= targetBudget) {
      staySet.add(sec.idx);
      currentBytes += sec.bytes + 2;
    }
  }

  for (const sec of annotatedSections) {
    if (staySet.has(sec.idx)) {
      kept.push(partialCoreContent.get(sec.idx) ?? sec.content);
    } else {
      const fileName = nextRefFileName(sec.title, sec.idx + 1);
      extracted.push({
        fileName,
        title: sec.title || `Section ${sec.idx + 1}`,
        content: `${sec.content.trim()}\n`,
      });
    }
  }

  if (titled.length === 0 && extracted.length === 0) {
    const chunks = splitChunkByParagraphsOutsideFences(clean, Math.floor(targetBudget * 0.7));
    introText = chunks[0] || "";
    for (let c = 1; c < chunks.length; c += 1) {
      const fileName = nextRefFileName(`reference-part-${c + 1}`, c);
      extracted.push({
        fileName,
        title: `Reference Part ${c + 1}`,
        content: `${chunks[c].trim()}\n`,
      });
    }
  }

  const refTableLines = [
    "## Bundled References",
    "",
    "Read the relevant file below with `read_file` when detailed tables, checklists, or examples are needed (split automatically for Antigravity's 24 KB `SKILL.md` cap):",
    "",
    ...extracted.map((r) => `- \`references/${r.fileName}\` — ${r.title}`),
  ];

  const assemble = (keptArr) =>
    [introText.trimEnd(), ...keptArr.map((k) => k.trimEnd()), refTableLines.join("\n")]
      .filter((p) => p.length > 0)
      .join("\n\n") + "\n";

  let finalBody = assemble(kept);
  while (Buffer.byteLength(finalBody, "utf8") > maxBytes && kept.length > 0) {
    const popped = kept.pop();
    const headingMatch = popped.match(/^#{2,3}\s+(.+)$/m);
    const title = headingMatch ? headingMatch[1].trim() : `Extra Reference ${extracted.length + 1}`;
    const fileName = nextRefFileName(title, extracted.length + 1);
    extracted.push({ fileName, title, content: `${popped.trim()}\n` });
    refTableLines.push(`- \`references/${fileName}\` — ${title}`);
    finalBody = assemble(kept);
  }

  // Final guarantee: if introText + refTable still exceeds maxBytes (e.g. giant intro + huge ref list),
  // extract introText into references/ so finalBytes ALWAYS fits <= maxBytes.
  if (Buffer.byteLength(finalBody, "utf8") > maxBytes && introText.trim().length > 0) {
    const refTableBytes = Buffer.byteLength(refTableLines.join("\n") + "\n\n", "utf8");
    const availForIntro = Math.max(512, maxBytes - refTableBytes - 200);
    const chunks = splitChunkByParagraphsOutsideFences(introText, availForIntro);
    if (chunks.length > 1) {
      introText = chunks[0];
      for (let c = 1; c < chunks.length; c += 1) {
        const fileName = nextRefFileName(`overview-extra-${c}`, c);
        extracted.push({
          fileName,
          title: `Overview (Extra Part ${c})`,
          content: `${chunks[c].trim()}\n`,
        });
        refTableLines.push(`- \`references/${fileName}\` — Overview (Extra Part ${c})`);
      }
      finalBody = assemble(kept);
    } else if (Buffer.byteLength(finalBody, "utf8") > maxBytes) {
      const fileName = nextRefFileName("overview", 0);
      extracted.unshift({
        fileName,
        title: "Overview",
        content: `${introText.trim()}\n`,
      });
      refTableLines.splice(4, 0, `- \`references/${fileName}\` — Overview`);
      introText = "";
      finalBody = assemble(kept);
    }
  }

  return {
    wasSplit: extracted.length > 0,
    body: finalBody,
    references: extracted,
    originalBytes: initialBytes,
    finalBytes: Buffer.byteLength(finalBody, "utf8"),
  };
}

const NEGATIVE_TOOL_DISCLAIMER_RE =
  /\b(?:never|no|not|without|avoid|forbid\w*|don't|do\s+not|replaces?|instead\s+of)\b/i;

export function detectSemanticPortSignals(markdown) {
  const annotated = annotateCodeFences(markdown);
  const signals = new Set();

  for (const { line, inFence, isFenceDelimiter } of annotated) {
    if (isFenceDelimiter && /^\s*`{3,}!/.test(line)) {
      signals.add("shell-preinjection-block");
    }
    if (!inFence) {
      if (/!`[^`]+`/.test(line)) signals.add("shell-preinjection-inline");
      if (/\$ARGUMENTS\b|\$[0-9]\b/.test(line)) signals.add("claude-positional-arguments");
      if (/\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT|PROJECT_DIR)\}/.test(line)) {
        signals.add("claude-path-variables");
      }
      if (/\b(?:WebFetch|MultiEdit|TodoWrite|AskUserQuestion)\b|`(?:Grep|Glob)`/.test(line)) {
        signals.add("claude-tool-prose-reference");
      }
      if (
        /\b(?:grep_search|semantic_search)\b/.test(line) &&
        !NEGATIVE_TOOL_DISCLAIMER_RE.test(line)
      ) {
        signals.add("claude-tool-prose-reference");
      }
    }
  }

  return Array.from(signals);
}
