// @ts-check

/**
 * @typedef {object} ParsedImport
 * @property {string} specifier
 * @property {"esm" | "side-effect" | "dynamic" | "require" | "mock" | "reexport"} kind
 * @property {string[]} names Imported named symbols from target (excluding "default")
 * @property {boolean} defaultImport Whether default export is imported
 * @property {boolean} namespace Whether entire module namespace (* as ns, require, dynamic) is used
 * @property {boolean} typeOnly Whether import is strictly `import type`
 * @property {number} line 1-based line number
 *
 * @typedef {object} ReexportEntry
 * @property {string} specifier
 * @property {boolean} all True for `export * from "..."`
 * @property {{ local: string, exported: string }[]} items Named re-exports (empty when `all` is true)
 * @property {number} line
 *
 * @typedef {object} NamedExport
 * @property {string} name
 * @property {number} line
 * @property {boolean} isType
 *
 * @typedef {object} ParsedModule
 * @property {ParsedImport[]} imports
 * @property {NamedExport[]} namedExports
 * @property {boolean} hasDefault
 * @property {number | null} defaultLine
 * @property {ReexportEntry[]} reexports
 * @property {boolean} isCommonJs
 * @property {boolean} hasShebang
 */

/**
 * @typedef {object} StringEntry
 * @property {string} value
 * @property {number} line
 */

const REGEX_PRECEDERS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

const REGEX_KEYWORD_PRECEDERS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "await",
  "yield",
  "else",
  "do",
]);

/**
 * Mask comments, regex literals, and string literals while preserving line numbers.
 * Non-interpolated strings and templates are replaced with `__STR_<index>__`.
 * @param {string} source
 * @returns {{ masked: string, strings: StringEntry[] }}
 */
export function maskSource(source) {
  /** @type {StringEntry[]} */
  const strings = [];
  /** @type {string[]} */
  const out = [];
  let i = 0;
  let line = 1;
  let lastSigChar = "";
  let lastWord = "";

  // Strip UTF-8 BOM and hashbang while preserving line count
  if (source.startsWith("\uFEFF")) {
    i = 1;
  }
  if (source.startsWith("#!", i)) {
    while (i < source.length && source[i] !== "\n") {
      out.push(" ");
      i += 1;
    }
  }

  const len = source.length;

  /**
   * Decide whether `/` at current position begins a regex literal.
   * @returns {boolean}
   */
  function isRegexStart() {
    if (!lastSigChar) return true;
    if (REGEX_PRECEDERS.has(lastSigChar)) return true;
    if (lastWord && REGEX_KEYWORD_PRECEDERS.has(lastWord)) return true;
    return false;
  }

  /**
   * Read a quoted string literal starting at index `i`.
   * @param {string} quote
   */
  function readQuotedString(quote) {
    const startLine = line;
    i += 1; // skip opening quote
    let value = "";
    let newlines = 0;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === "\n") {
          newlines += 1;
          line += 1;
        } else if (next !== undefined) {
          value += decodeEscape(next);
        }
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      if (ch === "\n") {
        newlines += 1;
        line += 1;
        // Unterminated single/double quote at EOL
        i += 1;
        break;
      }
      value += ch;
      i += 1;
    }
    const id = strings.length;
    strings.push({ value, line: startLine });
    out.push(` __STR_${id}__ `);
    for (let n = 0; n < newlines; n++) out.push("\n");
    lastSigChar = '"';
    lastWord = "";
  }

  /**
   * Read a template literal starting at index `i`.
   * Simple templates without `${...}` become `__STR_<id>__`.
   */
  function readTemplateLiteral() {
    const startLine = line;
    i += 1; // skip opening `
    let value = "";
    let hasInterpolation = false;
    let newlines = 0;
    /** @type {string[]} */
    const interpChunks = [];

    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === "\n") {
          newlines += 1;
          line += 1;
        } else if (next !== undefined) {
          value += decodeEscape(next);
        }
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        break;
      }
      if (ch === "$" && source[i + 1] === "{") {
        hasInterpolation = true;
        i += 2;
        let depth = 1;
        let inner = "";
        while (i < len && depth > 0) {
          const ic = source[i];
          if (ic === "{") depth += 1;
          else if (ic === "}") {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          } else if (ic === "\n") {
            line += 1;
          }
          inner += ic;
          i += 1;
        }
        // Recursively mask inside template interpolation so require/import inside ${...} still works
        const nested = maskSource(inner);
        const baseOffset = strings.length;
        for (const s of nested.strings) {
          strings.push({ value: s.value, line: startLine });
        }
        const reindexed = nested.masked.replace(/__STR_(\d+)__/g, (_m, n) => {
          return `__STR_${baseOffset + Number(n)}__`;
        });
        interpChunks.push(`(${reindexed})`);
        continue;
      }
      if (ch === "\n") {
        newlines += 1;
        line += 1;
      }
      value += ch;
      i += 1;
    }

    if (!hasInterpolation) {
      const id = strings.length;
      strings.push({ value, line: startLine });
      out.push(` __STR_${id}__ `);
    } else {
      out.push(` __TMPL__ ${interpChunks.join(" ")} `);
    }
    for (let n = 0; n < newlines; n++) out.push("\n");
    lastSigChar = "`";
    lastWord = "";
  }

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      out.push(" ");
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") {
          line += 1;
          out.push("\n");
        }
        i += 1;
      }
      out.push(" ");
      continue;
    }

    // Regex literal
    if (ch === "/" && isRegexStart()) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          i += 1;
          while (i < len && /[a-zA-Z]/.test(source[i])) i += 1;
          break;
        } else if (rc === "\n") {
          line += 1;
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(" __REGEX__ ");
      lastSigChar = ")";
      lastWord = "";
      continue;
    }

    if (ch === "'" || ch === '"') {
      readQuotedString(ch);
      continue;
    }

    if (ch === "`") {
      readTemplateLiteral();
      continue;
    }

    if (ch === "\n") {
      line += 1;
      out.push("\n");
      i += 1;
      continue;
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      if (/[a-zA-Z0-9_$]/.test(ch)) {
        if (/[a-zA-Z0-9_$]/.test(lastSigChar)) {
          lastWord += ch;
        } else {
          lastWord = ch;
        }
      } else {
        lastWord = "";
      }
      lastSigChar = ch;
    }
    i += 1;
  }

  return { masked: out.join(""), strings };
}

/**
 * Decode simple string escape character.
 * @param {string} ch
 * @returns {string}
 */
function decodeEscape(ch) {
  switch (ch) {
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    default:
      return ch;
  }
}

/**
 * Compute 1-based line number at a character offset in masked source.
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Parse `{ a, b as c, type D, default as e }` export or import specifier list.
 * @param {string} inside
 * @returns {{ local: string, exported: string }[]}
 */
function parseSpecifierList(inside) {
  /** @type {{ local: string, exported: string }[]} */
  const result = [];
  for (const rawPart of inside.split(",")) {
    let part = rawPart.trim();
    if (!part) continue;
    part = part.replace(/^type\s+/, "").trim();
    const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    if (asMatch) {
      result.push({ local: asMatch[1], exported: asMatch[2] });
    } else if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      result.push({ local: part, exported: part });
    }
  }
  return result;
}

/**
 * Parse import clause before `from __STR_k__`.
 * @param {string} clause
 * @returns {{ names: string[], defaultImport: boolean, namespace: boolean }}
 */
function parseImportClause(clause) {
  /** @type {string[]} */
  const names = [];
  let defaultImport = false;
  let namespace = false;

  let rest = clause.trim();
  const braceStart = rest.indexOf("{");
  if (braceStart !== -1) {
    const braceEnd = rest.lastIndexOf("}");
    if (braceEnd > braceStart) {
      const inside = rest.slice(braceStart + 1, braceEnd);
      for (const item of parseSpecifierList(inside)) {
        if (item.local === "default") {
          defaultImport = true;
        } else {
          names.push(item.local);
        }
      }
      rest = `${rest.slice(0, braceStart)} ${rest.slice(braceEnd + 1)}`.trim();
    }
  }

  for (const rawSegment of rest.split(",")) {
    const seg = rawSegment.trim();
    if (!seg) continue;
    if (/^\*\s+as\s+[A-Za-z_$][\w$]*$/.test(seg)) {
      namespace = true;
    } else if (/^[A-Za-z_$][\w$]*$/.test(seg)) {
      defaultImport = true;
    }
  }

  return { names, defaultImport, namespace };
}

/**
 * Extract bound identifier names from a JS/TS `const/let/var` declarator list.
 * Supports simple identifiers, `{ a, b: c = 1, ...rest }`, and `[x, y]`.
 * @param {string} declText
 * @returns {string[]}
 */
function extractVarExportNames(declText) {
  /** @type {string[]} */
  const names = [];
  let i = 0;
  const len = declText.length;

  function skipWs() {
    while (i < len && /\s/.test(declText[i])) i += 1;
  }

  /**
   * Read an identifier if present.
   * @returns {string | null}
   */
  function readIdent() {
    skipWs();
    const m = /^[A-Za-z_$][\w$]*/.exec(declText.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  }

  /**
   * Skip balanced delimiters (`{...}`, `[...]`, `(...)`, `<...>`) or expression up to `,` / `;` / `\n`.
   * @param {string} stopChars
   */
  function skipExpr(stopChars) {
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let angle = 0;
    while (i < len) {
      const ch = declText[i];
      if (paren === 0 && brace === 0 && bracket === 0 && angle === 0 && stopChars.includes(ch)) {
        return;
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "<" && declText[i + 1] !== "=") angle += 1;
      else if (ch === ">" && declText[i - 1] !== "=") angle = Math.max(0, angle - 1);
      i += 1;
    }
  }

  /**
   * Parse a binding pattern (identifier, `{...}`, `[...]`).
   */
  function parseBinding() {
    skipWs();
    if (i >= len) return;
    const ch = declText[i];
    if (ch === "{") {
      i += 1;
      while (i < len) {
        skipWs();
        if (declText[i] === "}") {
          i += 1;
          return;
        }
        if (declText.slice(i, i + 3) === "...") {
          i += 3;
          const restName = readIdent();
          if (restName) names.push(restName);
          skipExpr(",}");
        } else {
          const key = readIdent();
          if (!key) {
            i += 1;
            continue;
          }
          skipWs();
          if (declText[i] === ":") {
            i += 1;
            parseBinding();
            skipExpr(",}");
          } else {
            names.push(key);
            skipExpr(",}");
          }
        }
        skipWs();
        if (declText[i] === ",") i += 1;
      }
      return;
    }
    if (ch === "[") {
      i += 1;
      while (i < len) {
        skipWs();
        if (declText[i] === "]") {
          i += 1;
          return;
        }
        if (declText[i] === ",") {
          i += 1;
          continue;
        }
        if (declText.slice(i, i + 3) === "...") {
          i += 3;
        }
        parseBinding();
        skipExpr(",]");
        skipWs();
        if (declText[i] === ",") i += 1;
      }
      return;
    }
    const id = readIdent();
    if (id) names.push(id);
  }

  while (i < len) {
    parseBinding();
    skipWs();
    // Optional TypeScript type annotation `: Type`
    if (declText[i] === ":") {
      i += 1;
      skipExpr("=,;\n");
    }
    skipWs();
    if (declText[i] === "=") {
      i += 1;
      skipExpr(",;");
    }
    skipWs();
    if (declText[i] === ",") {
      i += 1;
      continue;
    }
    break;
  }

  return names;
}

/**
 * Parse imports, re-exports, and exports from a JS/TS source string.
 * @param {string} source
 * @returns {ParsedModule}
 */
export function parseModule(source) {
  const hasShebang = source.trimStart().startsWith("#!");
  const { masked, strings } = maskSource(source);
  /** @type {ParsedImport[]} */
  const imports = [];
  /** @type {NamedExport[]} */
  const namedExports = [];
  /** @type {ReexportEntry[]} */
  const reexports = [];
  let hasDefault = false;
  /** @type {number | null} */
  let defaultLine = null;
  let isCommonJs = false;

  /** @type {Set<string>} */
  const seenNamed = new Set();

  /**
   * Add a named export once.
   * @param {string} name
   * @param {number} line
   * @param {boolean} [isType]
   */
  function addNamedExport(name, line, isType = false) {
    if (!name) return;
    if (name === "default") {
      hasDefault = true;
      if (defaultLine === null) defaultLine = line;
      return;
    }
    if (seenNamed.has(name)) return;
    seenNamed.add(name);
    namedExports.push({ name, line, isType });
  }

  // 1. Static ES imports:
  //    a) Side-effect: import __STR_k__
  //    b) Clause: import [type] <clause> from __STR_k__
  // Ensure `import` is not preceded by `.` (like `foo.import`)
  const sideEffectRe = /(?:^|[^.\w$])import\s+__STR_(\d+)__/g;
  for (const m of masked.matchAll(sideEffectRe)) {
    const strEntry = strings[Number(m[1])];
    if (strEntry) {
      imports.push({
        specifier: strEntry.value,
        kind: "side-effect",
        names: [],
        defaultImport: false,
        namespace: false,
        typeOnly: false,
        line: strEntry.line,
      });
    }
  }

  const esmImportRe =
    /(?:^|[^.\w$])import\s+(type\s+)?([^;()=]*?)\s+from\s+__STR_(\d+)__/g;
  for (const m of masked.matchAll(esmImportRe)) {
    const clause = m[2];
    // Guard against matching across an earlier unclosed statement
    if (/\b(?:import|export)\b/.test(clause)) continue;
    const strEntry = strings[Number(m[3])];
    if (!strEntry) continue;
    const parsedClause = parseImportClause(clause);
    imports.push({
      specifier: strEntry.value,
      kind: "esm",
      names: parsedClause.names,
      defaultImport: parsedClause.defaultImport,
      namespace: parsedClause.namespace,
      typeOnly: Boolean(m[1]),
      line: strEntry.line,
    });
  }

  // 2. Dynamic imports: import(__STR_k__)
  const dynImportRe = /(?:^|[^.\w$])import\s*\(\s*__STR_(\d+)__\s*(?:,[^)]*)?\)/g;
  for (const m of masked.matchAll(dynImportRe)) {
    const strEntry = strings[Number(m[1])];
    if (strEntry) {
      imports.push({
        specifier: strEntry.value,
        kind: "dynamic",
        names: [],
        defaultImport: false,
        namespace: true,
        typeOnly: false,
        line: strEntry.line,
      });
    }
  }

  // 3. CommonJS require(__STR_k__) / require.resolve(__STR_k__)
  const requireRe = /(?:^|[^.\w$])require(?:\.resolve)?\s*\(\s*__STR_(\d+)__\s*\)/g;
  for (const m of masked.matchAll(requireRe)) {
    const strEntry = strings[Number(m[1])];
    if (strEntry) {
      imports.push({
        specifier: strEntry.value,
        kind: "require",
        names: [],
        defaultImport: false,
        namespace: true,
        typeOnly: false,
        line: strEntry.line,
      });
    }
  }

  // 4. Test mocks: vi.mock(__STR_k__), jest.mock(__STR_k__), mock.module(__STR_k__)
  const mockRe = /\b(?:vi|jest)\.mock\s*\(\s*__STR_(\d+)__|\bmock\.module\s*\(\s*__STR_(\d+)__/g;
  for (const m of masked.matchAll(mockRe)) {
    const idx = m[1] !== undefined ? Number(m[1]) : Number(m[2]);
    const strEntry = strings[idx];
    if (strEntry) {
      imports.push({
        specifier: strEntry.value,
        kind: "mock",
        names: [],
        defaultImport: false,
        namespace: true,
        typeOnly: false,
        line: strEntry.line,
      });
    }
  }

  // 5. Re-exports:
  //    a) export * from __STR_k__
  //    b) export * as ns from __STR_k__
  //    c) export [type] { ... } from __STR_k__
  const reexportAllRe = /(?:^|[^.\w$])export\s+(type\s+)?\*\s+from\s+__STR_(\d+)__/g;
  for (const m of masked.matchAll(reexportAllRe)) {
    const strEntry = strings[Number(m[2])];
    if (!strEntry) continue;
    reexports.push({
      specifier: strEntry.value,
      all: true,
      items: [],
      line: strEntry.line,
    });
    imports.push({
      specifier: strEntry.value,
      kind: "reexport",
      names: [],
      defaultImport: false,
      namespace: true,
      typeOnly: Boolean(m[1]),
      line: strEntry.line,
    });
  }

  const reexportNsRe =
    /(?:^|[^.\w$])export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+__STR_(\d+)__/g;
  for (const m of masked.matchAll(reexportNsRe)) {
    const nsName = m[1];
    const strEntry = strings[Number(m[2])];
    if (!strEntry) continue;
    addNamedExport(nsName, strEntry.line);
    reexports.push({
      specifier: strEntry.value,
      all: false,
      items: [{ local: "*", exported: nsName }],
      line: strEntry.line,
    });
    imports.push({
      specifier: strEntry.value,
      kind: "reexport",
      names: [],
      defaultImport: false,
      namespace: true,
      typeOnly: false,
      line: strEntry.line,
    });
  }

  const reexportNamedRe =
    /(?:^|[^.\w$])export\s+(type\s+)?\{([^}]*)\}\s+from\s+__STR_(\d+)__/g;
  for (const m of masked.matchAll(reexportNamedRe)) {
    const items = parseSpecifierList(m[2]);
    const strEntry = strings[Number(m[3])];
    if (!strEntry) continue;
    const isType = Boolean(m[1]);
    /** @type {string[]} */
    const importedNames = [];
    let defaultImport = false;
    for (const item of items) {
      addNamedExport(item.exported, strEntry.line, isType);
      if (item.local === "default") defaultImport = true;
      else importedNames.push(item.local);
    }
    reexports.push({
      specifier: strEntry.value,
      all: false,
      items,
      line: strEntry.line,
    });
    imports.push({
      specifier: strEntry.value,
      kind: "reexport",
      names: importedNames,
      defaultImport,
      namespace: false,
      typeOnly: isType,
      line: strEntry.line,
    });
  }

  // 6. Local export clauses: export [type] { a, b as c } (NOT followed by `from`)
  const localExportClauseRe =
    /(?:^|[^.\w$])export\s+(type\s+)?\{([^}]*)\}(?!\s*from\b)/g;
  for (const m of masked.matchAll(localExportClauseRe)) {
    const line = lineAt(masked, m.index ?? 0);
    const isType = Boolean(m[1]);
    for (const item of parseSpecifierList(m[2])) {
      addNamedExport(item.exported, line, isType);
    }
  }

  // 7. export default
  const exportDefaultRe = /(?:^|[^.\w$])export\s+default\b/g;
  for (const m of masked.matchAll(exportDefaultRe)) {
    hasDefault = true;
    if (defaultLine === null) {
      defaultLine = lineAt(masked, m.index ?? 0);
    }
  }

  // 8. Export declarations: function, class, type, interface, enum, namespace
  const exportFnClassRe =
    /(?:^|[^.\w$])export\s+(?:declare\s+)?(?:(?:async\s+)?function\s*\*?\s+|(?:abstract\s+)?class\s+|(?:const\s+)?enum\s+|interface\s+|type\s+|namespace\s+)([A-Za-z_$][\w$]*)/g;
  for (const m of masked.matchAll(exportFnClassRe)) {
    const line = lineAt(masked, m.index ?? 0);
    const full = m[0];
    const isType = /\b(?:interface|type)\s+/.test(full);
    addNamedExport(m[1], line, isType);
  }

  // 9. Export variable declarations: export [declare] const|let|var ...
  const exportVarRe = /(?:^|[^.\w$])export\s+(?:declare\s+)?(?:const|let|var)\s+([^\n;]+)/g;
  for (const m of masked.matchAll(exportVarRe)) {
    const line = lineAt(masked, m.index ?? 0);
    // If multi-line object literal or destructuring, scan forward up to `;` or balanced `=`
    const startOffset = (m.index ?? 0) + m[0].indexOf(m[1]);
    const tail = masked.slice(startOffset, startOffset + 500);
    const names = extractVarExportNames(tail);
    for (const n of names) {
      addNamedExport(n, line, false);
    }
  }

  // 10. CommonJS exports: module.exports = ... or exports.foo = ...
  const cjsAssignRe = /\bmodule\.exports\s*=/g;
  if (cjsAssignRe.test(masked)) {
    isCommonJs = true;
    hasDefault = true;
    if (defaultLine === null) defaultLine = 1;
  }
  const cjsPropRe = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  for (const m of masked.matchAll(cjsPropRe)) {
    isCommonJs = true;
    addNamedExport(m[1], lineAt(masked, m.index ?? 0), false);
  }

  return {
    imports,
    namedExports,
    hasDefault,
    defaultLine,
    reexports,
    isCommonJs,
    hasShebang,
  };
}
