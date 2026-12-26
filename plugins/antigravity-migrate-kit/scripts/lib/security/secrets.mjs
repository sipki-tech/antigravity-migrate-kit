// Secret detection, MCP variables[] extraction, and Zero-Secret Leak Gate.
// NEVER logs, prints, or persists any literal secret value.

import fs from "node:fs";
import path from "node:path";
import { isHardBlockedPath } from "./allowlist.mjs";

const SECRET_KEY_RE =
  /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|PERSONAL[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|AUTHORIZATION|COOKIE|CREDENTIAL|BEARER|SIGNING[_-]?KEY|CLIENT[_-]?SECRET|X[_-]?API[_-]?KEY|X[_-]?AUTH[_-]?TOKEN)/i;

const KNOWN_SECRET_PREFIXES = [
  { name: "openai-or-anthropic-key", re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "gitlab-pat", re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g },
  { name: "slack-token", re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g },
  { name: "atlassian-token", re: /\bATATT[0-9A-Za-z_-]{20,}\b/g },
  { name: "digitalocean-token", re: /\bdop_v1_[a-f0-9]{32,}\b/gi },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "private-key-pem", re: new RegExp("-----BEGIN (?:[A-Z ]+ )?PRI" + "VATE KEY-----", "g") },
  { name: "jwt-token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

const PLACEHOLDER_ONLY_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const CLAUDE_ENV_PLACEHOLDER_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const AUTH_SCHEME_RE = /^(Bearer|Basic|Token|ApiKey)\s+(.+)$/i;

const DOC_PLACEHOLDER_VALUE_RE =
  /^(?:<[^>]+>|\[[^\]]+\]|your[-_].*|example.*|changeme|placeholder|redacted|\.\.\.|…|token|jwt|api[-_]?key|secret|password|null|undefined|true|false|\$\{[^}]+\}|xxx+|(?:access[-_]?id|client[-_]?id|user(?:name)?):(?:secret|password|pass|token))$|(?:x{5,}|\*{5,})/i;

const BINARY_OR_SKIP_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".pyc",
  ".pyo",
  ".so",
  ".dylib",
  ".dll",
  ".whl",
]);

export function shannonEntropy(str) {
  if (!str || str.length === 0) return 0;
  const freq = new Map();
  for (const ch of str) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / str.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function isSecretKeyName(key) {
  return SECRET_KEY_RE.test(String(key || ""));
}

export function isLikelyNonSecretValue(val) {
  const s = String(val || "").trim();
  if (!s) return true;
  if (PLACEHOLDER_ONLY_RE.test(s)) return true;
  if (/^(true|false|yes|no|off|on|always|never|\d+)$/i.test(s)) return true;
  if (/^https?:\/\/[^@\s]+$/i.test(s) && !/[?&](?:token|key|secret|api_key|access_token|auth)=/i.test(s)) {
    return true;
  }
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\)[^\s]+$/.test(s)) return true;
  return false;
}

export function detectSecretInValue(val, keyHint = "") {
  const s = String(val || "").trim();
  if (!s || PLACEHOLDER_ONLY_RE.test(s)) return null;

  const authMatch = s.match(AUTH_SCHEME_RE);
  if (authMatch && PLACEHOLDER_ONLY_RE.test(authMatch[2].trim())) {
    return null;
  }

  for (const pat of KNOWN_SECRET_PREFIXES) {
    pat.re.lastIndex = 0;
    if (pat.re.test(s)) return pat.name;
  }

  if (authMatch) {
    const tokenPart = authMatch[2].trim();
    if (tokenPart.length >= 8 && !PLACEHOLDER_ONLY_RE.test(tokenPart)) {
      return `auth-${authMatch[1].toLowerCase()}`;
    }
  }

  if (isSecretKeyName(keyHint) && !isLikelyNonSecretValue(s)) {
    return "secret-key-name";
  }

  // High-entropy token check (includes Base64 + and = characters).
  if (
    s.length >= 24 &&
    !/\s/.test(s) &&
    !isLikelyNonSecretValue(s) &&
    /^[A-Za-z0-9._/+=~-]+$/.test(s) &&
    shannonEntropy(s) >= 4.3 &&
    /[A-Z]/.test(s) &&
    /[a-z]/.test(s) &&
    /[0-9]/.test(s)
  ) {
    return "high-entropy-token";
  }

  return null;
}

export function toEnvVarName(serverName, keyName) {
  const srv = String(serverName || "MCP")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const key = String(keyName || "TOKEN")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (key.startsWith(`${srv}_`)) return key;
  return `${srv}_${key}`.replace(/_+/g, "_");
}

function addVariable(variablesMap, name, title, description) {
  if (!variablesMap.has(name)) {
    variablesMap.set(name, { name, title, description });
  }
  return name;
}

function allocateVariable(variablesMap, baseName, title, description) {
  if (!variablesMap.has(baseName)) {
    variablesMap.set(baseName, { name: baseName, title, description });
    return baseName;
  }
  let idx = 2;
  while (variablesMap.has(`${baseName}_${idx}`)) idx += 1;
  const uniqueName = `${baseName}_${idx}`;
  variablesMap.set(uniqueName, { name: uniqueName, title, description });
  return uniqueName;
}

function rewriteClaudeEnvPlaceholders(str, serverName, variablesMap, redactedLocations, field) {
  if (typeof str !== "string") return str;
  let changed = false;
  const out = str.replace(CLAUDE_ENV_PLACEHOLDER_RE, (full, varName) => {
    if (varName === "PLUGIN_ROOT" || varName === "PLUGIN_DATA") return full;
    if (varName === "CLAUDE_PLUGIN_ROOT") return "${PLUGIN_ROOT}";
    if (varName === "CLAUDE_PLUGIN_DATA") return "${PLUGIN_DATA}";
    changed = true;
    addVariable(
      variablesMap,
      varName,
      `${serverName}: ${varName}`,
      `Migrated from ${field} in Claude MCP server "${serverName}".`,
    );
    return `\${${varName}}`;
  });
  if (changed) {
    redactedLocations.push({ field, reason: "claude-env-placeholder" });
  }
  return out;
}

function sanitizeUrlString(rawUrl, fieldName, serverName, variablesMap, redactedLocations) {
  let u = rewriteClaudeEnvPlaceholders(rawUrl, serverName, variablesMap, redactedLocations, fieldName);

  // 1. Userinfo password (works even when host contains ${VAR} and new URL() would throw!)
  u = u.replace(/^(https?:\/\/[^/:@\s]+:)([^@\s]+)(@)/i, (full, pre, rawPass, at) => {
    if (PLACEHOLDER_ONLY_RE.test(rawPass)) return full;
    const varName = allocateVariable(
      variablesMap,
      toEnvVarName(serverName, "URL_PASSWORD"),
      `${serverName} URL Password`,
      `Redacted URL password from MCP server "${serverName}".`,
    );
    redactedLocations.push({ field: `${fieldName}.password`, varName, reason: "url-password" });
    return `${pre}\${${varName}}${at}`;
  });

  // 2. Query string parameters (operates directly on raw query string so URL-encoded secrets %2B/%2F/%3D are always redacted!)
  const qIdx = u.indexOf("?");
  if (qIdx !== -1) {
    const hashIdx = u.indexOf("#", qIdx);
    const base = u.slice(0, qIdx + 1);
    const rawQuery = hashIdx === -1 ? u.slice(qIdx + 1) : u.slice(qIdx + 1, hashIdx);
    const suffix = hashIdx === -1 ? "" : u.slice(hashIdx);

    const rebuilt = rawQuery
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq === -1) return pair;
        const rk = pair.slice(0, eq);
        const rv = pair.slice(eq + 1);
        let decodedKey = rk;
        let decodedVal = rv;
        try {
          decodedKey = decodeURIComponent(rk);
          decodedVal = decodeURIComponent(rv);
        } catch {
          // Keep raw when non-percent-encoded (e.g., ${VAR}).
        }
        const reason = detectSecretInValue(decodedVal, decodedKey);
        if (reason) {
          const varName = allocateVariable(
            variablesMap,
            toEnvVarName(serverName, decodedKey),
            `${serverName} ${decodedKey}`,
            `Redacted query credential "${decodedKey}" from MCP server "${serverName}" URL.`,
          );
          redactedLocations.push({ field: `${fieldName}.query.${decodedKey}`, varName, reason });
          return `${rk}=\${${varName}}`;
        }
        return pair;
      })
      .join("&");

    u = `${base}${rebuilt}${suffix}`;
  }

  return u;
}

/**
 * Sanitizes a single MCP server configuration, replacing literal secrets and
 * ${env:VAR} placeholders with Antigravity per-server variables[].
 * Handles headers, env, url, serverUrl, oauth, and args (flags + URL args).
 */
export function extractSecretsFromMcpServer(serverName, cfg) {
  const sanitized = structuredClone(cfg || {});
  const variablesMap = new Map();
  const redactedLocations = [];
  const warnings = [];

  // Preserve any pre-existing variables[] definitions on the server config.
  if (Array.isArray(sanitized.variables)) {
    for (const v of sanitized.variables) {
      if (v && typeof v === "object" && typeof v.name === "string" && v.name.trim()) {
        addVariable(
          variablesMap,
          v.name.trim(),
          typeof v.title === "string" && v.title.trim() ? v.title.trim() : `${serverName}: ${v.name.trim()}`,
          typeof v.description === "string" ? v.description : "",
        );
      }
    }
  }

  // 0. Command & cwd placeholder checks
  if (typeof sanitized.command === "string") {
    sanitized.command = rewriteClaudeEnvPlaceholders(
      sanitized.command,
      serverName,
      variablesMap,
      redactedLocations,
      "command",
    );
  }
  if (typeof sanitized.cwd === "string") {
    const cwdEnvRe = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
    let m;
    while ((m = cwdEnvRe.exec(sanitized.cwd)) !== null) {
      const vn = m[1];
      if (vn === "PLUGIN_ROOT" || vn === "PLUGIN_DATA" || vn === "CLAUDE_PLUGIN_ROOT" || vn === "CLAUDE_PLUGIN_DATA") {
        continue;
      }
      warnings.push({
        code: "MCP_ENV_IN_CWD_UNSUPPORTED",
        server: serverName,
        message: `MCP server "${serverName}" uses \${${vn}} in "cwd"; Antigravity does not expand user variables inside cwd.`,
      });
      break;
    }
  }

  // 1. Headers
  if (sanitized.headers && typeof sanitized.headers === "object") {
    for (const [hk, hv] of Object.entries(sanitized.headers)) {
      if (typeof hv !== "string") continue;
      const val = rewriteClaudeEnvPlaceholders(
        hv,
        serverName,
        variablesMap,
        redactedLocations,
        `headers.${hk}`,
      );
      const reason = detectSecretInValue(val, hk);
      if (reason) {
        const authMatch = val.match(AUTH_SCHEME_RE);
        const varName = allocateVariable(
          variablesMap,
          toEnvVarName(
            serverName,
            authMatch && hk.toLowerCase() === "authorization" ? "AUTH_TOKEN" : hk,
          ),
          `${serverName} ${hk}`,
          `Redacted credential from MCP server "${serverName}" header "${hk}". Enter in /plugin.`,
        );
        sanitized.headers[hk] = authMatch ? `${authMatch[1]} \${${varName}}` : `\${${varName}}`;
        redactedLocations.push({ field: `headers.${hk}`, varName, reason });
      } else {
        sanitized.headers[hk] = val;
      }
    }
  }

  // 2. Env
  if (sanitized.env && typeof sanitized.env === "object") {
    for (const [ek, ev] of Object.entries(sanitized.env)) {
      if (ek === "PLUGIN_ROOT" || ek === "PLUGIN_DATA") {
        delete sanitized.env[ek];
        continue;
      }
      if (typeof ev !== "string") continue;
      const val = rewriteClaudeEnvPlaceholders(
        ev,
        serverName,
        variablesMap,
        redactedLocations,
        `env.${ek}`,
      );
      const reason = detectSecretInValue(val, ek);
      if (reason) {
        const varName = allocateVariable(
          variablesMap,
          toEnvVarName(serverName, ek),
          `${serverName} ${ek}`,
          `Redacted secret from MCP server "${serverName}" env "${ek}". Enter in /plugin.`,
        );
        sanitized.env[ek] = `\${${varName}}`;
        redactedLocations.push({ field: `env.${ek}`, varName, reason });
      } else {
        sanitized.env[ek] = val;
      }
    }
  }

  // 3. URL & legacy serverUrl
  for (const urlKey of ["url", "serverUrl"]) {
    if (typeof sanitized[urlKey] === "string") {
      sanitized[urlKey] = sanitizeUrlString(
        sanitized[urlKey],
        urlKey,
        serverName,
        variablesMap,
        redactedLocations,
      );
    }
  }

  // 4. OAuth block (e.g. clientSecret, token)
  if (sanitized.oauth && typeof sanitized.oauth === "object") {
    for (const [ok, ov] of Object.entries(sanitized.oauth)) {
      if (typeof ov !== "string") continue;
      const val = rewriteClaudeEnvPlaceholders(
        ov,
        serverName,
        variablesMap,
        redactedLocations,
        `oauth.${ok}`,
      );
      const reason = detectSecretInValue(val, ok);
      if (reason) {
        const varName = allocateVariable(
          variablesMap,
          toEnvVarName(serverName, `OAUTH_${ok}`),
          `${serverName} OAuth ${ok}`,
          `Redacted OAuth credential "${ok}" from MCP server "${serverName}".`,
        );
        sanitized.oauth[ok] = `\${${varName}}`;
        redactedLocations.push({ field: `oauth.${ok}`, varName, reason });
      } else {
        sanitized.oauth[ok] = val;
      }
    }
  }

  // 5. Args (flags, URLs, and raw positional tokens)
  if (Array.isArray(sanitized.args)) {
    const newArgs = [];
    for (let i = 0; i < sanitized.args.length; i += 1) {
      let arg = sanitized.args[i];
      if (typeof arg !== "string") {
        newArgs.push(arg);
        continue;
      }
      arg = rewriteClaudeEnvPlaceholders(
        arg,
        serverName,
        variablesMap,
        redactedLocations,
        `args[${i}]`,
      );
      if (/^https?:\/\//i.test(arg)) {
        arg = sanitizeUrlString(arg, `args[${i}]`, serverName, variablesMap, redactedLocations);
        newArgs.push(arg);
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (arg.startsWith("-") && eqIdx > 1) {
        const flagKey = arg.slice(0, eqIdx).replace(/^-+/, "");
        const flagVal = arg.slice(eqIdx + 1);
        const reason = detectSecretInValue(flagVal, flagKey);
        if (reason) {
          const varName = allocateVariable(
            variablesMap,
            toEnvVarName(serverName, flagKey),
            `${serverName} ${flagKey}`,
            `Redacted secret flag from MCP server "${serverName}" args.`,
          );
          newArgs.push(`${arg.slice(0, eqIdx)}=\${${varName}}`);
          redactedLocations.push({ field: `args[${i}]`, varName, reason });
          continue;
        }
      }
      const prevFlag = i > 0 && typeof sanitized.args[i - 1] === "string" ? sanitized.args[i - 1] : "";
      if (prevFlag.startsWith("-") && (isSecretKeyName(prevFlag) || /header/i.test(prevFlag))) {
        const colonIdx = arg.indexOf(":");
        if (/header/i.test(prevFlag) && colonIdx > 0) {
          const hKey = arg.slice(0, colonIdx).trim();
          const hVal = arg.slice(colonIdx + 1).trim();
          const hReason = detectSecretInValue(hVal, hKey);
          if (hReason) {
            const authMatch = hVal.match(AUTH_SCHEME_RE);
            const varName = allocateVariable(
              variablesMap,
              toEnvVarName(serverName, hKey),
              `${serverName} ${hKey}`,
              `Redacted secret header arg in MCP server "${serverName}".`,
            );
            newArgs.push(
              authMatch ? `${hKey}: ${authMatch[1]} \${${varName}}` : `${hKey}: \${${varName}}`,
            );
            redactedLocations.push({ field: `args[${i}]`, varName, reason: hReason });
            continue;
          }
        }
        const reason = detectSecretInValue(arg, prevFlag);
        if (reason) {
          const flagKey = prevFlag.replace(/^-+/, "");
          const varName = allocateVariable(
            variablesMap,
            toEnvVarName(serverName, flagKey),
            `${serverName} ${flagKey}`,
            `Redacted secret arg after "${prevFlag}" in MCP server "${serverName}".`,
          );
          newArgs.push(`\${${varName}}`);
          redactedLocations.push({ field: `args[${i}]`, varName, reason });
          continue;
        }
      }
      // Raw positional token matching known prefixes or high-entropy.
      const rawReason = detectSecretInValue(arg, "");
      if (rawReason) {
        const varName = allocateVariable(
          variablesMap,
          toEnvVarName(serverName, `ARG_${i}_SECRET`),
          `${serverName} Secret Arg ${i}`,
          `Redacted positional secret arg from MCP server "${serverName}".`,
        );
        newArgs.push(`\${${varName}}`);
        redactedLocations.push({ field: `args[${i}]`, varName, reason: rawReason });
        continue;
      }
      newArgs.push(arg);
    }
    sanitized.args = newArgs;
  }

  const variables = Array.from(variablesMap.values());
  if (variables.length > 0) {
    sanitized.variables = variables;
  }

  return {
    sanitizedCfg: sanitized,
    variables,
    redactedLocations,
    warnings,
  };
}

const BENIGN_TOKEN_OR_SECRET_KEY_RE =
  /^(?:max|min|total|prompt|completion|context|input|output|budget|remaining|used)?[_-]?(?:tokens?|token[_-]?(?:count|limit|budget|type|name|kind|len|length)|secret[_-]?(?:name|key[_-]?name|ref|path|file|env|var|id))$/i;

const JS_CODE_VALUE_RE =
  /^(?:process\.env\.|env\.|config\.|opts\.|options\.|args\.|input\.|req\.|ctx\.|this\.|window\.|globalThis\.|import\.meta\.)/i;

/**
 * Zero-Secret Leak Gate: scans generated text globally & case-insensitively
 * for literal credentials, auth headers, secret keys, .env/YAML/shell assignments, and URL credentials.
 * Never returns the leaked secret value itself.
 */
export function scanTextForSecrets(text, fileLabel, startLineNo = 1) {
  const leaks = [];
  const lines = String(text || "").split(/\r?\n/);

  const authHeaderRe =
    /["']?Authorization["']?\s*:\s*["']?(Bearer|Basic|Token|ApiKey)\s+([^"'\s,`]+)/gi;
  const kvSecretRe =
    /["']([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|personal[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|x-api-key|x-auth-token|password|passwd|cookie|signing[_-]?key|[_-]token|[_-]secret|token|secret))["']\s*:\s*["']([^"']+)["']/gi;
  const envYamlSecretRe =
    /(?:^|\s)(?:export\s+)?([A-Z][A-Z0-9_]*(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_PRIVATE_KEY|_ACCESS_KEY)|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|GITHUB_TOKEN|API_TOKEN|BOT_TOKEN|SLACK_TOKEN|NPM_TOKEN|WEBHOOK_SECRET|JWT_SECRET|APP_SECRET|CLIENT_SECRET)\s*[:=]\s*["']?([^\s"'`#;,)}{]+)["']?/g;
  const urlPassRe = /https?:\/\/[^/:\s@]+:([^@\s"'`]+)@[^\s"'`]+/gi;
  const urlQuerySecretRe =
    /[?&](api[_-]?key|token|access[_-]?token|secret|auth[_-]?token|password)=([^&#\s"'`]+)/gi;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = startLineNo + idx;

    for (const pat of KNOWN_SECRET_PREFIXES) {
      pat.re.lastIndex = 0;
      while (pat.re.exec(line) !== null) {
        leaks.push({ file: fileLabel, line: lineNo, rule: pat.name });
      }
    }

    authHeaderRe.lastIndex = 0;
    let m;
    while ((m = authHeaderRe.exec(line)) !== null) {
      const tok = m[2].replace(/[})]+$/, () => (m[2].startsWith("${") ? "}" : ""));
      const isDocPlaceholder =
        PLACEHOLDER_ONLY_RE.test(tok) ||
        DOC_PLACEHOLDER_VALUE_RE.test(tok) ||
        !/^[A-Za-z0-9._~+/=-]{8,}$/.test(tok);
      if (!isDocPlaceholder) {
        leaks.push({ file: fileLabel, line: lineNo, rule: "literal-authorization-header" });
      }
    }

    kvSecretRe.lastIndex = 0;
    while ((m = kvSecretRe.exec(line)) !== null) {
      const key = m[1];
      if (BENIGN_TOKEN_OR_SECRET_KEY_RE.test(key)) continue;
      const val = m[2].trim();
      const authInner = val.match(AUTH_SCHEME_RE);
      const effectiveVal = authInner ? authInner[2].trim() : val;
      if (
        !PLACEHOLDER_ONLY_RE.test(effectiveVal) &&
        !DOC_PLACEHOLDER_VALUE_RE.test(effectiveVal) &&
        !JS_CODE_VALUE_RE.test(effectiveVal) &&
        !isLikelyNonSecretValue(effectiveVal) &&
        !/\s/.test(effectiveVal) &&
        effectiveVal.length >= 8
      ) {
        leaks.push({ file: fileLabel, line: lineNo, rule: `literal-secret-key:${key}` });
      }
    }

    envYamlSecretRe.lastIndex = 0;
    while ((m = envYamlSecretRe.exec(line)) !== null) {
      const key = m[1];
      if (BENIGN_TOKEN_OR_SECRET_KEY_RE.test(key)) continue;
      const val = m[2].trim();
      if (
        !PLACEHOLDER_ONLY_RE.test(val) &&
        !/^\$[A-Za-z_{(]/.test(val) &&
        !/^\{[A-Za-z0-9_.-]+\}$/.test(val) &&
        !/^\{\{[A-Za-z0-9_.-]+\}\}$/.test(val) &&
        !DOC_PLACEHOLDER_VALUE_RE.test(val) &&
        !JS_CODE_VALUE_RE.test(val) &&
        !isLikelyNonSecretValue(val) &&
        val.length >= 8
      ) {
        leaks.push({ file: fileLabel, line: lineNo, rule: `literal-env-secret:${key}` });
      }
    }

    urlPassRe.lastIndex = 0;
    while ((m = urlPassRe.exec(line)) !== null) {
      const pass = m[1];
      if (!PLACEHOLDER_ONLY_RE.test(pass) && !DOC_PLACEHOLDER_VALUE_RE.test(pass) && pass.length >= 4) {
        leaks.push({ file: fileLabel, line: lineNo, rule: "literal-url-password" });
      }
    }

    urlQuerySecretRe.lastIndex = 0;
    while ((m = urlQuerySecretRe.exec(line)) !== null) {
      const qVal = m[2];
      if (!PLACEHOLDER_ONLY_RE.test(qVal) && !DOC_PLACEHOLDER_VALUE_RE.test(qVal) && qVal.length >= 8) {
        leaks.push({ file: fileLabel, line: lineNo, rule: `literal-url-query-secret:${m[1]}` });
      }
    }
  }

  return leaks;
}

function isBinaryFileHead(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const probe = Buffer.allocUnsafe(8192);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (probe[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }
}

function scanLargeTextFileForSecrets(filePath, fileLabel) {
  const leaks = [];
  const CHUNK_SIZE = 512 * 1024;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    let carry = "";
    let lineOffset = 1;
    let position = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const chunkStr = carry + buf.subarray(0, bytesRead).toString("utf8");
      const lastNl = chunkStr.lastIndexOf("\n");
      if (lastNl === -1) {
        carry = chunkStr;
        continue;
      }
      const complete = chunkStr.slice(0, lastNl);
      carry = chunkStr.slice(lastNl + 1);
      leaks.push(...scanTextForSecrets(complete, fileLabel, lineOffset));
      lineOffset += complete.split("\n").length;
    }
    if (carry) {
      leaks.push(...scanTextForSecrets(carry, fileLabel, lineOffset));
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }
  return leaks;
}

export function scanTreeForSecrets(rootDir) {
  const leaks = [];
  if (!fs.existsSync(rootDir)) return { ok: true, scannedFiles: 0, leaks };
  let scannedFiles = 0;

  const walk = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        walk(full, rel);
      } else if (lst.isFile()) {
        if (isHardBlockedPath(rel)) {
          leaks.push({ file: rel, line: 0, rule: "hard-blocked-file-present" });
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (BINARY_OR_SKIP_EXTS.has(ext)) continue;
        if (lst.size > 2_000_000) {
          if (isBinaryFileHead(full)) continue;
          scannedFiles += 1;
          leaks.push(...scanLargeTextFileForSecrets(full, rel));
          continue;
        }
        scannedFiles += 1;
        const text = fs.readFileSync(full, "utf8");
        leaks.push(...scanTextForSecrets(text, rel));
      }
    }
  };

  walk(rootDir, "");
  return { ok: leaks.length === 0, scannedFiles, leaks };
}
