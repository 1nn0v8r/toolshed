// @ts-check
import path from "node:path";

/**
 * @typedef {{
 *   exact: string,
 *   norm: string,
 *   line: number,
 *   col: number,
 *   kind: "kw" | "id" | "str" | "num" | "op" | "punct",
 *   ignored: boolean,
 * }} Token
 *
 * @typedef {{
 *   ignoredFile: boolean,
 *   lang: string,
 *   lineCount: number,
 *   tokens: Token[],
 *   lines: string[],
 * }} TokenizedFile
 */

const KEYWORDS_BY_LANG = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
    "false", "finally", "for", "from", "function", "if", "implements", "import",
    "in", "instanceof", "interface", "let", "new", "null", "of", "package",
    "private", "protected", "public", "return", "static", "super", "switch",
    "this", "throw", "true", "try", "type", "typeof", "undefined", "var",
    "void", "while", "with", "yield",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "False", "finally", "for", "from",
    "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not",
    "or", "pass", "raise", "return", "self", "True", "try", "while", "with",
    "yield",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else",
    "fallthrough", "false", "for", "func", "go", "goto", "if", "import",
    "interface", "map", "nil", "package", "range", "return", "select",
    "struct", "switch", "true", "type", "var",
  ]),
  rs: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn",
    "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in",
    "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
    "self", "Self", "static", "struct", "super", "trait", "true", "type",
    "unsafe", "use", "where", "while",
  ]),
  rb: new Set([
    "alias", "and", "begin", "break", "case", "class", "def", "defined?",
    "do", "else", "elsif", "end", "ensure", "false", "for", "if", "in",
    "module", "next", "nil", "not", "or", "redo", "rescue", "retry",
    "return", "self", "super", "then", "true", "undef", "unless", "until",
    "when", "while", "yield",
  ]),
  sh: new Set([
    "case", "do", "done", "elif", "else", "esac", "fi", "for", "function",
    "if", "in", "local", "return", "select", "then", "until", "while",
  ]),
  cstyle: new Set([
    "abstract", "async", "await", "boolean", "break", "byte", "case", "catch",
    "char", "class", "const", "continue", "default", "do", "double", "else",
    "enum", "extends", "false", "final", "finally", "float", "for", "fun",
    "guard", "if", "implements", "import", "int", "interface", "long",
    "namespace", "new", "null", "override", "package", "private", "protected",
    "protocol", "public", "readonly", "return", "sealed", "short", "sizeof",
    "static", "struct", "super", "switch", "this", "throw", "throws", "true",
    "try", "using", "val", "var", "virtual", "void", "when", "while",
  ]),
};

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "delete", "void", "await",
  "yield", "else", "do",
]);

const REGEX_PRECEDING_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "!", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">", "=>",
]);

const MULTI_CHAR_OPS = [
  "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=",
  "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "=>", "->", "::",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**",
  "<<", ">>", "...", "..",
];

/**
 * Map a file path to a language family for comment/import syntax.
 * @param {string} filePath
 * @returns {"js" | "py" | "go" | "rs" | "rb" | "sh" | "cstyle"}
 */
export function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if ([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"].includes(ext)) return "js";
  if (ext === ".py") return "py";
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rs";
  if (ext === ".rb") return "rb";
  if ([".sh", ".bash"].includes(ext)) return "sh";
  return "cstyle";
}

/**
 * Determine lines belonging to top-level import/include/use blocks when `ignoreImports` is true.
 * @param {string[]} lines
 * @param {ReturnType<typeof detectLanguage>} lang
 * @returns {Set<number>} 1-based line numbers
 */
function findImportLines(lines, lang) {
  /** @type {Set<number>} */
  const skip = new Set();
  let inMultiImport = false;
  let parenDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();

    if (inMultiImport) {
      skip.add(lineNo);
      for (const ch of trimmed) {
        if (ch === "{" || ch === "(") parenDepth += 1;
        else if (ch === "}" || ch === ")") parenDepth -= 1;
      }
      if (
        (lang === "js" && (/\bfrom\s+["'`]/.test(trimmed) || (parenDepth <= 0 && /;\s*$/.test(trimmed)))) ||
        (lang !== "js" && parenDepth <= 0)
      ) {
        inMultiImport = false;
        parenDepth = 0;
      }
      continue;
    }

    if (lang === "js") {
      if (/^(import|export\s+\{[^}]*\}\s+from|export\s+\*\s+from)\b/.test(trimmed)) {
        skip.add(lineNo);
        if (trimmed.includes("{") && !trimmed.includes("}")) {
          inMultiImport = true;
          parenDepth = 1;
        }
      } else if (/^(const|let|var)\s+[A-Za-z0-9_${},\s]+\s*=\s*require\s*\(/.test(trimmed)) {
        skip.add(lineNo);
      }
    } else if (lang === "py") {
      if (/^(import\s+\S+|from\s+\S+\s+import\b)/.test(trimmed)) {
        skip.add(lineNo);
        if (trimmed.includes("(") && !trimmed.includes(")")) {
          inMultiImport = true;
          parenDepth = 1;
        }
      }
    } else if (lang === "go") {
      if (/^import\s+\($/.test(trimmed)) {
        skip.add(lineNo);
        inMultiImport = true;
        parenDepth = 1;
      } else if (/^import\s+["`]/.test(trimmed)) {
        skip.add(lineNo);
      }
    } else if (lang === "rs") {
      if (/^(pub\s+)?use\s+/.test(trimmed)) {
        skip.add(lineNo);
      }
    } else if (lang === "cstyle") {
      if (/^(#include|using\s+[A-Za-z0-9_.]+;|import\s+[A-Za-z0-9_.*]+;)/.test(trimmed)) {
        skip.add(lineNo);
      }
    }
  }

  return skip;
}

/**
 * Tokenize source code into exact and normalized tokens with 1-based line tracking.
 * @param {string} source
 * @param {string} filePath
 * @param {{ ignoreImports?: boolean }} [opts]
 * @returns {TokenizedFile}
 */
export function tokenizeSource(source, filePath, opts = {}) {
  const lang = detectLanguage(filePath);
  const lines = source.split(/\r?\n/);

  // Check file-level suppression in the first 15 lines
  for (let i = 0; i < Math.min(15, lines.length); i++) {
    if (lines[i].includes("dup-check-ignore-file")) {
      return { ignoredFile: true, lang, lineCount: lines.length, tokens: [], lines };
    }
  }

  const importLines = opts.ignoreImports !== false ? findImportLines(lines, lang) : new Set();

  /** @type {Set<number>} */
  const ignoredLines = new Set();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes("dup-check-ignore-next-line")) {
      ignoredLines.add(i + 2);
      ignoredLines.add(i + 1);
    } else if (l.includes("dup-check-ignore")) {
      ignoredLines.add(i + 1);
    }
  }

  /** @type {Token[]} */
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const hasHashComments = lang === "py" || lang === "rb" || lang === "sh";
  const hasSlashComments = lang === "js" || lang === "go" || lang === "rs" || lang === "cstyle";

  const langKeywords = KEYWORDS_BY_LANG[lang] ?? KEYWORDS_BY_LANG.cstyle;

  /** @param {string} ch */
  const advanceChar = (ch) => {
    if (ch === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    i += 1;
  };

  /** @returns {boolean} */
  const canStartRegex = () => {
    if (lang !== "js") return false;
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.kind === "kw" && REGEX_PRECEDING_KEYWORDS.has(prev.exact)) return true;
    if ((prev.kind === "op" || prev.kind === "punct") && REGEX_PRECEDING_PUNCT.has(prev.exact)) {
      return true;
    }
    return false;
  };

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advanceChar(ch);
      continue;
    }

    // Shebang on line 1
    if (i === 0 && ch === "#" && source[i + 1] === "!") {
      while (i < len && source[i] !== "\n") advanceChar(source[i]);
      continue;
    }

    // Line comments (#)
    if (hasHashComments && ch === "#") {
      while (i < len && source[i] !== "\n") advanceChar(source[i]);
      continue;
    }

    // Line comments (//)
    if (hasSlashComments && ch === "/" && source[i + 1] === "/") {
      while (i < len && source[i] !== "\n") advanceChar(source[i]);
      continue;
    }

    // Block comments (/* ... */)
    if (hasSlashComments && ch === "/" && source[i + 1] === "*") {
      advanceChar(ch);
      advanceChar(source[i]);
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        advanceChar(source[i]);
      }
      if (i < len) {
        advanceChar(source[i]);
        advanceChar(source[i]);
      }
      continue;
    }

    // Python triple-quoted strings / docstrings
    if (
      lang === "py" &&
      ((ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') ||
        (ch === "'" && source[i + 1] === "'" && source[i + 2] === "'"))
    ) {
      const startLine = line;
      const startCol = col;
      const quote = ch;
      let raw = "";
      for (let k = 0; k < 3; k++) {
        raw += source[i];
        advanceChar(source[i]);
      }
      while (
        i < len &&
        !(source[i] === quote && source[i + 1] === quote && source[i + 2] === quote)
      ) {
        if (source[i] === "\\" && i + 1 < len) {
          raw += source[i];
          advanceChar(source[i]);
        }
        if (i < len) {
          raw += source[i];
          advanceChar(source[i]);
        }
      }
      for (let k = 0; k < 3 && i < len; k++) {
        raw += source[i];
        advanceChar(source[i]);
      }
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({ exact: raw, norm: "$STR", line: startLine, col: startCol, kind: "str", ignored: isIgnored });
      continue;
    }

    // Regex literal in JS/TS
    if (ch === "/" && source[i + 1] !== "/" && source[i + 1] !== "*" && canStartRegex()) {
      const startLine = line;
      const startCol = col;
      let raw = "/";
      advanceChar("/");
      let inClass = false;
      while (i < len && source[i] !== "\n") {
        const c = source[i];
        raw += c;
        advanceChar(c);
        if (c === "\\" && i < len && source[i] !== "\n") {
          raw += source[i];
          advanceChar(source[i]);
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
      }
      while (i < len && /[a-z]/i.test(source[i])) {
        raw += source[i];
        advanceChar(source[i]);
      }
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({ exact: raw, norm: "$STR", line: startLine, col: startCol, kind: "str", ignored: isIgnored });
      continue;
    }

    // Quoted strings and template literals
    if (ch === '"' || ch === "'" || ch === "`") {
      const startLine = line;
      const startCol = col;
      const quote = ch;
      let raw = quote;
      advanceChar(quote);
      while (i < len) {
        const c = source[i];
        if (c === "\n" && quote !== "`") break;
        raw += c;
        advanceChar(c);
        if (c === "\\" && i < len) {
          raw += source[i];
          advanceChar(source[i]);
          continue;
        }
        if (c === quote) break;
      }
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({ exact: raw, norm: "$STR", line: startLine, col: startCol, kind: "str", ignored: isIgnored });
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      let raw = "";
      while (i < len && /[0-9a-fA-FxXoObB_.]/.test(source[i])) {
        raw += source[i];
        advanceChar(source[i]);
      }
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({ exact: raw, norm: "$NUM", line: startLine, col: startCol, kind: "num", ignored: isIgnored });
      continue;
    }

    // Identifiers and keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      let raw = "";
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        raw += source[i];
        advanceChar(source[i]);
      }
      const isKw = langKeywords.has(raw);
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({
        exact: raw,
        norm: isKw ? raw : "$ID",
        line: startLine,
        col: startCol,
        kind: isKw ? "kw" : "id",
        ignored: isIgnored,
      });
      continue;
    }

    // Multi-character operators
    let matchedOp = "";
    for (const op of MULTI_CHAR_OPS) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      const startLine = line;
      const startCol = col;
      for (let k = 0; k < matchedOp.length; k++) advanceChar(source[i]);
      const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
      tokens.push({
        exact: matchedOp,
        norm: matchedOp,
        line: startLine,
        col: startCol,
        kind: "op",
        ignored: isIgnored,
      });
      continue;
    }

    // Single-character operator or punctuation
    const startLine = line;
    const startCol = col;
    advanceChar(ch);
    const isIgnored = importLines.has(startLine) || ignoredLines.has(startLine);
    const kind = "{}()[],.;:".includes(ch) ? "punct" : "op";
    tokens.push({ exact: ch, norm: ch, line: startLine, col: startCol, kind, ignored: isIgnored });
  }

  return {
    ignoredFile: false,
    lang,
    lineCount: lines.length,
    tokens,
    lines,
  };
}
