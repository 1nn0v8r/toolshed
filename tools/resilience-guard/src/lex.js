// @ts-check

/**
 * @typedef {{
 *   type: "ident" | "string" | "template_head" | "template_middle" | "template_tail" | "regex" | "number" | "punct" | "op" | "newline",
 *   value: string,
 *   raw?: string,
 *   flags?: string,
 *   isFString?: boolean,
 *   indent?: number,
 *   line: number,
 *   col: number,
 *   start: number,
 *   end: number,
 * }} Token
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "of",
  "else",
  "do",
  "export",
]);

const REGEX_PRECEDING_PUNCT = new Set(["(", "[", "{", ",", ";", ":"]);

/**
 * Determine whether `/` at the current position starts a regex literal in JS/TS.
 * @param {Token | undefined} prev
 * @returns {boolean}
 */
function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.type === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
  if (prev.type === "op") return prev.value !== "++" && prev.value !== "--";
  if (prev.type === "template_head" || prev.type === "template_middle") return true;
  if (prev.type === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  return false;
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

/**
 * Tokenize JavaScript / TypeScript source code, skipping comments and accurately
 * separating strings, template literals (with `${...}` expressions), and regex literals.
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenizeJs(source) {
  /** @type {Token[]} */
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  /**
   * Stack tracking template literal `${...}` brace nesting.
   * Each entry is the brace depth when `${` was opened.
   * @type {number[]}
   */
  const templateBraceStack = [];
  let braceDepth = 0;

  /** @param {number} idx */
  const colOf = (idx) => idx - lineStart + 1;

  /** @param {string} ch */
  const advanceNewline = (ch) => {
    if (ch === "\n") {
      line++;
      lineStart = i + 1;
    }
  };

  /**
   * Read a template literal segment starting after `` ` `` or `}` (when resuming template).
   * @param {"start" | "resume"} mode
   * @param {number} tokStart
   * @param {number} tokLine
   * @param {number} tokCol
   */
  const readTemplateSegment = (mode, tokStart, tokLine, tokCol) => {
    let val = "";
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < n) {
          val += ch + source[i + 1];
          if (source[i + 1] === "\n") {
            line++;
            lineStart = i + 2;
          }
          i += 2;
          continue;
        }
        i++;
        break;
      }
      if (ch === "`") {
        i++;
        const raw = source.slice(tokStart, i);
        tokens.push({
          type: mode === "start" ? "string" : "template_tail",
          value: val,
          raw,
          line: tokLine,
          col: tokCol,
          start: tokStart,
          end: i,
        });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        tokens.push({
          type: mode === "start" ? "template_head" : "template_middle",
          value: val,
          raw: source.slice(tokStart, i),
          line: tokLine,
          col: tokCol,
          start: tokStart,
          end: i,
        });
        templateBraceStack.push(braceDepth);
        braceDepth++;
        return;
      }
      val += ch;
      advanceNewline(ch);
      i++;
    }
    tokens.push({
      type: mode === "start" ? "string" : "template_tail",
      value: val,
      raw: source.slice(tokStart, i),
      line: tokLine,
      col: tokCol,
      start: tokStart,
      end: i,
    });
  };

  while (i < n) {
    const ch = source[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        advanceNewline(source[i]);
        i++;
      }
      continue;
    }

    const tokStart = i;
    const tokLine = line;
    const tokCol = colOf(i);

    // String literal ('...' or "...")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let val = "";
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          if (i + 1 < n) {
            const next = source[i + 1];
            if (next === "n") val += "\n";
            else if (next === "t") val += "\t";
            else if (next === "r") val += "\r";
            else val += next;
            if (next === "\n") {
              line++;
              lineStart = i + 2;
            }
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === "\n") {
          // Unterminated string
          break;
        }
        val += c;
        i++;
      }
      tokens.push({
        type: "string",
        value: val,
        raw: source.slice(tokStart, i),
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Template literal
    if (ch === "`") {
      i++;
      readTemplateSegment("start", tokStart, tokLine, tokCol);
      continue;
    }

    // Regex literal vs `/` or `/=`
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i++;
      let pattern = "";
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === "\n") break;
        if (c === "\\") {
          if (i + 1 < n && source[i + 1] !== "\n") {
            pattern += c + source[i + 1];
            i += 2;
            continue;
          }
          break;
        }
        if (c === "[" && !inClass) {
          inClass = true;
          pattern += c;
          i++;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          pattern += c;
          i++;
          continue;
        }
        if (c === "/" && !inClass) {
          closed = true;
          i++;
          break;
        }
        pattern += c;
        i++;
      }
      if (closed) {
        let flags = "";
        while (i < n && ((source[i] >= "a" && source[i] <= "z") || (source[i] >= "A" && source[i] <= "Z"))) {
          flags += source[i];
          i++;
        }
        tokens.push({
          type: "regex",
          value: pattern,
          flags,
          raw: source.slice(tokStart, i),
          line: tokLine,
          col: tokCol,
          start: tokStart,
          end: i,
        });
        continue;
      }
      // Fall back to division operator if not closed on the line
      i = tokStart;
    }

    // Numbers
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && i + 1 < n && source[i + 1] >= "0" && source[i + 1] <= "9")
    ) {
      while (
        i < n &&
        ((source[i] >= "0" && source[i] <= "9") ||
          (source[i] >= "a" && source[i] <= "z") ||
          (source[i] >= "A" && source[i] <= "Z") ||
          source[i] === "_" ||
          source[i] === ".")
      ) {
        i++;
      }
      tokens.push({
        type: "number",
        value: source.slice(tokStart, i),
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      i++;
      while (i < n && isIdentPart(source[i])) i++;
      tokens.push({
        type: "ident",
        value: source.slice(tokStart, i),
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Multi-char operators
    const three = source.slice(i, i + 3);
    if (three === "..." || three === "===" || three === "!==" || three === ">>>" || three === "??=") {
      i += 3;
      tokens.push({
        type: "op",
        value: three,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    const two = source.slice(i, i + 2);
    if (
      two === "=>" ||
      two === "?." ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "++" ||
      two === "--" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "**"
    ) {
      i += 2;
      tokens.push({
        type: "op",
        value: two,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Braces & template expression closing
    if (ch === "{") {
      braceDepth++;
      i++;
      tokens.push({
        type: "punct",
        value: "{",
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      if (
        templateBraceStack.length > 0 &&
        templateBraceStack[templateBraceStack.length - 1] === braceDepth
      ) {
        templateBraceStack.pop();
        readTemplateSegment("resume", tokStart, tokLine, tokCol);
        continue;
      }
      tokens.push({
        type: "punct",
        value: "}",
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Single-char punctuation / operators
    i++;
    if ("()[],;:.?".includes(ch)) {
      tokens.push({
        type: ch === "." ? "punct" : ch === "?" ? "op" : "punct",
        value: ch,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
    } else {
      tokens.push({
        type: "op",
        value: ch,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
    }
  }

  return tokens;
}

/**
 * Tokenize Python source code, tracking indentation on logical lines and skipping comments.
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenizePy(source) {
  /** @type {Token[]} */
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let parenDepth = 0;
  let atLineStart = true;

  /** @param {number} idx */
  const colOf = (idx) => idx - lineStart + 1;

  while (i < n) {
    if (atLineStart) {
      let indent = 0;
      let j = i;
      while (j < n && (source[j] === " " || source[j] === "\t")) {
        indent += source[j] === "\t" ? 4 : 1;
        j++;
      }
      if (j < n && source[j] === "\r") {
        // Handle CRLF blank lines cleanly below
      }
      const next = source[j];
      if (next === "\n" || next === "\r" || next === "#") {
        // Blank or comment-only line: advance to newline
        i = j;
        if (source[i] === "#") {
          while (i < n && source[i] !== "\n") i++;
        }
        if (source[i] === "\r") i++;
        if (source[i] === "\n") {
          line++;
          i++;
          lineStart = i;
        }
        continue;
      }
      if (parenDepth === 0) {
        tokens.push({
          type: "newline",
          value: "\n",
          indent,
          line,
          col: 1,
          start: i,
          end: j,
        });
      }
      i = j;
      atLineStart = false;
      continue;
    }

    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
      i += source[i + 1] === "\r" ? 3 : 2;
      line++;
      lineStart = i;
      continue;
    }
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      atLineStart = true;
      continue;
    }
    if (ch === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    const tokStart = i;
    const tokLine = line;
    const tokCol = colOf(i);

    // String prefix (r, f, b, u, rf, fr, br, rb)
    let prefix = "";
    if ("rfbuRFBU".includes(ch)) {
      if (source[i + 1] === "'" || source[i + 1] === '"') {
        prefix = ch.toLowerCase();
      } else if (
        i + 2 < n &&
        "rfbuRFBU".includes(source[i + 1]) &&
        (source[i + 2] === "'" || source[i + 2] === '"')
      ) {
        prefix = (ch + source[i + 1]).toLowerCase();
      }
    }

    if (prefix || ch === "'" || ch === '"') {
      i += prefix.length;
      const quote = source[i];
      const triple = source[i + 1] === quote && source[i + 2] === quote;
      const delimLen = triple ? 3 : 1;
      i += delimLen;
      const isRaw = prefix.includes("r");
      const isFString = prefix.includes("f");
      let val = "";
      while (i < n) {
        const c = source[i];
        if (c === "\\" && !isRaw) {
          if (i + 1 < n) {
            if (source[i + 1] === "\n") {
              line++;
              lineStart = i + 2;
            }
            val += c + source[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (c === "\\" && isRaw && i + 1 < n && source[i + 1] === quote) {
          val += c + source[i + 1];
          i += 2;
          continue;
        }
        if (triple) {
          if (c === quote && source[i + 1] === quote && source[i + 2] === quote) {
            i += 3;
            break;
          }
          if (c === "\n") {
            line++;
            lineStart = i + 1;
          }
          val += c;
          i++;
        } else {
          if (c === quote) {
            i++;
            break;
          }
          if (c === "\n") break;
          val += c;
          i++;
        }
      }
      tokens.push({
        type: "string",
        value: val,
        raw: source.slice(tokStart, i),
        isFString,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      while (
        i < n &&
        ((source[i] >= "0" && source[i] <= "9") ||
          (source[i] >= "a" && source[i] <= "z") ||
          (source[i] >= "A" && source[i] <= "Z") ||
          source[i] === "_" ||
          source[i] === ".")
      ) {
        i++;
      }
      tokens.push({
        type: "number",
        value: source.slice(tokStart, i),
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    // Identifiers
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      i++;
      while (
        i < n &&
        ((source[i] >= "a" && source[i] <= "z") ||
          (source[i] >= "A" && source[i] <= "Z") ||
          (source[i] >= "0" && source[i] <= "9") ||
          source[i] === "_")
      ) {
        i++;
      }
      tokens.push({
        type: "ident",
        value: source.slice(tokStart, i),
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
    if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);

    const two = source.slice(i, i + 2);
    if (
      two === "**" ||
      two === "//" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "->" ||
      two === ":="
    ) {
      i += 2;
      tokens.push({
        type: "op",
        value: two,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
      continue;
    }

    i++;
    if ("()[],;:.".includes(ch)) {
      tokens.push({
        type: "punct",
        value: ch,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
    } else {
      tokens.push({
        type: "op",
        value: ch,
        line: tokLine,
        col: tokCol,
        start: tokStart,
        end: i,
      });
    }
  }

  return tokens;
}
