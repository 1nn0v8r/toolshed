// @ts-check
import { indexToLineCol, lexSource } from "./lex.js";

/**
 * @typedef {"error" | "warn"} Severity
 * @typedef {"js" | "py"} Language
 * @typedef {{
 *   id: string,
 *   cwe: string,
 *   severity: Severity,
 *   title: string,
 *   description: string,
 *   languages: Language[],
 * }} RuleDef
 * @typedef {{
 *   ruleId: string,
 *   cwe: string,
 *   severity: Severity,
 *   file: string,
 *   line: number,
 *   column: number,
 *   message: string,
 *   snippet: string,
 *   fix: string,
 * }} Finding
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "sec.sql-injection",
    cwe: "CWE-89",
    severity: "error",
    title: "Potential SQL injection via string interpolation or concatenation",
    description: "Detects SQL queries built with template literals, f-strings, format, or + concatenation instead of bind parameters.",
    languages: ["js", "py"],
  },
  {
    id: "sec.command-injection",
    cwe: "CWE-78",
    severity: "error",
    title: "Potential OS command injection via shell invocation",
    description: "Detects exec/execSync with interpolated commands, os.system/popen, or spawn/subprocess with shell=true/True.",
    languages: ["js", "py"],
  },
  {
    id: "sec.hardcoded-fallback-secret",
    cwe: "CWE-798",
    severity: "error",
    title: "Hardcoded fallback secret on environment variable lookup",
    description: "Detects process.env.SECRET || '...' or os.getenv('SECRET', '...') that silently falls back to a literal credential.",
    languages: ["js", "py"],
  },
  {
    id: "sec.tls-verify-disabled",
    cwe: "CWE-295",
    severity: "error",
    title: "TLS certificate verification disabled",
    description: "Detects rejectUnauthorized: false, NODE_TLS_REJECT_UNAUTHORIZED='0', verify=False, or unverified SSL contexts.",
    languages: ["js", "py"],
  },
  {
    id: "sec.unsafe-deserialization",
    cwe: "CWE-502",
    severity: "error",
    title: "Unsafe deserialization of untrusted data",
    description: "Detects pickle/marshal/shelve/yaml.load without SafeLoader in Python, and unsafe YAML/serialize unserialization in JS.",
    languages: ["js", "py"],
  },
  {
    id: "sec.code-eval",
    cwe: "CWE-94",
    severity: "error",
    title: "Dynamic code execution via eval, exec, or new Function",
    description: "Detects eval(), Python exec(), new Function(), or string-argument setTimeout/setInterval.",
    languages: ["js", "py"],
  },
  {
    id: "sec.xss-dom-sink",
    cwe: "CWE-79",
    severity: "warn",
    title: "Unsafe DOM HTML sink without sanitization",
    description: "Detects dangerouslySetInnerHTML, innerHTML/outerHTML assignments, document.write, and insertAdjacentHTML.",
    languages: ["js"],
  },
  {
    id: "sec.weak-crypto",
    cwe: "CWE-327",
    severity: "warn",
    title: "Weak or deprecated cryptographic algorithm",
    description: "Detects MD5/SHA-1 hashes and deprecated ciphers (createCipher, DES, RC4, ECB) used in security contexts.",
    languages: ["js", "py"],
  },
  {
    id: "sec.insecure-random",
    cwe: "CWE-338",
    severity: "warn",
    title: "Non-cryptographic PRNG used for security-sensitive value",
    description: "Detects Math.random() or Python random.* assigned to tokens, secrets, keys, passwords, OTPs, nonces, or sessions.",
    languages: ["js", "py"],
  },
  {
    id: "sec.path-traversal",
    cwe: "CWE-22",
    severity: "warn",
    title: "Potential path traversal from request input",
    description: "Detects filesystem or sendFile calls combining request input without path containment verification.",
    languages: ["js", "py"],
  },
  {
    id: "sec.ssrf-unvalidated-url",
    cwe: "CWE-918",
    severity: "warn",
    title: "Potential SSRF from unvalidated request URL",
    description: "Detects outbound HTTP clients (fetch, axios, requests, httpx, urlopen) called directly with request input.",
    languages: ["js", "py"],
  },
  {
    id: "sec.permissive-cors",
    cwe: "CWE-942",
    severity: "error",
    title: "Permissive CORS policy combined with credentials",
    description: "Detects wildcard or reflected CORS origins paired with credentials: true / allow_credentials=True.",
    languages: ["js", "py"],
  },
];

const SQL_KEYWORD_RE = /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE|INDEX)|ALTER\s+TABLE)\b/i;
const SENSITIVE_ENV_RE = /(?:SECRET|TOKEN|KEY|PASS(?:WORD)?|PWD|CREDENTIAL|AUTH|SIGNING|PRIVATE_KEY)/i;
const NON_SECRET_ENV_RE = /(?:PUBLIC|URL|HOST|PORT|PATH|MODE|REGION|NAME|FORMAT|PREFIX|HEADER|TYPE|ALGORITHM|EXPIR|TTL|VERSION|ID)$/i;
const SENSITIVE_VAR_RE = /\b[A-Za-z0-9_]*(?:token|secret|api_?key|signing_?key|password|passwd|pwd|salt|nonce|otp|pin|session|csrf|auth_?code|reset_?code|verify_?code|invite_?code)[A-Za-z0-9_]*\b/i;
const SANITIZER_RE = /\b(?:DOMPurify\.sanitize|sanitizeHtml|sanitize_html|xss|bleach\.clean|escapeHtml)\s*\(/i;
const PATH_CONTAINMENT_RE = /(?:\.startsWith\s*\(|\bis_relative_to\s*\(|\bcommonpath\s*\(|\bsecure_filename\s*\(|\bpath\.basename\s*\()/;

/**
 * Extract balanced call arguments starting right at `openParenIdx` (`(`).
 * Expects `src` to have comments already masked.
 * @param {string} src
 * @param {number} openParenIdx
 * @returns {{ args: string, endIdx: number } | null}
 */
function extractCallArgs(src, openParenIdx) {
  if (src[openParenIdx] !== "(") return null;
  let depth = 0;
  let inQuote = "";
  for (let i = openParenIdx; i < src.length; i++) {
    const c = src[i];
    if (inQuote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === inQuote) inQuote = "";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      inQuote = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        return { args: src.slice(openParenIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

/**
 * Split top-level comma-separated call arguments.
 * @param {string} argsText
 * @returns {string[]}
 */
function splitTopLevelArgs(argsText) {
  const parts = [];
  let start = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let inQuote = "";
  for (let i = 0; i < argsText.length; i++) {
    const c = argsText[i];
    if (inQuote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === inQuote) inQuote = "";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      inQuote = c;
      continue;
    }
    if (c === "(") depthParen++;
    else if (c === ")") depthParen = Math.max(0, depthParen - 1);
    else if (c === "[") depthBracket++;
    else if (c === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (c === "{") depthBrace++;
    else if (c === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (c === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * True if `expr` is strictly a static string literal with no interpolation.
 * @param {string} expr
 * @returns {boolean}
 */
function isStaticStringLiteral(expr) {
  const s = expr.trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(s)) return true;
  if (/^'(?:[^'\\]|\\.)*'$/.test(s)) return true;
  if (/^`(?:[^`\\$]|\\.|\\$(?!\{))*`$/.test(s)) return true;
  return false;
}

/**
 * Check if `line` (1-based) or preceding line has `sec-guard-ignore [ruleId]`.
 * @param {string[]} lines
 * @param {number} lineNo
 * @param {string} ruleId
 * @returns {boolean}
 */
function isSuppressed(lines, lineNo, ruleId) {
  /** @param {string | undefined} text */
  const checkLine = (text) => {
    if (!text) return false;
    const m = text.match(/(?:\/\/|#)\s*sec-guard-ignore(?:\s+([A-Za-z0-9.,_ -]+))?/i);
    if (!m) return false;
    if (!m[1]) return true;
    const ids = m[1].split(/[,\s]+/).map((/** @type {string} */ x) => x.trim()).filter(Boolean);
    return ids.includes(ruleId);
  };
  return checkLine(lines[lineNo - 1]) || checkLine(lines[lineNo - 2]);
}

/**
 * Build a snippet around `lineNo` (trimmed single line, max 140 chars).
 * @param {string[]} lines
 * @param {number} lineNo
 * @returns {string}
 */
function getSnippet(lines, lineNo) {
  const raw = (lines[lineNo - 1] ?? "").trim();
  return raw.length > 140 ? raw.slice(0, 137) + "..." : raw;
}

/**
 * Check whether `idx` in `src` is preceded by a property dot (after whitespace).
 * @param {string} src
 * @param {number} idx
 * @returns {boolean}
 */
function isDotAccessed(src, idx) {
  let j = idx - 1;
  while (j >= 0 && (src[j] === " " || src[j] === "\t" || src[j] === "\n" || src[j] === "\r")) j--;
  return j >= 0 && src[j] === ".";
}

/**
 * True when `exec` in this file is not the one from child_process.
 * @param {string} src
 * @returns {boolean}
 */
function definesOwnExec(src) {
  if (/\bfunction\s+exec\s*\(/.test(src)) return true;
  const decl = /\b(?:const|let|var)\s+exec\s*=([^;\n]*)/.exec(src);
  if (decl) return !/child_process|promisify|\bcp\b/.test(decl[1]);
  const imported = /\bimport\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*["']([^"']+)["']/.exec(src);
  return imported !== null && !/^(?:node:)?child_process$/.test(imported[1]);
}

/**
 * Scan JS/TS or Python source text for security vulnerabilities.
 * @param {string} text
 * @param {{ file: string, language: Language, ignoreRules?: Set<string> }} opts
 * @returns {Finding[]}
 */
export function scanTextForSecurity(text, opts) {
  const { file, language, ignoreRules = new Set() } = opts;
  const { masked, codeOnly, lineStarts } = lexSource(text, language);
  const rawLines = text.split(/\r?\n/);
  const ruleMap = new Map(RULES.map((r) => [r.id, r]));

  /** @type {Finding[]} */
  const findings = [];
  const seen = new Set();

  /**
   * @param {string} ruleId
   * @param {number} index
   * @param {string} message
   * @param {string} fix
   */
  const add = (ruleId, index, message, fix) => {
    if (ignoreRules.has(ruleId)) return;
    const def = ruleMap.get(ruleId);
    if (!def) return;
    const { line, column } = indexToLineCol(lineStarts, index);
    if (isSuppressed(rawLines, line, ruleId)) return;
    const dedupeKey = `${ruleId}:${line}:${column}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    findings.push({
      ruleId,
      cwe: def.cwe,
      severity: def.severity,
      file,
      line,
      column,
      message,
      snippet: getSnippet(rawLines, line),
      fix,
    });
  };

  if (language === "js") {
    scanJsRules(masked, codeOnly, rawLines, lineStarts, add);
  } else {
    scanPyRules(masked, codeOnly, rawLines, lineStarts, add);
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
  return findings;
}

/**
 * @param {string} masked
 * @param {string} codeOnly
 * @param {string[]} rawLines
 * @param {number[]} lineStarts
 * @param {(ruleId: string, index: number, message: string, fix: string) => void} add
 */
function scanJsRules(masked, codeOnly, rawLines, lineStarts, add) {
  // 1. sec.sql-injection
  for (const m of codeOnly.matchAll(/(?:\.(?:query|execute|raw|prepare)|(?:sql|db)\.raw)\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (!SQL_KEYWORD_RE.test(firstArg)) continue;
    const hasTemplateInterp = /`[^`]*\$\{/.test(firstArg);
    const hasConcat = /["'`]\s*\+|\+\s*["'`]/.test(firstArg);
    if (hasTemplateInterp || hasConcat) {
      add(
        "sec.sql-injection",
        m.index ?? 0,
        "SQL query built with string interpolation or concatenation",
        "Use parameterized placeholders (e.g. db.query('SELECT ... WHERE id = $1', [id]))."
      );
    }
  }

  // 2. sec.command-injection
  const execIsOwnHelper = definesOwnExec(masked);
  for (const m of codeOnly.matchAll(/\b(execSync|exec|execFileSync|execFile|spawnSync|spawn)\s*\(/g)) {
    const fn = m[1];
    const startIdx = m.index ?? 0;
    // Skip regex.exec(...) and non-child_process .exec(...) unless object is child_process/cp
    // Skip a bare exec() that the file defines itself or imports from elsewhere, such as a database helper.
    if (fn === "exec" && execIsOwnHelper && !isDotAccessed(codeOnly, startIdx)) continue;
    if (fn === "exec" && isDotAccessed(codeOnly, startIdx)) {
      const prefix = codeOnly.slice(Math.max(0, startIdx - 32), startIdx);
      if (!/(?:child_process|cp)\s*\.\s*$/.test(prefix)) continue;
    }
    const openIdx = startIdx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const parts = splitTopLevelArgs(extracted.args);
    const firstArg = parts[0] ?? "";
    if (!firstArg) continue;

    if (fn === "exec" || fn === "execSync") {
      if (!isStaticStringLiteral(firstArg)) {
        add(
          "sec.command-injection",
          startIdx,
          `Shell execution via ${fn}() with a non-static command`,
          "Use execFile/spawn with an explicit argument array and shell: false."
        );
      }
    } else if (/\bshell\s*:\s*true\b/.test(extracted.args)) {
      const cmdStatic = isStaticStringLiteral(firstArg);
      const argsPart = parts[1] ?? "";
      const staticArgs = !argsPart || /^\[\s*(?:["'][^"']*["']\s*(?:,\s*)?)*\]$/.test(argsPart);
      if (!cmdStatic || !staticArgs) {
        add(
          "sec.command-injection",
          startIdx,
          `${fn}() invoked with shell: true and dynamic input`,
          "Remove shell: true and pass arguments as an array directly to the binary."
        );
      }
    }
  }

  // 3. sec.hardcoded-fallback-secret
  const envFallbackCodeRe = /process\.env(?:\.([A-Za-z0-9_]+)|\[["']\s*["']\])\s*(?:\|\||\?\?)\s*(["'`])/g;
  const envFallbackMaskedRe = /^process\.env(?:\.([A-Za-z0-9_]+)|\[["']([A-Za-z0-9_]+)["']\])\s*(?:\|\||\?\?)\s*(["'`])([^"'`\n]+)\3/;
  for (const m of codeOnly.matchAll(envFallbackCodeRe)) {
    const idx = m.index ?? 0;
    const full = masked.slice(idx).match(envFallbackMaskedRe);
    if (!full) continue;
    const envName = full[1] || full[2] || "";
    const fallbackVal = full[4] || "";
    if (!SENSITIVE_ENV_RE.test(envName) || NON_SECRET_ENV_RE.test(envName)) continue;
    if (fallbackVal.trim().length === 0) continue;
    add(
      "sec.hardcoded-fallback-secret",
      idx,
      `Hardcoded fallback literal for sensitive env var ${envName}`,
      `Fail fast if process.env.${envName} is unset instead of falling back to a hardcoded literal.`
    );
  }

  // 4. sec.tls-verify-disabled
  for (const m of codeOnly.matchAll(/\brejectUnauthorized\s*:\s*false\b/g)) {
    add(
      "sec.tls-verify-disabled",
      m.index ?? 0,
      "TLS certificate verification disabled (rejectUnauthorized: false)",
      "Remove rejectUnauthorized: false and configure proper CA certificates via NODE_EXTRA_CA_CERTS."
    );
  }
  for (const m of codeOnly.matchAll(/\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*/g)) {
    const idx = m.index ?? 0;
    if (/^NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*(?:["']0["']|0\b)/.test(masked.slice(idx))) {
      add(
        "sec.tls-verify-disabled",
        idx,
        "Global TLS verification disabled via NODE_TLS_REJECT_UNAUTHORIZED=0",
        "Remove NODE_TLS_REJECT_UNAUTHORIZED=0 and trust the target CA certificate explicitly."
      );
    }
  }

  // 5. sec.unsafe-deserialization
  for (const m of codeOnly.matchAll(/\b(?:yaml\.unsafeLoad|serialize\.unserialize)\s*\(/g)) {
    add(
      "sec.unsafe-deserialization",
      m.index ?? 0,
      `Unsafe deserialization call (${m[0].slice(0, -1).trim()})`,
      "Use JSON.parse() or yaml.load() with safe schema defaults instead."
    );
  }

  // 6. sec.code-eval
  for (const m of codeOnly.matchAll(/\b(eval|setTimeout|setInterval)\s*\(/g)) {
    const startIdx = m.index ?? 0;
    const fn = m[1];
    if (fn === "eval" && isDotAccessed(codeOnly, startIdx)) continue;
    const openIdx = startIdx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (fn === "eval") {
      if (firstArg && !isStaticStringLiteral(firstArg)) {
        add(
          "sec.code-eval",
          startIdx,
          "Dynamic code execution via eval()",
          "Replace eval() with JSON.parse(), a lookup table, or an explicit parser."
        );
      }
    } else if (/^["'`]/.test(firstArg)) {
      add(
        "sec.code-eval",
        startIdx,
        `${fn}() called with a string literal instead of a function`,
        `Pass a function callback to ${fn}() instead of a code string.`
      );
    }
  }
  for (const m of codeOnly.matchAll(/\bnew\s+Function\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    if (extracted.args.trim() && !isStaticStringLiteral(extracted.args)) {
      add(
        "sec.code-eval",
        m.index ?? 0,
        "Dynamic code compilation via new Function()",
        "Avoid new Function() with dynamic strings; use structured data or a safe expression evaluator."
      );
    }
  }

  // 7. sec.xss-dom-sink
  for (const m of codeOnly.matchAll(/\bdangerouslySetInnerHTML\b/g)) {
    const idx = m.index ?? 0;
    const windowSlice = codeOnly.slice(idx, Math.min(codeOnly.length, idx + 220));
    if (SANITIZER_RE.test(windowSlice)) continue;
    add(
      "sec.xss-dom-sink",
      idx,
      "React dangerouslySetInnerHTML used without visible sanitization",
      "Sanitize HTML with DOMPurify.sanitize() or render plain text/React nodes instead."
    );
  }
  for (const m of codeOnly.matchAll(/\.(?:innerHTML|outerHTML)\s*=\s*([^\n;]+)/g)) {
    const rhsIdx = (m.index ?? 0) + m[0].length - m[1].length;
    const rhsMasked = masked.slice(rhsIdx, rhsIdx + m[1].length).trim();
    if (rhsMasked === '""' || rhsMasked === "''" || rhsMasked === "``") continue;
    if (SANITIZER_RE.test(rhsMasked)) continue;
    add(
      "sec.xss-dom-sink",
      m.index ?? 0,
      "Direct DOM HTML assignment (innerHTML/outerHTML) may allow XSS",
      "Use textContent/innerText for text, or sanitize with DOMPurify before setting HTML."
    );
  }
  for (const m of codeOnly.matchAll(/(?:\bdocument\.write|\.insertAdjacentHTML)\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (extracted && SANITIZER_RE.test(extracted.args)) continue;
    add(
      "sec.xss-dom-sink",
      m.index ?? 0,
      `Unsafe DOM HTML insertion via ${m[0].slice(0, -1).trim()}()`,
      "Use DOM node creation APIs (createElement/textContent) or sanitize HTML with DOMPurify."
    );
  }

  // 8. sec.weak-crypto
  for (const m of codeOnly.matchAll(/\b(?:crypto\.)?createHash\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    const algMatch = extracted?.args.trim().match(/^["'](md5|sha1)["']$/i);
    if (algMatch) {
      add(
        "sec.weak-crypto",
        idx,
        `Weak hash algorithm (${algMatch[1].toUpperCase()}) in createHash()`,
        "Use SHA-256 or stronger (e.g. crypto.createHash('sha256')), or scrypt/argon2 for passwords."
      );
    }
  }
  for (const m of codeOnly.matchAll(/\b(?:crypto\.)?createCipher\s*\(/g)) {
    add(
      "sec.weak-crypto",
      m.index ?? 0,
      "Deprecated and insecure crypto.createCipher() without explicit IV",
      "Use crypto.createCipheriv('aes-256-gcm', key, randomIv) instead."
    );
  }
  for (const m of codeOnly.matchAll(/\b(?:crypto\.)?createCipheriv\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    const algMatch = extracted?.args.match(/^\s*["'](des[^"']*|rc4[^"']*|bf[^"']*|aes-\d+-ecb)["']/i);
    if (algMatch) {
      add(
        "sec.weak-crypto",
        idx,
        `Weak cipher mode (${algMatch[1]}) in createCipheriv()`,
        "Use an authenticated cipher such as 'aes-256-gcm' with a unique 12-byte random IV."
      );
    }
  }

  // 9. sec.insecure-random
  for (const m of codeOnly.matchAll(/\bMath\.random\s*\(\s*\)/g)) {
    const idx = m.index ?? 0;
    const { line } = indexToLineCol(lineStarts, idx);
    const context = rawLines.slice(Math.max(0, line - 2), line + 1).join(" ");
    if (SENSITIVE_VAR_RE.test(context)) {
      add(
        "sec.insecure-random",
        idx,
        "Math.random() used in security-sensitive context",
        "Use crypto.randomBytes(), crypto.randomUUID(), or crypto.getRandomValues() instead."
      );
    }
  }

  // 10. sec.path-traversal
  for (const m of codeOnly.matchAll(/(?:\bfs(?:Promises)?\.(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rm|rmSync)|\bres\.(?:sendFile|download))\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (!/\breq\.(?:params|query|body)\b/.test(firstArg)) continue;
    const { line } = indexToLineCol(lineStarts, idx);
    const nearby = codeOnly.slice(
      lineStarts[Math.max(0, line - 16)] ?? 0,
      lineStarts[Math.min(lineStarts.length - 1, line + 4)] ?? codeOnly.length
    );
    if (PATH_CONTAINMENT_RE.test(nearby)) continue;
    add(
      "sec.path-traversal",
      idx,
      "Filesystem or download path constructed from request input without containment check",
      "Resolve with path.resolve(baseDir, input) and verify resolved.startsWith(baseDir + path.sep)."
    );
  }

  // 11. sec.ssrf-unvalidated-url
  for (const m of codeOnly.matchAll(/\b(?:fetch|axios(?:\.(?:get|post|put|delete|patch|request))?|got(?:\.(?:get|post))?|https?\.get)\s*\(/g)) {
    const idx = m.index ?? 0;
    if (isDotAccessed(codeOnly, idx) && !/^(?:axios|got|https?)\./.test(m[0])) continue;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (/\breq\.(?:body|query|params)\b/.test(firstArg)) {
      add(
        "sec.ssrf-unvalidated-url",
        idx,
        "Outbound HTTP request uses unvalidated URL from request input (SSRF risk)",
        "Validate protocol (https:) and hostname against an explicit allowlist and block private IP ranges."
      );
    }
  }

  // 12. sec.permissive-cors
  for (const m of codeOnly.matchAll(/\bcors\s*\(\s*\{/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].indexOf("(");
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const body = extracted.args;
    const hasOpenOrigin = /\borigin\s*:\s*(?:["']\*["']|true\b|req\.headers\.origin\b)/.test(body);
    const hasCreds = /\bcredentials\s*:\s*true\b/.test(body);
    if (hasOpenOrigin && hasCreds) {
      add(
        "sec.permissive-cors",
        idx,
        "Permissive CORS origin combined with credentials: true",
        "Restrict CORS origin to an explicit allowlist of trusted origins when credentials: true is enabled."
      );
    }
  }
  scanCorsHeaderPairs(masked, add);
}

/**
 * @param {string} masked
 * @param {string} codeOnly
 * @param {string[]} rawLines
 * @param {number[]} lineStarts
 * @param {(ruleId: string, index: number, message: string, fix: string) => void} add
 */
function scanPyRules(masked, codeOnly, rawLines, lineStarts, add) {
  // 1. sec.sql-injection
  for (const m of codeOnly.matchAll(/(?:\.(?:execute|executemany|execute_sql|raw)|\btext)\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (!SQL_KEYWORD_RE.test(firstArg)) continue;
    const hasFString = /\bf"[^"]*\{|\bf'[^']*\{/i.test(firstArg);
    const hasFormatOrPct = /\.format\s*\(|["']\s*%\s*/.test(firstArg);
    const hasConcat = /["']\s*\+|\+\s*["']/.test(firstArg);
    if (hasFString || hasFormatOrPct || hasConcat) {
      add(
        "sec.sql-injection",
        idx,
        "SQL query built with f-string, format, %, or + concatenation",
        "Pass parameters as a separate tuple/dict (e.g. cursor.execute('SELECT ... WHERE id = %s', (user_id,)))."
      );
    }
  }

  // 2. sec.command-injection
  for (const m of codeOnly.matchAll(/\bos\.(?:system|popen)\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (firstArg && !isStaticStringLiteral(firstArg)) {
      add(
        "sec.command-injection",
        idx,
        `Shell execution via ${m[0].slice(0, -1).trim()}() with dynamic input`,
        "Use subprocess.run([...], shell=False) with an argument list instead."
      );
    }
  }
  for (const m of codeOnly.matchAll(/\bsubprocess\.(?:run|Popen|call|check_output|check_call)\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    if (!/\bshell\s*=\s*True\b/.test(extracted.args)) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (firstArg && !isStaticStringLiteral(firstArg)) {
      add(
        "sec.command-injection",
        idx,
        "subprocess called with shell=True and non-static command",
        "Remove shell=True and pass command arguments as a Python list."
      );
    }
  }

  // 3. sec.hardcoded-fallback-secret
  const pyEnvCodeRe = /os\.(?:environ\.get|getenv)\s*\(/g;
  const pyEnvMaskedRe = /^os\.(?:environ\.get|getenv)\s*\(\s*(["'])([A-Za-z0-9_]+)\1\s*(?:,\s*(["'])([^"'\n]+)\3\s*\)|\)\s*or\s*(["'])([^"'\n]+)\5)/;
  for (const m of codeOnly.matchAll(pyEnvCodeRe)) {
    const idx = m.index ?? 0;
    const full = masked.slice(idx).match(pyEnvMaskedRe);
    if (!full) continue;
    const envName = full[2] || "";
    const fallbackVal = full[4] || full[6] || "";
    if (!SENSITIVE_ENV_RE.test(envName) || NON_SECRET_ENV_RE.test(envName)) continue;
    if (fallbackVal.trim().length === 0) continue;
    add(
      "sec.hardcoded-fallback-secret",
      idx,
      `Hardcoded fallback literal for sensitive env var ${envName}`,
      `Require ${envName} via os.environ["${envName}"] or fail fast on startup instead of using a literal fallback.`
    );
  }

  // 4. sec.tls-verify-disabled
  for (const m of codeOnly.matchAll(/\bverify\s*=\s*False\b/g)) {
    add(
      "sec.tls-verify-disabled",
      m.index ?? 0,
      "TLS certificate verification disabled (verify=False)",
      "Remove verify=False or pass a trusted CA bundle path via verify='/path/to/ca.pem'."
    );
  }
  for (const m of codeOnly.matchAll(/\b(?:ssl\._create_unverified_context\s*\(|ssl\.CERT_NONE\b)/g)) {
    add(
      "sec.tls-verify-disabled",
      m.index ?? 0,
      "Unverified SSL context configured (CERT_NONE / _create_unverified_context)",
      "Use ssl.create_default_context() with certificate verification enabled."
    );
  }

  // 5. sec.unsafe-deserialization
  for (const m of codeOnly.matchAll(/\b(?:c?[pP]ickle|marshal)\.(?:loads?|Unpickler)\s*\(/g)) {
    add(
      "sec.unsafe-deserialization",
      m.index ?? 0,
      `Unsafe deserialization via ${m[0].slice(0, -1).trim()}()`,
      "Use JSON or a schema-validated format instead of pickle/marshal for untrusted data."
    );
  }
  for (const m of codeOnly.matchAll(/\byaml\.load\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    if (!/\b(?:SafeLoader|CSafeLoader|BaseLoader)\b/.test(extracted.args)) {
      add(
        "sec.unsafe-deserialization",
        idx,
        "yaml.load() called without SafeLoader",
        "Use yaml.safe_load() or pass Loader=yaml.SafeLoader."
      );
    }
  }

  // 6. sec.code-eval
  for (const m of codeOnly.matchAll(/\b(eval|exec)\s*\(/g)) {
    const idx = m.index ?? 0;
    if (isDotAccessed(codeOnly, idx)) continue;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (firstArg && !isStaticStringLiteral(firstArg)) {
      add(
        "sec.code-eval",
        idx,
        `Dynamic code execution via ${m[1]}()`,
        "Use ast.literal_eval() for literals or replace dynamic evaluation with explicit dispatch."
      );
    }
  }

  // 8. sec.weak-crypto
  for (const m of codeOnly.matchAll(/\bhashlib\.(md5|sha1)\s*\(/gi)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (extracted && /\busedforsecurity\s*=\s*False\b/.test(extracted.args)) continue;
    add(
      "sec.weak-crypto",
      idx,
      `Weak hash algorithm (${m[1].toUpperCase()}) in hashlib`,
      "Use hashlib.sha256() or stronger, or pass usedforsecurity=False for non-security checksums."
    );
  }

  // 9. sec.insecure-random
  for (const m of codeOnly.matchAll(/\brandom\.(?:choice|choices|randint|randrange|random|getrandbits|randbytes)\s*\(/g)) {
    const idx = m.index ?? 0;
    const { line } = indexToLineCol(lineStarts, idx);
    const context = rawLines.slice(Math.max(0, line - 2), line + 1).join(" ");
    if (SENSITIVE_VAR_RE.test(context)) {
      add(
        "sec.insecure-random",
        idx,
        "Non-cryptographic random module used in security-sensitive context",
        "Use Python's secrets module (e.g. secrets.token_urlsafe(), secrets.choice()) instead."
      );
    }
  }

  // 10. sec.path-traversal
  for (const m of codeOnly.matchAll(/\b(?:open|send_file|Path)\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (!/\brequest\.(?:args|form|json|values)\b/.test(firstArg)) continue;
    const { line } = indexToLineCol(lineStarts, idx);
    const nearby = codeOnly.slice(
      lineStarts[Math.max(0, line - 16)] ?? 0,
      lineStarts[Math.min(lineStarts.length - 1, line + 4)] ?? codeOnly.length
    );
    if (PATH_CONTAINMENT_RE.test(nearby)) continue;
    add(
      "sec.path-traversal",
      idx,
      "File path constructed from request input without containment check",
      "Use werkzeug.utils.secure_filename() or verify Path.resolve().is_relative_to(base_dir)."
    );
  }

  // 11. sec.ssrf-unvalidated-url
  for (const m of codeOnly.matchAll(/\b(?:(?:requests|httpx)\.(?:get|post|put|delete|patch|request)|urllib\.request\.urlopen)\s*\(/g)) {
    const idx = m.index ?? 0;
    const openIdx = idx + m[0].length - 1;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const firstArg = splitTopLevelArgs(extracted.args)[0] ?? "";
    if (/\brequest\.(?:args|form|json|values)\b/.test(firstArg)) {
      add(
        "sec.ssrf-unvalidated-url",
        idx,
        "Outbound HTTP request uses unvalidated URL from request input (SSRF risk)",
        "Validate scheme and host against an allowlist and block private/loopback IP ranges."
      );
    }
  }

  // 12. sec.permissive-cors
  for (const m of codeOnly.matchAll(/\b(?:add_middleware\s*\(\s*CORSMiddleware\b|CORSMiddleware\s*\(|CORS\s*\()/g)) {
    const idx = m.index ?? 0;
    const openIdx = masked.indexOf("(", idx);
    if (openIdx < 0) continue;
    const extracted = extractCallArgs(masked, openIdx);
    if (!extracted) continue;
    const body = extracted.args;
    const hasWildcard = /(?:allow_origins\s*=\s*\[\s*["']\*["']\s*\]|origins\s*=\s*["']\*["'])/.test(body);
    const hasCreds = /(?:allow_credentials|supports_credentials)\s*=\s*True\b/.test(body);
    if (hasWildcard && hasCreds) {
      add(
        "sec.permissive-cors",
        idx,
        "Permissive CORS wildcard origin combined with credentials=True",
        "Specify explicit allowed origins instead of '*' when credentials are enabled."
      );
    }
  }
  scanCorsHeaderPairs(masked, add);
}

/**
 * Detect raw Access-Control-Allow-Origin: * paired closely with Allow-Credentials: true.
 * @param {string} masked
 * @param {(ruleId: string, index: number, message: string, fix: string) => void} add
 */
function scanCorsHeaderPairs(masked, add) {
  for (const m of masked.matchAll(/["']Access-Control-Allow-Origin["']\s*[,:=]\s*["']\*["']/gi)) {
    const idx = m.index ?? 0;
    const window = masked.slice(Math.max(0, idx - 240), Math.min(masked.length, idx + 240));
    if (/["']Access-Control-Allow-Credentials["']\s*[,:=]\s*(?:["']true["']|true\b)/i.test(window)) {
      add(
        "sec.permissive-cors",
        idx,
        "Access-Control-Allow-Origin '*' paired with Access-Control-Allow-Credentials true",
        "Set Access-Control-Allow-Origin to a validated origin allowlist when credentials are enabled."
      );
    }
  }
}
