// @ts-check

/**
 * @typedef {"js" | "py"} Language
 * @typedef {{
 *   masked: string,
 *   codeOnly: string,
 *   lineStarts: number[],
 * }} LexResult
 */

const REGEX_PRECEDERS = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "/", "%", "^", "~", "<", ">", "\n",
]);

const REGEX_KEYWORD_PRECEDERS = new Set([
  "return", "throw", "case", "default", "typeof", "void", "delete", "in", "of", "instanceof", "yield", "await", "else",
]);

/**
 * Compute byte/char start offset of every 1-based line in `text`.
 * @param {string} text
 * @returns {number[]}
 */
export function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/**
 * Convert a 0-based character index to 1-based `{ line, column }`.
 * @param {number[]} lineStarts
 * @param {number} index
 * @returns {{ line: number, column: number }}
 */
export function indexToLineCol(lineStarts, index) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: index - lineStarts[lineIdx] + 1 };
}

/**
 * Determine whether a `/` at `pos` in JS/TS starts a regex literal rather than division.
 * @param {string} src
 * @param {number} pos
 * @returns {boolean}
 */
function isJsRegexStart(src, pos) {
  let i = pos - 1;
  while (i >= 0 && (src[i] === " " || src[i] === "\t" || src[i] === "\r")) i--;
  if (i < 0) return true;
  const ch = src[i];
  if (REGEX_PRECEDERS.has(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) start--;
    const word = src.slice(start, i + 1);
    return REGEX_KEYWORD_PRECEDERS.has(word);
  }
  return false;
}

/**
 * Mask a character range in a char array with spaces while keeping newlines intact.
 * @param {string[]} arr
 * @param {number} from
 * @param {number} to
 */
function blankRange(arr, from, to) {
  for (let k = from; k < to; k++) {
    if (arr[k] !== "\n" && arr[k] !== "\r") arr[k] = " ";
  }
}

/**
 * Lex JS/TS source into two length-preserving views:
 * - `masked`: comments and regex literal bodies replaced by spaces
 * - `codeOnly`: comments, regex literals, and plain string bodies replaced by spaces (template `${...}` code preserved)
 * @param {string} src
 * @returns {LexResult}
 */
function lexJs(src) {
  const n = src.length;
  const masked = src.split("");
  const codeOnly = src.split("");
  const lineStarts = buildLineStarts(src);

  /** @type {Array<{ type: "brace" | "tmpl", depth: number }>} */
  const stack = [];
  let i = 0;

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      blankRange(masked, start, i);
      blankRange(codeOnly, start, i);
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      if (i < n) i += 2;
      blankRange(masked, start, i);
      blankRange(codeOnly, start, i);
      continue;
    }

    // Regex literal
    if (ch === "/" && next !== "/" && next !== "*" && isJsRegexStart(src, i)) {
      const start = i;
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < n && src[i] !== "\n") {
        const c = src[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]" && inClass) inClass = false;
        else if (c === "/" && !inClass) {
          i += 1;
          while (i < n && /[dgimsuvy]/.test(src[i])) i++;
          closed = true;
          break;
        }
        i++;
      }
      if (closed) {
        blankRange(masked, start + 1, i);
        blankRange(codeOnly, start, i);
        continue;
      }
      i = start + 1;
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n && src[i] !== "\n") {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i++;
      }
      blankRange(codeOnly, start + 1, Math.max(start + 1, i - 1));
      continue;
    }

    // Template literal start or resume
    if (ch === "`") {
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          blankRange(codeOnly, i, Math.min(n, i + 2));
          i += 2;
          continue;
        }
        if (src[i] === "`") {
          i += 1;
          break;
        }
        if (src[i] === "$" && src[i + 1] === "{") {
          stack.push({ type: "tmpl", depth: 0 });
          i += 2;
          break;
        }
        if (codeOnly[i] !== "\n" && codeOnly[i] !== "\r") codeOnly[i] = " ";
        i++;
      }
      continue;
    }

    // Track braces for template interpolations
    if (ch === "{") {
      if (stack.length > 0 && stack[stack.length - 1].type === "tmpl") {
        stack[stack.length - 1].depth += 1;
      }
      i++;
      continue;
    }

    if (ch === "}") {
      const top = stack[stack.length - 1];
      if (top && top.type === "tmpl") {
        if (top.depth > 0) {
          top.depth -= 1;
          i++;
          continue;
        }
        stack.pop();
        i += 1;
        while (i < n) {
          if (src[i] === "\\") {
            blankRange(codeOnly, i, Math.min(n, i + 2));
            i += 2;
            continue;
          }
          if (src[i] === "`") {
            i += 1;
            break;
          }
          if (src[i] === "$" && src[i + 1] === "{") {
            stack.push({ type: "tmpl", depth: 0 });
            i += 2;
            break;
          }
          if (codeOnly[i] !== "\n" && codeOnly[i] !== "\r") codeOnly[i] = " ";
          i++;
        }
        continue;
      }
    }

    i++;
  }

  return {
    masked: masked.join(""),
    codeOnly: codeOnly.join(""),
    lineStarts,
  };
}

/**
 * Lex Python source into `masked` (comments blanked) and `codeOnly` (comments + plain string bodies blanked).
 * @param {string} src
 * @returns {LexResult}
 */
function lexPython(src) {
  const n = src.length;
  const masked = src.split("");
  const codeOnly = src.split("");
  const lineStarts = buildLineStarts(src);
  let i = 0;

  while (i < n) {
    const ch = src[i];

    // Comment
    if (ch === "#") {
      const start = i;
      while (i < n && src[i] !== "\n") i++;
      blankRange(masked, start, i);
      blankRange(codeOnly, start, i);
      continue;
    }

    // String prefix (f, r, b, u, fr, rf, etc.)
    let quoteStart = i;
    let isFString = false;
    const atIdentBoundary = i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]);
    if (atIdentBoundary && /[fFrRbBuU]/.test(ch)) {
      let j = i;
      while (j < n && j - i < 2 && /[fFrRbBuU]/.test(src[j])) {
        if (src[j] === "f" || src[j] === "F") isFString = true;
        j++;
      }
      if (src[j] === "'" || src[j] === '"') {
        quoteStart = j;
      }
    }

    if (src[quoteStart] === "'" || src[quoteStart] === '"') {
      const q = src[quoteStart];
      const triple = src[quoteStart + 1] === q && src[quoteStart + 2] === q;
      const delimLen = triple ? 3 : 1;
      const bodyStart = quoteStart + delimLen;
      i = bodyStart;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (triple) {
          if (src[i] === q && src[i + 1] === q && src[i + 2] === q) {
            i += 3;
            break;
          }
        } else {
          if (src[i] === q || src[i] === "\n") {
            if (src[i] === q) i += 1;
            break;
          }
        }
        i++;
      }
      if (!isFString) {
        blankRange(codeOnly, bodyStart, Math.max(bodyStart, i - delimLen));
      } else {
        // Inside f-strings, blank plain text but keep `{expr}` slices visible in codeOnly
        let k = bodyStart;
        const bodyEnd = Math.max(bodyStart, i - delimLen);
        while (k < bodyEnd) {
          if (src[k] === "{" && src[k + 1] === "{") {
            blankRange(codeOnly, k, k + 2);
            k += 2;
          } else if (src[k] === "{") {
            let depth = 1;
            k++;
            while (k < bodyEnd && depth > 0) {
              if (src[k] === "{") depth++;
              else if (src[k] === "}") depth--;
              k++;
            }
          } else {
            if (codeOnly[k] !== "\n" && codeOnly[k] !== "\r") codeOnly[k] = " ";
            k++;
          }
        }
      }
      continue;
    }

    i++;
  }

  return {
    masked: masked.join(""),
    codeOnly: codeOnly.join(""),
    lineStarts,
  };
}

/**
 * Lex source text according to language (`js` or `py`).
 * @param {string} src
 * @param {Language} lang
 * @returns {LexResult}
 */
export function lexSource(src, lang) {
  return lang === "py" ? lexPython(src) : lexJs(src);
}
