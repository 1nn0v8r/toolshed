// @ts-check

/**
 * @typedef {"js" | "python" | "go" | "rust" | "other"} LanguageFamily
 * @typedef {{ line: number, col: number, text: string, raw: string }} CommentToken
 * @typedef {{
 *   lang: LanguageFamily,
 *   rawLines: string[],
 *   codeLines: string[],
 *   comments: CommentToken[],
 * }} LexedSource
 */

const JS_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
]);

/**
 * Detect language family from file extension.
 * @param {string} ext
 * @returns {LanguageFamily}
 */
export function detectLanguage(ext) {
  const lower = ext.toLowerCase();
  if (JS_EXTS.has(lower)) return "js";
  if (lower === ".py") return "python";
  if (lower === ".go") return "go";
  if (lower === ".rs") return "rust";
  return "other";
}

/**
 * Determine if `/` at `idx` in JS/TS can start a regex literal.
 * @param {string} src
 * @param {number} idx
 * @returns {boolean}
 */
function canStartRegex(src, idx) {
  let j = idx - 1;
  while (j >= 0 && (src[j] === " " || src[j] === "\t" || src[j] === "\r" || src[j] === "\n")) {
    j--;
  }
  if (j < 0) return true;
  const ch = src[j];
  if ("=(,:![!&|?{;~^+-*%<>".includes(ch)) return true;
  if (ch === ">" && j > 0 && src[j - 1] === "=") return true; // =>
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k--;
    const word = src.slice(k + 1, j + 1);
    return REGEX_PREV_KEYWORDS.has(word);
  }
  return false;
}

/**
 * Extract comments and mask strings/comments into `codeLines` while preserving
 * exact line and column coordinates.
 * @param {string} content
 * @param {LanguageFamily} lang
 * @returns {LexedSource}
 */
export function lexSource(content, lang) {
  const normalized = content.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  if (lang === "other") {
    return { lang, rawLines, codeLines: rawLines, comments: [] };
  }

  const len = normalized.length;
  /** @type {string[]} */
  const out = new Array(len);
  /** @type {CommentToken[]} */
  const comments = [];

  let line = 1;
  let col = 1;

  /**
   * @param {number} i
   * @param {string} ch
   */
  const pushChar = (i, ch) => {
    out[i] = ch;
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
  };

  /**
   * @param {number} i
   * @param {string} ch
   */
  const maskChar = (i, ch) => {
    pushChar(i, ch === "\n" ? "\n" : " ");
  };

  /** @type {Array<{ braceDepth: number }>} */
  const templateStack = [];
  let braceBalance = 0;

  let i = 0;
  while (i < len) {
    const ch = normalized[i];
    const next = i + 1 < len ? normalized[i + 1] : "";

    // If inside a JS template literal (not inside `${...}`), continue template body.
    if (lang === "js" && templateStack.length > 0 && braceBalance === templateStack[templateStack.length - 1].braceDepth) {
      if (ch === "\\" && i + 1 < len) {
        maskChar(i, ch);
        maskChar(i + 1, normalized[i + 1]);
        i += 2;
        continue;
      }
      if (ch === "`") {
        pushChar(i, ch);
        templateStack.pop();
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        pushChar(i, "$");
        pushChar(i + 1, "{");
        braceBalance++;
        i += 2;
        continue;
      }
      maskChar(i, ch);
      i++;
      continue;
    }

    // Comments
    if ((lang === "js" || lang === "go" || lang === "rust") && ch === "/" && next === "/") {
      const startLine = line;
      const startCol = col;
      const start = i;
      maskChar(i, ch);
      maskChar(i + 1, next);
      i += 2;
      while (i < len && normalized[i] !== "\n") {
        maskChar(i, normalized[i]);
        i++;
      }
      const raw = normalized.slice(start, i);
      comments.push({ line: startLine, col: startCol, text: raw.slice(2).trim(), raw });
      continue;
    }

    if ((lang === "js" || lang === "go" || lang === "rust") && ch === "/" && next === "*") {
      const startLine = line;
      const startCol = col;
      const start = i;
      maskChar(i, ch);
      maskChar(i + 1, next);
      i += 2;
      while (i < len && !(normalized[i] === "*" && normalized[i + 1] === "/")) {
        maskChar(i, normalized[i]);
        i++;
      }
      if (i < len) {
        maskChar(i, "*");
        maskChar(i + 1, "/");
        i += 2;
      }
      const raw = normalized.slice(start, i);
      const inner = raw.replace(/^\/\*/, "").replace(/\*\/$/, "").trim();
      comments.push({ line: startLine, col: startCol, text: inner, raw });
      continue;
    }

    if (lang === "python" && ch === "#") {
      const startLine = line;
      const startCol = col;
      const start = i;
      maskChar(i, ch);
      i++;
      while (i < len && normalized[i] !== "\n") {
        maskChar(i, normalized[i]);
        i++;
      }
      const raw = normalized.slice(start, i);
      comments.push({ line: startLine, col: startCol, text: raw.slice(1).trim(), raw });
      continue;
    }

    // Python triple-quoted strings
    if (
      lang === "python" &&
      ((ch === '"' && normalized.slice(i, i + 3) === '"""') ||
        (ch === "'" && normalized.slice(i, i + 3) === "'''"))
    ) {
      const quote = normalized.slice(i, i + 3);
      pushChar(i, ch);
      pushChar(i + 1, ch);
      pushChar(i + 2, ch);
      i += 3;
      while (i < len && normalized.slice(i, i + 3) !== quote) {
        if (normalized[i] === "\\" && i + 1 < len) {
          maskChar(i, normalized[i]);
          maskChar(i + 1, normalized[i + 1]);
          i += 2;
        } else {
          maskChar(i, normalized[i]);
          i++;
        }
      }
      if (i < len) {
        pushChar(i, ch);
        pushChar(i + 1, ch);
        pushChar(i + 2, ch);
        i += 3;
      }
      continue;
    }

    // Rust raw strings: r#"..."# or r"..."
    if (lang === "rust" && ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let k = i + 1;
      while (k < len && normalized[k] === "#") {
        hashes++;
        k++;
      }
      if (k < len && normalized[k] === '"') {
        for (let p = i; p <= k; p++) pushChar(p, normalized[p]);
        i = k + 1;
        const endSeq = '"' + "#".repeat(hashes);
        while (i < len && normalized.slice(i, i + endSeq.length) !== endSeq) {
          maskChar(i, normalized[i]);
          i++;
        }
        if (i < len) {
          for (let p = 0; p < endSeq.length; p++) {
            pushChar(i + p, endSeq[p]);
          }
          i += endSeq.length;
        }
        continue;
      }
    }

    // Go raw backtick string
    if (lang === "go" && ch === "`") {
      pushChar(i, "`");
      i++;
      while (i < len && normalized[i] !== "`") {
        maskChar(i, normalized[i]);
        i++;
      }
      if (i < len) {
        pushChar(i, "`");
        i++;
      }
      continue;
    }

    // JS template literal start
    if (lang === "js" && ch === "`") {
      pushChar(i, "`");
      templateStack.push({ braceDepth: braceBalance });
      i++;
      continue;
    }

    // Standard quoted strings
    if (ch === '"' || ch === "'") {
      // Rust lifetimes like `'a` or `'static` are not char literals
      if (lang === "rust" && ch === "'") {
        const slice = normalized.slice(i + 1, i + 12);
        const closeMatch = /^(\\[\\'"nrt0x]|\\u\{[0-9a-fA-F]+\}|[^'\\\n])'/.exec(slice);
        if (!closeMatch) {
          pushChar(i, ch);
          i++;
          continue;
        }
      }
      const quote = ch;
      pushChar(i, quote);
      i++;
      while (i < len && normalized[i] !== quote && normalized[i] !== "\n") {
        if (normalized[i] === "\\" && i + 1 < len) {
          maskChar(i, normalized[i]);
          maskChar(i + 1, normalized[i + 1]);
          i += 2;
        } else {
          maskChar(i, normalized[i]);
          i++;
        }
      }
      if (i < len && normalized[i] === quote) {
        pushChar(i, quote);
        i++;
      }
      continue;
    }

    // JS regex literal
    if (lang === "js" && ch === "/" && next !== "/" && next !== "*" && canStartRegex(normalized, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && normalized[j] !== "\n") {
        const rc = normalized[j];
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        pushChar(i, "/");
        for (let p = i + 1; p < j; p++) maskChar(p, normalized[p]);
        pushChar(j, "/");
        i = j + 1;
        while (i < len && /[a-z]/i.test(normalized[i])) {
          pushChar(i, normalized[i]);
          i++;
        }
        continue;
      }
    }

    // Track brace balance for JS template `${...}` expressions
    if (lang === "js") {
      if (ch === "{") {
        braceBalance++;
      } else if (ch === "}") {
        if (templateStack.length > 0 && braceBalance === templateStack[templateStack.length - 1].braceDepth + 1) {
          braceBalance--;
          pushChar(i, "}");
          i++;
          continue;
        }
        if (braceBalance > 0) braceBalance--;
      }
    }

    pushChar(i, ch);
    i++;
  }

  return {
    lang,
    rawLines,
    codeLines: out.join("").split("\n"),
    comments,
  };
}
