// @ts-check
import { detectLanguage } from "./tokenizer.js";

/**
 * @typedef {{
 *   name: string,
 *   kind: "function" | "method",
 *   startLine: number,
 *   endLine: number,
 * }} SymbolSpan
 */

/**
 * Extract top-level / class function and method spans using brace/indentation tracking.
 * @param {string} source
 * @param {string} filePath
 * @returns {SymbolSpan[]}
 */
export function extractSymbols(source, filePath) {
  const lang = detectLanguage(filePath);
  const lines = source.split(/\r?\n/);

  if (lang === "py") {
    return extractPythonSymbols(lines);
  }
  return extractBraceSymbols(lines, lang);
}

/**
 * Push a closed Python symbol span after trimming trailing blank lines.
 * @param {SymbolSpan[]} symbols
 * @param {{ name: string, indent: number, startLine: number }} closed
 * @param {number} rawEndLine
 * @param {string[]} lines
 */
function pushPythonSymbol(symbols, closed, rawEndLine, lines) {
  let endLine = rawEndLine;
  while (endLine > closed.startLine && lines[endLine - 1].trim() === "") endLine--;
  symbols.push({
    name: closed.name,
    kind: closed.indent > 0 ? "method" : "function",
    startLine: closed.startLine,
    endLine,
  });
}

/**
 * Extract `def` / `async def` spans in Python by indentation.
 * @param {string[]} lines
 * @returns {SymbolSpan[]}
 */
function extractPythonSymbols(lines) {
  /** @type {SymbolSpan[]} */
  const symbols = [];
  /** @type {Array<{ name: string, indent: number, startLine: number }>} */
  const stack = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
      const closed = stack.pop();
      if (closed) pushPythonSymbol(symbols, closed, lineNo - 1, lines);
    }

    const m = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (m) {
      stack.push({ name: m[1], indent, startLine: lineNo });
    }
  }

  while (stack.length > 0) {
    const closed = stack.pop();
    if (closed) pushPythonSymbol(symbols, closed, lines.length, lines);
  }

  return symbols.sort((a, b) => a.startLine - b.startLine);
}

/**
 * Extract function/method spans in brace-delimited languages (JS/TS, Go, Rust, Java, C#, C++).
 * @param {string[]} lines
 * @param {string} lang
 * @returns {SymbolSpan[]}
 */
function extractBraceSymbols(lines, lang) {
  /** @type {SymbolSpan[]} */
  const symbols = [];
  let braceDepth = 0;
  /** @type {Array<{ name: string, kind: "function" | "method", startLine: number, targetDepth: number }>} */
  const openFns = [];

  /** @type {{ name: string, kind: "function" | "method", startLine: number } | null} */
  let pending = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    if (!pending) {
      const detected = matchFunctionHeader(trimmed, lang, braceDepth);
      if (detected) {
        pending = { name: detected.name, kind: detected.kind, startLine: lineNo };
      }
    }

    // Count braces ignoring simple string contents
    const stripped = stripInlineStringsAndComments(raw);
    for (let j = 0; j < stripped.length; j++) {
      const c = stripped[j];
      if (c === "{") {
        braceDepth += 1;
        if (pending) {
          openFns.push({
            name: pending.name,
            kind: pending.kind,
            startLine: pending.startLine,
            targetDepth: braceDepth - 1,
          });
          pending = null;
        }
      } else if (c === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (openFns.length > 0 && braceDepth <= openFns[openFns.length - 1].targetDepth) {
          const closed = openFns.pop();
          if (closed) {
            symbols.push({
              name: closed.name,
              kind: closed.kind,
              startLine: closed.startLine,
              endLine: lineNo,
            });
          }
        }
      }
    }

    // Cancel pending header if statement terminated without opening a block
    if (pending && stripped.includes(";") && !stripped.includes("{")) {
      pending = null;
    }
  }

  return symbols.sort((a, b) => a.startLine - b.startLine);
}

/**
 * Strip inline string literals and trailing // comments so brace counting isn't fooled.
 * @param {string} line
 * @returns {string}
 */
function stripInlineStringsAndComments(line) {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && line[i + 1] === "/") break;
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    out += c;
  }
  return out;
}

const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "else", "try", "do", "with"]);

/**
 * Match a function or method header on a single trimmed line.
 * @param {string} trimmed
 * @param {string} lang
 * @param {number} braceDepth
 * @returns {{ name: string, kind: "function" | "method" } | null}
 */
function matchFunctionHeader(trimmed, lang, braceDepth) {
  if (lang === "go") {
    const m = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed);
    if (m) return { name: m[1], kind: trimmed.includes(") " + m[1]) ? "method" : "function" };
    return null;
  }

  if (lang === "rs") {
    const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/.exec(trimmed);
    if (m) return { name: m[1], kind: braceDepth > 0 ? "method" : "function" };
    return null;
  }

  // JS / TS function declaration
  const jsFn = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/.exec(trimmed);
  if (jsFn) return { name: jsFn[1], kind: "function" };

  // JS / TS const/let/var arrow or function expression
  const jsArrow = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(trimmed);
  if (jsArrow) return { name: jsArrow[1], kind: "function" };

  const jsExpr = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?function\b/.exec(trimmed);
  if (jsExpr) return { name: jsExpr[1], kind: "function" };

  // Class method (JS/TS/Java/C#/Kotlin)
  if (braceDepth > 0) {
    const method = /^(?:(?:public|private|protected|internal|static|async|override|virtual|final|suspend)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{]+)?\{/.exec(trimmed);
    if (method && !CONTROL_WORDS.has(method[1])) {
      return { name: method[1], kind: "method" };
    }
  }

  return null;
}

/**
 * Find the innermost symbol containing `[startLine, endLine]` (or overlapping majority).
 * @param {SymbolSpan[]} symbols
 * @param {number} startLine
 * @param {number} endLine
 * @returns {string | null}
 */
export function findEnclosingSymbol(symbols, startLine, endLine) {
  /** @type {SymbolSpan | null} */
  let best = null;
  for (const sym of symbols) {
    if (sym.startLine <= endLine && sym.endLine >= startLine) {
      if (!best || (sym.endLine - sym.startLine) < (best.endLine - best.startLine)) {
        best = sym;
      }
    }
  }
  return best ? best.name : null;
}
