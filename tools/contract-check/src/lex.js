// @ts-check

/**
 * Heuristic check for whether `/` at `idx` begins a JS regex literal rather than division.
 * @param {string[]} chars
 * @param {number} idx
 * @returns {boolean}
 */
function isRegexStart(chars, idx) {
  let j = idx - 1;
  while (j >= 0 && (chars[j] === " " || chars[j] === "\t" || chars[j] === "\r")) {
    j--;
  }
  if (j < 0) return true;
  const prev = chars[j];
  if ("=([,:;!&|?{}~^+-*%<>\n".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let end = j + 1;
    while (j >= 0 && /[A-Za-z0-9_$]/.test(chars[j])) j--;
    const word = chars.slice(j + 1, end).join("");
    return (
      word === "return" ||
      word === "throw" ||
      word === "case" ||
      word === "typeof" ||
      word === "void" ||
      word === "delete" ||
      word === "in" ||
      word === "instanceof" ||
      word === "of" ||
      word === "await" ||
      word === "yield" ||
      word === "else" ||
      word === "do"
    );
  }
  return false;
}

/**
 * Replace comments with spaces while keeping newlines intact so line numbers stay exact.
 * Respects single-quoted, double-quoted, backtick strings, and JS regex literals.
 * @param {string} src
 * @param {"js" | "py" | "go"} [style]
 * @returns {string}
 */
export function stripCommentsPreservingLines(src, style = "js") {
  const chars = src.split("");
  const len = chars.length;
  let i = 0;

  while (i < len) {
    const ch = chars[i];
    const next = chars[i + 1];

    // Line comment
    if ((style === "js" || style === "go") && ch === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < len && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }

    if (style === "py" && ch === "#") {
      chars[i] = " ";
      i++;
      while (i < len && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }

    // Block comment
    if ((style === "js" || style === "go") && ch === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < len && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i + 1 < len) {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 2;
      }
      continue;
    }

    // JS regex literal
    if (style === "js" && ch === "/" && next !== "/" && next !== "*" && isRegexStart(chars, i)) {
      i++;
      let inClass = false;
      while (i < len && chars[i] !== "\n") {
        if (chars[i] === "\\") {
          i += 2;
          continue;
        }
        if (chars[i] === "[" && !inClass) inClass = true;
        else if (chars[i] === "]" && inClass) inClass = false;
        else if (chars[i] === "/" && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(chars[i])) i++;
          break;
        }
        i++;
      }
      continue;
    }

    // String / template literal
    if (ch === "'" || ch === '"' || ch === "`") {
      // Python triple quotes
      if (style === "py" && chars[i + 1] === ch && chars[i + 2] === ch) {
        const q = ch;
        i += 3;
        while (i < len && !(chars[i] === q && chars[i + 1] === q && chars[i + 2] === q)) {
          if (chars[i] === "\\") i += 2;
          else i++;
        }
        i += 3;
        continue;
      }
      const quote = ch;
      i++;
      while (i < len) {
        if (chars[i] === "\\") {
          i += 2;
          continue;
        }
        if (quote !== "`" && chars[i] === "\n") {
          break;
        }
        if (chars[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    i++;
  }

  return chars.join("");
}

/**
 * Compute 1-based line number at character offset `index`.
 * @param {string} src
 * @param {number} index
 * @returns {number}
 */
export function lineNumberAt(src, index) {
  let line = 1;
  const end = Math.min(index, src.length);
  for (let i = 0; i < end; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Find the matching closing delimiter starting at `openIndex`.
 * @param {string} src
 * @param {number} openIndex
 * @param {string} openChar
 * @param {string} closeChar
 * @returns {number}
 */
export function findMatchingDelim(src, openIndex, openChar, closeChar) {
  if (src[openIndex] !== openChar) return -1;
  let depth = 0;
  let i = openIndex;

  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
          const closeBrace = findMatchingDelim(src, i + 1, "{", "}");
          if (closeBrace !== -1) {
            i = closeBrace + 1;
            continue;
          }
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Split top-level comma-separated arguments inside a call expression.
 * @param {string} text
 * @returns {string[]}
 */
export function splitTopLevelArgs(text) {
  /** @type {string[]} */
  const args = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (q === "`" && text[i] === "$" && text[i + 1] === "{") {
          const endB = findMatchingDelim(text, i + 1, "{", "}");
          if (endB !== -1) {
            i = endB + 1;
            continue;
          }
        }
        if (text[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;
    else if (ch === "," && paren === 0 && brace === 0 && bracket === 0) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  const tail = text.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/**
 * Unquote a JS/Python/Go string or template literal if static enough to resolve.
 * Returns `null` for non-literal expressions.
 * @param {string} expr
 * @returns {string | null}
 */
export function unwrapStringLiteral(expr) {
  const s = expr.trim();
  if (!s) return null;
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`"))
  ) {
    return s.slice(1, -1);
  }
  // Python f-string f"..." or r"..."
  if (
    (s.startsWith('f"') && s.endsWith('"')) ||
    (s.startsWith("f'") && s.endsWith("'"))
  ) {
    return s.slice(2, -1);
  }
  return null;
}

/**
 * Extract top-level keys from a JS/TS object literal `{ a: 1, b, "c": 3 }`.
 * Reports `hasSpread` if `...expr` is present (so callers don't assume static completeness).
 * @param {string} objText
 * @returns {{ keys: string[], hasSpread: boolean } | null}
 */
export function extractObjectKeys(objText) {
  const trimmed = objText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return { keys: [], hasSpread: false };

  const entries = splitTopLevelArgs(inner);
  /** @type {string[]} */
  const keys = [];
  let hasSpread = false;

  for (const entry of entries) {
    if (!entry) continue;
    if (entry.startsWith("...")) {
      hasSpread = true;
      continue;
    }
    const colonIdx = findTopLevelColon(entry);
    if (colonIdx !== -1) {
      const rawKey = entry.slice(0, colonIdx).trim();
      const unquoted = unwrapStringLiteral(rawKey);
      const key = unquoted ?? rawKey;
      if (/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key)) {
        keys.push(key);
      } else {
        hasSpread = true;
      }
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(entry)) {
      keys.push(entry);
    } else {
      hasSpread = true;
    }
  }

  return { keys, hasSpread };
}

/**
 * Find first top-level `:` inside an object property entry.
 * @param {string} entry
 * @returns {number}
 */
function findTopLevelColon(entry) {
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < entry.length) {
        if (entry[i] === "\\") {
          i += 2;
          continue;
        }
        if (entry[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    else if (ch === ":" && depth === 0) return i;
  }
  return -1;
}
