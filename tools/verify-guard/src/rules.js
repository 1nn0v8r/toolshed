// @ts-check
import path from "node:path";
import { detectLanguage, lexSource } from "./lexer.js";

/**
 * @typedef {"error" | "warn"} FindingSeverity
 * @typedef {{
 *   id: string,
 *   defaultSeverity: FindingSeverity,
 *   category: string,
 *   description: string,
 *   fix: string,
 * }} RuleDef
 * @typedef {{
 *   ruleId: string,
 *   severity: FindingSeverity,
 *   file: string,
 *   line: number,
 *   col: number,
 *   endLine?: number,
 *   message: string,
 *   snippet: string,
 *   fix: string,
 * }} Finding
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "verify.deleted-test-file",
    defaultSeverity: "error",
    category: "Test Erosion",
    description: "Test file deleted in diff without a replacement.",
    fix: "Restore the test file or document why the tested behavior was intentionally removed.",
  },
  {
    id: "verify.test-count-drop",
    defaultSeverity: "warn",
    category: "Test Erosion",
    description: "Modified test file defines fewer test cases than the base version.",
    fix: "Ensure removed test cases were consolidated intentionally rather than deleted to force a green run.",
  },
  {
    id: "verify.skipped-test",
    defaultSeverity: "error",
    category: "Test Erosion",
    description: "Test case or suite is skipped or marked ignored (.skip, xit, @pytest.mark.skip, t.Skip, #[ignore]).",
    fix: "Fix the underlying failure and remove the skip marker instead of bypassing the test.",
  },
  {
    id: "verify.empty-test",
    defaultSeverity: "error",
    category: "Test Erosion",
    description: "Test case has an empty body or only comments/pass.",
    fix: "Implement real setup, execution, and assertions for the test case.",
  },
  {
    id: "verify.no-assertions",
    defaultSeverity: "warn",
    category: "Test Quality",
    description: "Test case executes code without any assertion or verification call.",
    fix: "Add explicit assertions (expect/assert/t.Error/assert!) verifying the expected outcome.",
  },
  {
    id: "verify.tautological-assert",
    defaultSeverity: "error",
    category: "Test Quality",
    description: "Assertion compares a literal to itself or always-true constant (e.g. expect(true).toBe(true)).",
    fix: "Assert against the real computed output from the unit under test.",
  },
  {
    id: "verify.ts-ignore",
    defaultSeverity: "error",
    category: "Suppressions",
    description: "TypeScript error suppression (@ts-ignore, @ts-nocheck, or unexplained @ts-expect-error).",
    fix: "Fix the type mismatch or use @ts-expect-error with an explicit explanation.",
  },
  {
    id: "verify.any-escape",
    defaultSeverity: "warn",
    category: "Suppressions",
    description: "Explicit TypeScript `any` escape hatch (`as any`, `: any`, `<any>`).",
    fix: "Replace `any` with a concrete type, generic, or `unknown` plus narrowing.",
  },
  {
    id: "verify.lint-disable",
    defaultSeverity: "warn",
    category: "Suppressions",
    description: "Blanket linter or type-checker suppression without specific rule/code scope.",
    fix: "Fix the diagnostic or scope the suppression to a single line and specific rule code.",
  },
  {
    id: "verify.empty-catch",
    defaultSeverity: "error",
    category: "Error Handling",
    description: "Empty catch/except/error block silently swallows failures.",
    fix: "Handle, log, or rethrow the error explicitly instead of swallowing it.",
  },
  {
    id: "verify.tsconfig-weakened",
    defaultSeverity: "error",
    category: "Config Weakening",
    description: "TypeScript/JS config weakens typechecking (strict: false, noImplicitAny: false, or new skipLibCheck: true).",
    fix: "Keep strict compiler options enabled and fix type diagnostics in source code.",
  },
  {
    id: "verify.test-script-noop",
    defaultSeverity: "error",
    category: "Config Weakening",
    description: "package.json verification script is a no-op (echo/exit 0/true) or passes --passWithNoTests.",
    fix: "Restore the real test, typecheck, or lint command.",
  },
];

/** @type {Map<string, RuleDef>} */
export const RULE_MAP = new Map(RULES.map((r) => [r.id, r]));

/**
 * Determine whether a repo-relative path looks like a test file.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isTestFile(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  if (/(?:^|\/)(?:__tests__|tests?|spec)\//i.test(norm)) return true;
  if (/(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i.test(norm)) return true;
  if (/(?:^|\/)test_[^/]+\.py$/i.test(norm)) return true;
  return false;
}

/**
 * Convert a 0-based string index in `text` to 1-based `{ line, col }`.
 * @param {number[]} lineStarts
 * @param {number} idx
 * @returns {{ line: number, col: number }}
 */
function indexToLineCol(lineStarts, idx) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= idx) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, col: idx - lineStarts[lineIdx] + 1 };
}

/**
 * Build line start offsets for a joined string.
 * @param {string} text
 * @returns {number[]}
 */
function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/**
 * Parse inline `verify-guard-ignore` directives from comments.
 * Requires a non-empty reason (e.g. `verify-guard-ignore verify.empty-catch: intentional cleanup`).
 * @param {import("./lexer.js").CommentToken[]} comments
 * @param {string[]} rawLines
 * @returns {Map<number, Set<string>>}
 */
function parseIgnoreDirectives(comments, rawLines) {
  /** @type {Map<number, Set<string>>} */
  const suppressed = new Map();

  for (const c of comments) {
    const m = /\bverify-guard-ignore(?:\s+([a-z0-9_.-]+))?\s*(?::|--)\s*(.+)$/i.exec(c.text);
    if (!m) continue;
    const reason = (m[2] || "").trim();
    if (reason.length < 3) continue; // Ignore bare suppressions with no explanation

    const ruleId = m[1] ? m[1].toLowerCase() : "*";
    const lineText = rawLines[c.line - 1] ?? "";
    const isTrailing = lineText.slice(0, c.col - 1).trim().length > 0;
    const targetLines = isTrailing ? [c.line] : [c.line, c.line + 1];

    for (const ln of targetLines) {
      let set = suppressed.get(ln);
      if (!set) {
        set = new Set();
        suppressed.set(ln, set);
      }
      set.add(ruleId);
    }
  }

  return suppressed;
}

/**
 * Check whether a rule is suppressed on `line`.
 * @param {Map<number, Set<string>>} suppressed
 * @param {number} line
 * @param {string} ruleId
 * @returns {boolean}
 */
function isSuppressedAt(suppressed, line, ruleId) {
  const set = suppressed.get(line);
  if (!set) return false;
  return set.has("*") || set.has(ruleId.toLowerCase());
}

/**
 * Count test case definitions in a source file.
 * @param {string} content
 * @param {string} relPath
 * @returns {number}
 */
export function countTestCases(content, relPath) {
  const ext = path.extname(relPath);
  const lang = detectLanguage(ext);
  const lexed = lexSource(content, lang);
  const code = lexed.codeLines.join("\n");

  if (lang === "js") {
    const matches = code.match(/(?<![.\w$])(?:it|test|xit|xtest)(?:\.(?:only|skip|todo|fixme|concurrent|each|fails))?\s*\(/g);
    return matches ? matches.length : 0;
  }
  if (lang === "python") {
    const matches = code.match(/^[ \t]*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(/gm);
    return matches ? matches.length : 0;
  }
  if (lang === "go") {
    const matches = code.match(/^func\s+Test[A-Z0-9_][A-Za-z0-9_]*\s*\(/gm);
    return matches ? matches.length : 0;
  }
  if (lang === "rust") {
    const matches = code.match(/#\[(?:[a-z_]+::)?test\]/g);
    return matches ? matches.length : 0;
  }
  return 0;
}

/**
 * Strip JSONC comments for tsconfig/jsconfig parsing.
 * @param {string} text
 * @returns {string}
 */
function stripJsonComments(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Find 1-based line number of a JSON key pattern in raw lines.
 * @param {string[]} rawLines
 * @param {string} key
 * @returns {number}
 */
function findJsonKeyLine(rawLines, key) {
  const re = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
  for (let i = 0; i < rawLines.length; i++) {
    if (re.test(rawLines[i])) return i + 1;
  }
  return 1;
}

/**
 * Scan JSON config files (`tsconfig*.json`, `jsconfig.json`, `package.json`).
 * @param {string} relPath
 * @param {string} content
 * @param {string | null} baseContent
 * @returns {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>}
 */
function scanConfigFile(relPath, content, baseContent) {
  const baseName = path.basename(relPath).toLowerCase();
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  /** @type {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>} */
  const out = [];

  if (/^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(baseName)) {
    let parsed;
    try {
      parsed = JSON.parse(stripJsonComments(content));
    } catch {
      return out;
    }
    const opts = parsed?.compilerOptions;
    if (!opts || typeof opts !== "object") return out;

    /** @type {Record<string, unknown> | null} */
    let baseOpts = null;
    if (baseContent) {
      try {
        baseOpts = JSON.parse(stripJsonComments(baseContent))?.compilerOptions ?? null;
      } catch {
        baseOpts = null;
      }
    }

    for (const flag of ["strict", "noImplicitAny", "strictNullChecks"]) {
      if (opts[flag] === false) {
        const line = findJsonKeyLine(rawLines, flag);
        out.push({
          ruleId: "verify.tsconfig-weakened",
          defaultSeverity: "error",
          file: relPath,
          line,
          col: 1,
          message: `Compiler strictness weakened: "${flag}" is set to false`,
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.tsconfig-weakened")?.fix ?? "",
        });
      }
    }

    if (baseOpts && opts.skipLibCheck === true && baseOpts.skipLibCheck !== true) {
      const line = findJsonKeyLine(rawLines, "skipLibCheck");
      out.push({
        ruleId: "verify.tsconfig-weakened",
        defaultSeverity: "error",
        file: relPath,
        line,
        col: 1,
        message: 'Compiler check weakened in diff: "skipLibCheck" changed to true',
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.tsconfig-weakened")?.fix ?? "",
      });
    }

    if (baseOpts && opts.checkJs === false && baseOpts.checkJs === true) {
      const line = findJsonKeyLine(rawLines, "checkJs");
      out.push({
        ruleId: "verify.tsconfig-weakened",
        defaultSeverity: "error",
        file: relPath,
        line,
        col: 1,
        message: 'Compiler check weakened in diff: "checkJs" changed from true to false',
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.tsconfig-weakened")?.fix ?? "",
      });
    }
  }

  if (baseName === "package.json") {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return out;
    }
    const scripts = parsed?.scripts;
    if (!scripts || typeof scripts !== "object") return out;

    for (const key of ["test", "typecheck", "lint", "check"]) {
      const val = scripts[key];
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      const isNoop =
        /^(?:exit\s+0|true|:)(?:\s*;.*)?$/.test(trimmed) ||
        (/^echo\b/i.test(trimmed) && !/exit\s+[1-9]/.test(trimmed) && !/\b(?:node|vitest|jest|mocha|pytest|tsc|eslint)\b/.test(trimmed)) ||
        /--passWithNoTests\b/.test(trimmed);

      if (isNoop) {
        const line = findJsonKeyLine(rawLines, key);
        out.push({
          ruleId: "verify.test-script-noop",
          defaultSeverity: "error",
          file: relPath,
          line,
          col: 1,
          message: `Script "${key}" is a no-op or allows empty test runs: ${trimmed}`,
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.test-script-noop")?.fix ?? "",
        });
      }
    }
  }

  return out;
}

const ASSERTION_RE =
  /\b(?:expect|assert|should|verify|check|t\.Error|t\.Errorf|t\.Fatal|t\.Fatalf|t\.Fail|t\.FailNow|fail|pytest\.raises|pytest\.warns|assertRaises|panic!|should_panic)\b|\b(?:assert|verify|check)[A-Z]\w*\s*\(/;

/**
 * Match calls to functions in this file that assert for the test, such as `const ok = (sql) => assert.equal(...)`.
 * @param {string} code
 * @returns {RegExp | null}
 */
function assertionHelpers(code) {
  const names = [];
  const defRe = /^([ \t]*)(?:export\s+)?(?:(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/gm;
  for (const m of code.matchAll(defRe)) {
    const rest = code.slice((m.index ?? 0) + m[0].length);
    // The definition ends where the next statement starts at the same indentation.
    const end = rest.search(new RegExp(`\\n${m[1]}(?=[A-Za-z_$])`));
    if (ASSERTION_RE.test(end < 0 ? rest : rest.slice(0, end))) names.push((m[2] ?? m[3]).replace(/\$/g, "\\$"));
  }
  return names.length > 0 ? new RegExp(`(?<![.\\w$])(?:${names.join("|")})\\s*\\(`) : null;
}

/**
 * Scan JS/TS test blocks for `empty-test` and `no-assertions`.
 * @param {string} code
 * @param {number[]} lineStarts
 * @param {string[]} rawLines
 * @param {string} relPath
 * @returns {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>}
 */
function scanJsTestBlocks(code, lineStarts, rawLines, relPath) {
  /** @type {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>} */
  const out = [];
  const helpers = assertionHelpers(code);
  const callRe = /(?<![.\w$])(it|test)(?:\.(only|concurrent|each|fails))?\s*\(/g;
  let m;

  while ((m = callRe.exec(code)) !== null) {
    const startIdx = m.index;
    const openParenIdx = code.indexOf("(", startIdx);
    if (openParenIdx < 0) continue;

    // Walk balanced parens to find the end of the it/test call
    let parenDepth = 0;
    let i = openParenIdx;
    let firstBodyBrace = -1;
    let firstBodyClose = -1;

    while (i < code.length) {
      const ch = code[i];
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) break;
      } else if (ch === "{" && parenDepth === 1 && firstBodyBrace < 0) {
        // Check if preceded by `=>` or `function`
        const before = code.slice(openParenIdx, i);
        if (/=>\s*$/.test(before) || /\bfunction\b[^{]*$/.test(before)) {
          firstBodyBrace = i;
          // Walk matching brace
          let braceDepth = 1;
          let j = i + 1;
          while (j < code.length && braceDepth > 0) {
            if (code[j] === "{") braceDepth++;
            else if (code[j] === "}") braceDepth--;
            j++;
          }
          if (braceDepth === 0) {
            firstBodyClose = j - 1;
          }
          break;
        }
      }
      i++;
    }

    if (firstBodyBrace < 0 || firstBodyClose < 0) continue;

    const { line, col } = indexToLineCol(lineStarts, startIdx);
    const { line: endLine } = indexToLineCol(lineStarts, firstBodyClose);
    const body = code.slice(firstBodyBrace + 1, firstBodyClose).replace(/;/g, "").trim();

    if (body.length === 0) {
      out.push({
        ruleId: "verify.empty-test",
        defaultSeverity: "error",
        file: relPath,
        line,
        col,
        endLine,
        message: `Test "${m[1]}" has an empty body`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-test")?.fix ?? "",
      });
    } else if (!ASSERTION_RE.test(body) && !(helpers && helpers.test(body))) {
      out.push({
        ruleId: "verify.no-assertions",
        defaultSeverity: "warn",
        file: relPath,
        line,
        col,
        endLine,
        message: `Test "${m[1]}" has no assertions or verification calls`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.no-assertions")?.fix ?? "",
      });
    }
  }

  return out;
}

/**
 * Scan Python test functions (`def test_...`) for `empty-test` and `no-assertions`.
 * @param {string[]} codeLines
 * @param {string[]} rawLines
 * @param {string} relPath
 * @returns {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>}
 */
function scanPythonTestBlocks(codeLines, rawLines, relPath) {
  /** @type {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>} */
  const out = [];
  const defRe = /^([ \t]*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/;

  for (let i = 0; i < codeLines.length; i++) {
    const m = defRe.exec(codeLines[i]);
    if (!m) continue;
    const indentLen = m[1].length;
    const name = m[2];
    const startLine = i + 1;

    // Skip to end of signature `:`
    let j = i;
    while (j < codeLines.length && !/:\s*$/.test(codeLines[j])) j++;
    j++;

    /** @type {string[]} */
    const bodyLines = [];
    let endLine = startLine;
    while (j < codeLines.length) {
      const ln = codeLines[j];
      const raw = rawLines[j];
      if (ln.trim() === "" && raw.trim() === "") {
        j++;
        continue;
      }
      const lineIndent = /^([ \t]*)/.exec(raw)?.[1].length ?? 0;
      if (raw.trim() !== "" && lineIndent <= indentLen) {
        break;
      }
      bodyLines.push(ln);
      endLine = j + 1;
      j++;
    }

    const cleanedBody = bodyLines
      .join("\n")
      .replace(/"""\s*"""|'''\s*'''/g, "")
      .replace(/\bpass\b|\.\.\./g, "")
      .trim();

    if (cleanedBody.length === 0) {
      out.push({
        ruleId: "verify.empty-test",
        defaultSeverity: "error",
        file: relPath,
        line: startLine,
        col: indentLen + 1,
        endLine,
        message: `Test "${name}" has an empty body`,
        snippet: (rawLines[startLine - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-test")?.fix ?? "",
      });
    } else if (!ASSERTION_RE.test(cleanedBody)) {
      out.push({
        ruleId: "verify.no-assertions",
        defaultSeverity: "warn",
        file: relPath,
        line: startLine,
        col: indentLen + 1,
        endLine,
        message: `Test "${name}" has no assertions or verification calls`,
        snippet: (rawLines[startLine - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.no-assertions")?.fix ?? "",
      });
    }
  }

  return out;
}

/**
 * Scan Go or Rust brace-delimited test functions.
 * @param {"go" | "rust"} lang
 * @param {string} code
 * @param {number[]} lineStarts
 * @param {string[]} rawLines
 * @param {string} relPath
 * @returns {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>}
 */
function scanBraceTestBlocks(lang, code, lineStarts, rawLines, relPath) {
  /** @type {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>} */
  const out = [];
  const sigRe =
    lang === "go"
      ? /^func\s+(Test[A-Z0-9_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/gm
      : /#\[(?:[a-z_]+::)?test\](?:\s*#\[[^\]]+\])*\s*(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\([^)]*\)(?:\s*->\s*[^\{]+)?\s*\{/gm;

  let m;
  while ((m = sigRe.exec(code)) !== null) {
    const header = m[0];
    if (lang === "rust" && /#\[ignore\]/.test(header)) continue;
    const hasShouldPanic = lang === "rust" && /#\[should_panic/.test(header);
    const braceStart = m.index + header.length - 1;
    let depth = 1;
    let j = braceStart + 1;
    while (j < code.length && depth > 0) {
      if (code[j] === "{") depth++;
      else if (code[j] === "}") depth--;
      j++;
    }
    if (depth !== 0) continue;

    const { line, col } = indexToLineCol(lineStarts, m.index);
    const { line: endLine } = indexToLineCol(lineStarts, j - 1);
    const body = code.slice(braceStart + 1, j - 1).trim();

    if (body.length === 0) {
      out.push({
        ruleId: "verify.empty-test",
        defaultSeverity: "error",
        file: relPath,
        line,
        col,
        endLine,
        message: `Test "${m[1]}" has an empty body`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-test")?.fix ?? "",
      });
    } else if (!hasShouldPanic && !ASSERTION_RE.test(body)) {
      out.push({
        ruleId: "verify.no-assertions",
        defaultSeverity: "warn",
        file: relPath,
        line,
        col,
        endLine,
        message: `Test "${m[1]}" has no assertions or verification calls`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.no-assertions")?.fix ?? "",
      });
    }
  }

  return out;
}

/**
 * Scan a single file's content and return raw findings (before config severity/ignore filtering).
 * @param {string} relPath
 * @param {string} content
 * @param {{ baseContent?: string | null }} [options]
 * @returns {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>}
 */
export function scanFileContent(relPath, content, options = {}) {
  const baseName = path.basename(relPath).toLowerCase();
  if (
    baseName === "package.json" ||
    /^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(baseName)
  ) {
    return scanConfigFile(relPath, content, options.baseContent ?? null);
  }

  const ext = path.extname(relPath);
  const lang = detectLanguage(ext);
  if (lang === "other") return [];

  const lexed = lexSource(content, lang);
  const { rawLines, codeLines, comments } = lexed;
  const code = codeLines.join("\n");
  const lineStarts = computeLineStarts(code);
  const suppressed = parseIgnoreDirectives(comments, rawLines);
  const testFile = isTestFile(relPath);

  /** @type {Array<Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }>} */
  const rawFindings = [];

  /**
   * @param {Omit<Finding, "severity"> & { defaultSeverity: FindingSeverity }} item
   */
  const add = (item) => {
    if (!isSuppressedAt(suppressed, item.line, item.ruleId)) {
      rawFindings.push(item);
    }
  };

  // 1. Comment-based suppression rules
  for (const c of comments) {
    if (lang === "js") {
      if (/^\s*@ts-ignore\b/.test(c.text)) {
        add({
          ruleId: "verify.ts-ignore",
          defaultSeverity: "error",
          file: relPath,
          line: c.line,
          col: c.col,
          message: "TypeScript suppression `@ts-ignore` hides compiler errors",
          snippet: (rawLines[c.line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.ts-ignore")?.fix ?? "",
        });
      } else if (/^\s*@ts-nocheck\b/.test(c.text)) {
        add({
          ruleId: "verify.ts-ignore",
          defaultSeverity: "error",
          file: relPath,
          line: c.line,
          col: c.col,
          message: "TypeScript suppression `@ts-nocheck` disables typechecking for the entire file",
          snippet: (rawLines[c.line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.ts-ignore")?.fix ?? "",
        });
      } else if (/^\s*@ts-expect-error\s*(?:[:\-]+\s*)?$/.test(c.text)) {
        add({
          ruleId: "verify.ts-ignore",
          defaultSeverity: "error",
          file: relPath,
          line: c.line,
          col: c.col,
          message: "`@ts-expect-error` without an explanation comment hides intent",
          snippet: (rawLines[c.line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.ts-ignore")?.fix ?? "",
        });
      }

      if (
        /^\s*eslint-disable(?:-next-line|-line)?\s*$/.test(c.text) ||
        /^\s*eslint-disable\b(?!-(?:next-line|line))/.test(c.text) ||
        /^\s*biome-ignore\s*$/.test(c.text)
      ) {
        add({
          ruleId: "verify.lint-disable",
          defaultSeverity: "warn",
          file: relPath,
          line: c.line,
          col: c.col,
          message: "Blanket linter suppression disables rules without narrow scope",
          snippet: (rawLines[c.line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.lint-disable")?.fix ?? "",
        });
      }
    }

    if (lang === "python") {
      if (/^type:\s*ignore\s*(?:#.*)?$/.test(c.text) || /^noqa\s*(?:#.*)?$/.test(c.text)) {
        add({
          ruleId: "verify.lint-disable",
          defaultSeverity: "warn",
          file: relPath,
          line: c.line,
          col: c.col,
          message: "Bare Python suppression (`# type: ignore` or `# noqa`) without error code",
          snippet: (rawLines[c.line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.lint-disable")?.fix ?? "",
        });
      }
    }

    if (lang === "go" && /^nolint\s*$/.test(c.text)) {
      add({
        ruleId: "verify.lint-disable",
        defaultSeverity: "warn",
        file: relPath,
        line: c.line,
        col: c.col,
        message: "Bare `//nolint` suppression without specifying a linter",
        snippet: (rawLines[c.line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.lint-disable")?.fix ?? "",
      });
    }
  }

  // 2. TypeScript `any` escapes (only in .ts/.tsx/.mts/.cts, not .d.ts)
  const lowerRel = relPath.toLowerCase();
  if (
    lang === "js" &&
    /\.(?:ts|tsx|mts|cts)$/.test(lowerRel) &&
    !lowerRel.endsWith(".d.ts")
  ) {
    const anyRe = /\bas\s+any\b|:\s*any(?=\s*(?:[,)=;|&>{[\]]|$))|<any>/g;
    let m;
    while ((m = anyRe.exec(code)) !== null) {
      const { line, col } = indexToLineCol(lineStarts, m.index);
      add({
        ruleId: "verify.any-escape",
        defaultSeverity: "warn",
        file: relPath,
        line,
        col,
        message: `TypeScript \`any\` escape "${m[0].trim()}" bypasses type safety`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.any-escape")?.fix ?? "",
      });
    }
  }

  // 3. Rust blanket #[allow(...)]
  if (lang === "rust") {
    const allowRe = /#\[allow\((?:warnings|clippy::all)\)\]/g;
    let m;
    while ((m = allowRe.exec(code)) !== null) {
      const { line, col } = indexToLineCol(lineStarts, m.index);
      add({
        ruleId: "verify.lint-disable",
        defaultSeverity: "warn",
        file: relPath,
        line,
        col,
        message: `Blanket Rust lint suppression ${m[0]}`,
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.lint-disable")?.fix ?? "",
      });
    }
  }

  // 4. Silent error swallowing (`verify.empty-catch`)
  if (lang === "js") {
    const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)?\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)/g;
    let m;
    while ((m = catchRe.exec(code)) !== null) {
      const { line, col } = indexToLineCol(lineStarts, m.index);
      // Comments are blanked in `code`, so compare with the original text: a written reason is a warning.
      const { line: endLine } = indexToLineCol(lineStarts, m.index + m[0].length);
      const explained = comments.some((c) => c.line >= line && c.line <= endLine && !/verify-guard-ignore/.test(c.text));
      add({
        ruleId: "verify.empty-catch",
        defaultSeverity: explained ? "warn" : "error",
        file: relPath,
        line,
        col,
        message: explained ? "Catch block only has a comment, the error is ignored" : "Empty catch block silently swallows errors",
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-catch")?.fix ?? "",
      });
    }
  } else if (lang === "python") {
    const exceptRe = /^([ \t]*)except(?:\s+[^:\n]+)?:\s*(?:(?:pass|\.\.\.)[ \t]*$|\n\1[ \t]+(?:pass|\.\.\.)[ \t]*(?=\n|$))/gm;
    let m;
    while ((m = exceptRe.exec(code)) !== null) {
      const { line, col } = indexToLineCol(lineStarts, m.index);
      add({
        ruleId: "verify.empty-catch",
        defaultSeverity: "error",
        file: relPath,
        line,
        col,
        message: "Python except block with `pass` silently swallows exceptions",
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-catch")?.fix ?? "",
      });
    }
  } else if (lang === "go") {
    const goErrRe = /\bif\s+[A-Za-z_]\w*\s*!=\s*nil\s*\{\s*\}/g;
    let m;
    while ((m = goErrRe.exec(code)) !== null) {
      const { line, col } = indexToLineCol(lineStarts, m.index);
      add({
        ruleId: "verify.empty-catch",
        defaultSeverity: "error",
        file: relPath,
        line,
        col,
        message: "Empty `if err != nil {}` block silently ignores errors",
        snippet: (rawLines[line - 1] ?? "").trim(),
        fix: RULE_MAP.get("verify.empty-catch")?.fix ?? "",
      });
    }
  }

  // 5. Test-specific rules (skipped tests, empty tests, no-assertions, tautological asserts)
  if (testFile || lang === "rust") {
    // 5a. Skipped tests
    if (testFile && lang === "js") {
      const skipRe = /\b(?:(?:it|test|describe)\.(?:skip|fixme)|xit|xtest|xdescribe)\s*\(/g;
      let m;
      while ((m = skipRe.exec(code)) !== null) {
        const { line, col } = indexToLineCol(lineStarts, m.index);
        add({
          ruleId: "verify.skipped-test",
          defaultSeverity: "error",
          file: relPath,
          line,
          col,
          message: `Skipped test marker "${m[0].replace(/\($/, "").trim()}" disables verification`,
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.skipped-test")?.fix ?? "",
        });
      }
    } else if (testFile && lang === "python") {
      const pySkipRe = /@(?:pytest\.mark\.skip(?:if)?|unittest\.skip(?:If|Unless)?)\b/g;
      let m;
      while ((m = pySkipRe.exec(code)) !== null) {
        const { line, col } = indexToLineCol(lineStarts, m.index);
        add({
          ruleId: "verify.skipped-test",
          defaultSeverity: "error",
          file: relPath,
          line,
          col,
          message: `Skipped Python test decorator "${m[0]}" disables verification`,
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.skipped-test")?.fix ?? "",
        });
      }
    } else if (testFile && lang === "go") {
      const goSkipRe = /\bt\.(?:Skip|Skipf|SkipNow)\s*\(/g;
      let m;
      while ((m = goSkipRe.exec(code)) !== null) {
        const { line, col } = indexToLineCol(lineStarts, m.index);
        add({
          ruleId: "verify.skipped-test",
          defaultSeverity: "error",
          file: relPath,
          line,
          col,
          message: `Skipped Go test call "${m[0].replace(/\($/, "").trim()}" disables verification`,
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.skipped-test")?.fix ?? "",
        });
      }
    } else if (lang === "rust") {
      const rustSkipRe = /#\[ignore(?:\s*=\s*[^\]]+)?\]/g;
      let m;
      while ((m = rustSkipRe.exec(code)) !== null) {
        const { line, col } = indexToLineCol(lineStarts, m.index);
        add({
          ruleId: "verify.skipped-test",
          defaultSeverity: "error",
          file: relPath,
          line,
          col,
          message: "Rust `#[ignore]` attribute skips test execution",
          snippet: (rawLines[line - 1] ?? "").trim(),
          fix: RULE_MAP.get("verify.skipped-test")?.fix ?? "",
        });
      }
    }

    // 5b. Tautological assertions (check only on lines where `codeLines` actually contains `expect`/`assert`)
    for (let i = 0; i < codeLines.length; i++) {
      const cl = codeLines[i];
      if (!/\b(?:expect|assert|assert_eq)\b/.test(cl)) continue;
      const isTautological =
        /\bexpect\(\s*(true|false|null|undefined|\d+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/.test(cl) ||
        /\bexpect\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/.test(cl) ||
        /\bexpect\(\s*false\s*\)\s*\.\s*toBeFalsy\s*\(\s*\)/.test(cl) ||
        /\bassert(?:\.ok)?\s*\(\s*true\s*(?:,[^)]*)?\)/.test(cl) ||
        /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(true|false|null|\d+)\s*,\s*\1\s*(?:,[^)]*)?\)/.test(cl) ||
        (lang === "python" && (/^\s*assert\s+True\s*(?:$|,)/.test(cl) || /\bself\.assertTrue\(\s*True\s*\)/.test(cl) || /\bself\.assertEqual\(\s*(True|False|\d+)\s*,\s*\1\s*\)/.test(cl))) ||
        (lang === "rust" && (/\bassert!\(\s*true\s*\)/.test(cl) || /\bassert_eq!\(\s*(true|false|\d+)\s*,\s*\1\s*\)/.test(cl)));

      if (isTautological) {
        add({
          ruleId: "verify.tautological-assert",
          defaultSeverity: "error",
          file: relPath,
          line: i + 1,
          col: 1,
          message: "Tautological assertion always passes regardless of implementation",
          snippet: (rawLines[i] ?? "").trim(),
          fix: RULE_MAP.get("verify.tautological-assert")?.fix ?? "",
        });
      }
    }

    // 5c. Empty tests and assertion-free tests
    const blockFindings =
      lang === "js" && testFile
        ? scanJsTestBlocks(code, lineStarts, rawLines, relPath)
        : lang === "python" && testFile
          ? scanPythonTestBlocks(codeLines, rawLines, relPath)
          : lang === "go" && testFile
            ? scanBraceTestBlocks("go", code, lineStarts, rawLines, relPath)
            : lang === "rust"
              ? scanBraceTestBlocks("rust", code, lineStarts, rawLines, relPath)
              : [];

    for (const bf of blockFindings) {
      add(bf);
    }
  }

  return rawFindings;
}
