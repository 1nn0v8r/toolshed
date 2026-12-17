// @ts-check

/**
 * Strip single-line (//), block comments, and trailing commas from JSONC text
 * while preserving string literals untouched.
 * @param {string} input
 * @returns {string}
 */
export function stripJsonc(input) {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas outside strings
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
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
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) {
        k++;
      }
      if (out[k] === "}" || out[k] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

/**
 * Parse JSON or JSONC text into an object.
 * @param {string} raw
 * @param {boolean} allowJsonc
 * @returns {{ ok: true, data: Record<string, unknown> } | { ok: false, error: string }}
 */
export function parseJsonConfig(raw, allowJsonc) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  try {
    const source = allowJsonc ? stripJsonc(text) : text;
    const parsed = JSON.parse(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Expected top-level JSON object" };
    }
    return { ok: true, data: /** @type {Record<string, unknown>} */ (parsed) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Split a TOML key path like `a."b.c".d` into key segments.
 * @param {string} rawKey
 * @returns {string[]}
 */
function parseKeyPath(rawKey) {
  /** @type {string[]} */
  const keys = [];
  let i = 0;
  const s = rawKey.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === ".")) i++;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = "";
      while (i < s.length && s[i] !== quote) {
        if (quote === '"' && s[i] === "\\" && i + 1 < s.length) {
          i++;
        }
        buf += s[i++];
      }
      i++;
      keys.push(buf);
    } else {
      let buf = "";
      while (i < s.length && s[i] !== "." && s[i] !== " " && s[i] !== "\t") {
        buf += s[i++];
      }
      if (buf) keys.push(buf);
    }
  }
  return keys;
}

/**
 * Strip an unquoted TOML comment (`# ...`) from a single-line slice.
 * @param {string} line
 * @returns {string}
 */
function stripTomlComment(line) {
  let quote = "";
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) {
        quote = "";
      }
      escaped = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parse a TOML value starting at index `start` inside `src`.
 * @param {string} src
 * @param {number} start
 * @returns {{ value: unknown, next: number }}
 */
function parseTomlValue(src, start) {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (i >= src.length) {
    throw new Error("Unexpected end of TOML value");
  }

  const ch = src[i];

  // Multiline basic string """...""" or literal '''...'''
  if (src.slice(i, i + 3) === '"""' || src.slice(i, i + 3) === "'''") {
    const delim = src.slice(i, i + 3);
    i += 3;
    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
    else if (src[i] === "\n") i += 1;
    const endIdx = src.indexOf(delim, i);
    if (endIdx === -1) throw new Error("Unterminated multiline TOML string");
    return { value: src.slice(i, endIdx), next: endIdx + 3 };
  }

  // Basic or literal string
  if (ch === '"' || ch === "'") {
    const quote = ch;
    i++;
    let buf = "";
    while (i < src.length && src[i] !== quote) {
      if (quote === '"' && src[i] === "\\") {
        const esc = src[i + 1];
        if (esc === "n") { buf += "\n"; i += 2; continue; }
        if (esc === "t") { buf += "\t"; i += 2; continue; }
        if (esc === "r") { buf += "\r"; i += 2; continue; }
        if (esc !== undefined) { buf += esc; i += 2; continue; }
      }
      if (src[i] === "\n" || src[i] === "\r") {
        throw new Error("Unterminated TOML string");
      }
      buf += src[i++];
    }
    if (src[i] !== quote) throw new Error("Unterminated TOML string");
    return { value: buf, next: i + 1 };
  }

  // Array
  if (ch === "[") {
    i++;
    /** @type {unknown[]} */
    const arr = [];
    while (i < src.length) {
      while (i < src.length) {
        if (/\s/.test(src[i]) || src[i] === ",") { i++; continue; }
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        break;
      }
      if (src[i] === "]") {
        return { value: arr, next: i + 1 };
      }
      const elem = parseTomlValue(src, i);
      arr.push(elem.value);
      i = elem.next;
    }
    throw new Error("Unterminated TOML array");
  }

  // Inline table
  if (ch === "{") {
    i++;
    /** @type {Record<string, unknown>} */
    const obj = {};
    while (i < src.length) {
      while (i < src.length && (/\s/.test(src[i]) || src[i] === ",")) i++;
      if (src[i] === "}") return { value: obj, next: i + 1 };
      const eqIdx = src.indexOf("=", i);
      if (eqIdx === -1) throw new Error("Expected '=' in TOML inline table");
      const rawK = src.slice(i, eqIdx).trim();
      const val = parseTomlValue(src, eqIdx + 1);
      setDeep(obj, parseKeyPath(rawK), val.value);
      i = val.next;
    }
    throw new Error("Unterminated TOML inline table");
  }

  // Bare token (boolean, number, date)
  let end = i;
  while (end < src.length && !/[\s,\]}#]/.test(src[end])) end++;
  const token = src.slice(i, end);
  if (token === "true") return { value: true, next: end };
  if (token === "false") return { value: false, next: end };
  if (/^[+-]?\d[\d_]*(\.[\d_]+)?([eE][+-]?\d+)?$/.test(token)) {
    return { value: Number(token.replace(/_/g, "")), next: end };
  }
  return { value: token, next: end };
}

/**
 * Set a nested property on an object by key path.
 * @param {Record<string, unknown>} root
 * @param {string[]} pathKeys
 * @param {unknown} value
 */
function setDeep(root, pathKeys, value) {
  let curr = root;
  for (let i = 0; i < pathKeys.length - 1; i++) {
    const k = pathKeys[i];
    if (k === "__proto__" || k === "constructor" || k === "prototype") return;
    const existing = curr[k];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      curr[k] = {};
    }
    curr = /** @type {Record<string, unknown>} */ (curr[k]);
  }
  const last = pathKeys[pathKeys.length - 1];
  if (last && last !== "__proto__" && last !== "constructor" && last !== "prototype") {
    curr[last] = value;
  }
}

/**
 * Ensure a table path exists and return the target table object.
 * @param {Record<string, unknown>} root
 * @param {string[]} pathKeys
 * @param {boolean} isArrayTable
 * @returns {Record<string, unknown>}
 */
function ensureTable(root, pathKeys, isArrayTable) {
  let curr = root;
  for (let i = 0; i < pathKeys.length; i++) {
    const k = pathKeys[i];
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      return curr;
    }
    const isLast = i === pathKeys.length - 1;
    if (isLast && isArrayTable) {
      if (!Array.isArray(curr[k])) curr[k] = [];
      /** @type {Record<string, unknown>} */
      const item = {};
      /** @type {unknown[]} */ (curr[k]).push(item);
      return item;
    }
    const existing = curr[k];
    if (Array.isArray(existing) && existing.length > 0) {
      curr = /** @type {Record<string, unknown>} */ (existing[existing.length - 1]);
    } else if (existing && typeof existing === "object") {
      curr = /** @type {Record<string, unknown>} */ (existing);
    } else {
      /** @type {Record<string, unknown>} */
      const next = {};
      curr[k] = next;
      curr = next;
    }
  }
  return curr;
}

/**
 * Parse a practical subset of TOML (tables, array of tables, strings, arrays, inline tables, booleans, numbers).
 * @param {string} raw
 * @returns {{ ok: true, data: Record<string, unknown> } | { ok: false, error: string }}
 */
export function parseTomlConfig(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  /** @type {Record<string, unknown>} */
  const root = {};
  let currentTable = root;
  let i = 0;

  try {
    while (i < text.length) {
      while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
        i++;
      }
      if (i >= text.length) break;

      if (text[i] === "#") {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }

      if (text[i] === "[") {
        const lineEnd = text.indexOf("\n", i);
        const rawLine = (lineEnd === -1 ? text.slice(i) : text.slice(i, lineEnd)).trim();
        const noComment = stripTomlComment(rawLine).trim();
        if (noComment.startsWith("[[") && noComment.endsWith("]]")) {
          const pathKeys = parseKeyPath(noComment.slice(2, -2));
          if (pathKeys.length === 0) throw new Error("Empty TOML array table header");
          currentTable = ensureTable(root, pathKeys, true);
          i = lineEnd === -1 ? text.length : lineEnd + 1;
          continue;
        }
        if (noComment.startsWith("[") && noComment.endsWith("]")) {
          const pathKeys = parseKeyPath(noComment.slice(1, -1));
          if (pathKeys.length === 0) throw new Error("Empty TOML table header");
          currentTable = ensureTable(root, pathKeys, false);
          i = lineEnd === -1 ? text.length : lineEnd + 1;
          continue;
        }
        throw new Error(`Invalid TOML table header: ${noComment}`);
      }

      // Key = Value (may span multiple lines for arrays/multiline strings)
      const eqIdx = text.indexOf("=", i);
      if (eqIdx === -1) {
        const rest = stripTomlComment(text.slice(i)).trim();
        if (!rest) break;
        throw new Error(`Expected '=' near: ${rest.slice(0, 40)}`);
      }
      const rawKey = text.slice(i, eqIdx).trim();
      const keyPath = parseKeyPath(rawKey);
      if (keyPath.length === 0) throw new Error("Empty TOML key");

      const val = parseTomlValue(text, eqIdx + 1);
      setDeep(currentTable, keyPath, val.value);

      // Advance to end of line after value (skip trailing spaces/comment)
      i = val.next;
      while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
      if (text[i] === "#") {
        while (i < text.length && text[i] !== "\n") i++;
      }
      if (i < text.length && text[i] !== "\r" && text[i] !== "\n") {
        throw new Error(`Unexpected trailing characters after value for "${rawKey}"`);
      }
    }
    return { ok: true, data: root };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
