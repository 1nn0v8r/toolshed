// @ts-check

/**
 * @typedef {{
 *   raw: string,
 *   masked: string,
 *   line: number,
 *   column: number,
 *   snippet: string,
 *   inTransaction: boolean,
 * }} SqlStatement
 *
 * @typedef {{
 *   ignoreAll: boolean,
 *   rules: Set<string>,
 * }} SuppressionEntry
 *
 * @typedef {{
 *   fileIgnore: boolean,
 *   byLine: Map<number, SuppressionEntry>,
 * }} SuppressionMap
 */

/**
 * Compute 1-based line start offsets for a string.
 * @param {string} text
 * @returns {number[]}
 */
export function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/**
 * Convert a 0-based character offset to 1-based line and column.
 * @param {number[]} lineStarts
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
export function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return {
    line: lineIdx + 1,
    column: offset - lineStarts[lineIdx] + 1,
  };
}

/**
 * Parse inline `migrate-guard-ignore` directives from source text.
 * Supports `--`, `//`, `#`, and block comments.
 * @param {string} text
 * @returns {SuppressionMap}
 */
export function parseSuppressions(text) {
  const lines = text.split(/\r?\n/);
  /** @type {Map<number, SuppressionEntry>} */
  const byLine = new Map();
  let fileIgnore = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const lineText = lines[idx];
    if (/\bmigrate-guard-ignore-file\b/.test(lineText)) {
      fileIgnore = true;
    }
    const match = lineText.match(/\bmigrate-guard-ignore(?:\s+([a-z0-9.,\s-]+))?/i);
    if (!match) continue;

    // Ignore documentation/comments that mention the flag outside an actual comment marker
    const prefix = lineText.slice(0, match.index ?? 0);
    const hasCommentMarker =
      prefix.includes("--") || prefix.includes("//") || prefix.includes("#") || prefix.includes("/*");
    if (!hasCommentMarker) continue;

    /** @type {SuppressionEntry} */
    const entry = byLine.get(lineNum) ?? { ignoreAll: false, rules: new Set() };
    const rawRules = (match[1] ?? "").trim();
    if (!rawRules) {
      entry.ignoreAll = true;
    } else {
      const tokens = rawRules
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s.startsWith("migrate."));
      if (tokens.length === 0) {
        entry.ignoreAll = true;
      } else {
        for (const t of tokens) entry.rules.add(t);
      }
    }
    byLine.set(lineNum, entry);
  }

  return { fileIgnore, byLine };
}

/**
 * Check if `ruleId` is suppressed at `lineNum` (same line or immediately preceding line).
 * @param {SuppressionMap} suppressions
 * @param {number} lineNum
 * @param {string} ruleId
 * @returns {boolean}
 */
export function isSuppressed(suppressions, lineNum, ruleId) {
  if (suppressions.fileIgnore) return true;
  for (const candidate of [lineNum, lineNum - 1]) {
    const entry = suppressions.byLine.get(candidate);
    if (!entry) continue;
    if (entry.ignoreAll || entry.rules.has(ruleId)) return true;
  }
  return false;
}

/**
 * Match a Postgres dollar-quote tag like `$$` or `$fn$` at `pos`.
 * @param {string} text
 * @param {number} pos
 * @returns {string | null}
 */
function matchDollarTag(text, pos) {
  if (text[pos] !== "$") return null;
  const slice = text.slice(pos, pos + 64);
  const m = slice.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
  return m ? m[0] : null;
}

/**
 * Tokenize SQL text into statements while masking comments and string literals
 * so rules never false-positive on comments or quoted string values.
 * @param {string} sql
 * @param {number} [baseLineOffset] 0-based line offset when embedded in another file
 * @returns {SqlStatement[]}
 */
export function splitSqlStatements(sql, baseLineOffset = 0) {
  const lineStarts = buildLineStarts(sql);
  const lines = sql.split(/\r?\n/);

  /** @type {string[]} */
  const rawChars = [];
  /** @type {string[]} */
  const maskedChars = [];
  /** @type {SqlStatement[]} */
  const statements = [];

  let stmtFirstTokenOffset = -1;
  let inTransaction = false;

  /**
   * Flush accumulated statement buffer.
   */
  const flushStatement = () => {
    const raw = rawChars.join("");
    const masked = maskedChars.join("");
    rawChars.length = 0;
    maskedChars.length = 0;

    const trimmedMasked = masked.trim();
    if (!trimmedMasked || stmtFirstTokenOffset < 0) {
      stmtFirstTokenOffset = -1;
      return;
    }

    const pos = offsetToLineCol(lineStarts, stmtFirstTokenOffset);
    const actualLine = pos.line + baseLineOffset;
    const rawLine = (lines[pos.line - 1] ?? "").trim();
    const snippet = rawLine.length > 140 ? rawLine.slice(0, 137) + "..." : rawLine;

    // Update transaction state based on the statement's leading keywords
    const upper = trimmedMasked.replace(/\s+/g, " ").toUpperCase();
    const startsTx = /^(?:BEGIN(?:\s+(?:TRANSACTION|WORK|IMMEDIATE|DEFERRED|EXCLUSIVE))?|START\s+TRANSACTION)\b/.test(
      upper,
    );
    const endsTx = /^(?:COMMIT(?:\s+(?:TRANSACTION|WORK))?|END(?:\s+(?:TRANSACTION|WORK))?|ROLLBACK(?:\s+(?:TRANSACTION|WORK))?)\b/.test(
      upper,
    );

    const stmtInTx = startsTx ? false : endsTx ? false : inTransaction;

    statements.push({
      raw,
      masked,
      line: actualLine,
      column: pos.column,
      snippet,
      inTransaction: stmtInTx,
    });

    if (startsTx) inTransaction = true;
    else if (endsTx) inTransaction = false;

    stmtFirstTokenOffset = -1;
  };

  /**
   * Append a character to both raw and masked buffers, preserving newlines.
   * @param {string} ch
   * @param {string} maskedCh
   * @param {number} offset
   * @param {boolean} isCodeToken
   */
  const pushChar = (ch, maskedCh, offset, isCodeToken) => {
    rawChars.push(ch);
    maskedChars.push(ch === "\n" ? "\n" : maskedCh);
    if (isCodeToken && stmtFirstTokenOffset < 0 && !/\s/.test(maskedCh)) {
      stmtFirstTokenOffset = offset;
    }
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment `-- ...`
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        pushChar(sql[i], " ", i, false);
        i++;
      }
      continue;
    }

    // Block comment `/* ... */` (supports nesting like PostgreSQL)
    if (ch === "/" && next === "*") {
      let depth = 1;
      pushChar(sql[i], " ", i, false);
      pushChar(sql[i + 1], " ", i + 1, false);
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          pushChar(sql[i], " ", i, false);
          pushChar(sql[i + 1], " ", i + 1, false);
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          pushChar(sql[i], " ", i, false);
          pushChar(sql[i + 1], " ", i + 1, false);
          i += 2;
        } else {
          pushChar(sql[i], " ", i, false);
          i++;
        }
      }
      continue;
    }

    // Single-quoted string literal `'...'`
    if (ch === "'") {
      pushChar(ch, "'", i, true);
      i++;
      while (i < sql.length) {
        const cur = sql[i];
        if (cur === "'" && sql[i + 1] === "'") {
          pushChar(cur, " ", i, true);
          pushChar(sql[i + 1], " ", i + 1, true);
          i += 2;
          continue;
        }
        if (cur === "\\" && sql[i + 1] !== undefined) {
          pushChar(cur, " ", i, true);
          pushChar(sql[i + 1], " ", i + 1, true);
          i += 2;
          continue;
        }
        if (cur === "'") {
          pushChar(cur, "'", i, true);
          i++;
          break;
        }
        pushChar(cur, " ", i, true);
        i++;
      }
      continue;
    }

    // Double-quoted identifier `"..."` or backtick identifier `` `...` ``
    // Keep identifier characters intact in masked so column/table names stay visible!
    if (ch === '"' || ch === "`") {
      const quote = ch;
      pushChar(ch, ch, i, true);
      i++;
      while (i < sql.length) {
        const cur = sql[i];
        pushChar(cur, cur, i, true);
        i++;
        if (cur === quote) {
          if (sql[i] === quote) {
            pushChar(sql[i], sql[i], i, true);
            i++;
            continue;
          }
          break;
        }
      }
      continue;
    }

    // Postgres dollar-quoted string `$tag$...$tag$`
    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        for (let k = 0; k < tag.length; k++) {
          pushChar(sql[i + k], " ", i + k, true);
        }
        i += tag.length;
        while (i < sql.length) {
          if (sql.startsWith(tag, i)) {
            for (let k = 0; k < tag.length; k++) {
              pushChar(sql[i + k], " ", i + k, true);
            }
            i += tag.length;
            break;
          }
          pushChar(sql[i], " ", i, true);
          i++;
        }
        continue;
      }
    }

    // Statement terminator `;`
    if (ch === ";") {
      flushStatement();
      i++;
      continue;
    }

    pushChar(ch, ch, i, true);
    i++;
  }

  flushStatement();
  return statements;
}

/**
 * Extract embedded SQL blocks from JS/TS/Python/Ruby migration files.
 * @param {string} content
 * @returns {{ sql: string, baseLineOffset: number }[]}
 */
export function extractEmbeddedSql(content) {
  /** @type {{ sql: string, baseLineOffset: number }[]} */
  const blocks = [];
  const lineStarts = buildLineStarts(content);

  // 1. JS/TS tagged or untagged template literals near SQL calls:
  //    sql`...`, .query(`...`), .raw(`...`), .execute(`...`)
  const templateRegex =
    /(?:(?:\bsql|\braw|\bquery|\bexecute|\bexec)\s*(?:\(\s*)?)(`[\s\S]*?`)/g;
  let match;
  while ((match = templateRegex.exec(content)) !== null) {
    const literal = match[1];
    const startOffset = match.index + match[0].indexOf(literal) + 1;
    const inner = literal.slice(1, -1).replace(/\$\{[^}]*\}/g, " __expr__ ");
    if (/\b(?:CREATE|ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|SET|REINDEX)\b/i.test(inner)) {
      const pos = offsetToLineCol(lineStarts, startOffset);
      blocks.push({ sql: inner, baseLineOffset: pos.line - 1 });
    }
  }

  // 2. Python triple-quoted SQL strings in op.execute("""...""") or cursor.execute("""...""")
  const pyTripleRegex =
    /(?:\bexecute|\braw|\bquery)\s*\(\s*(?:[frubFRUB]{0,2})("""[\s\S]*?"""|'''[\s\S]*?''')/g;
  while ((match = pyTripleRegex.exec(content)) !== null) {
    const literal = match[1];
    const startOffset = match.index + match[0].indexOf(literal) + 3;
    const inner = literal.slice(3, -3).replace(/\{[^}]*\}/g, " __expr__ ");
    if (/\b(?:CREATE|ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|SET|REINDEX)\b/i.test(inner)) {
      const pos = offsetToLineCol(lineStarts, startOffset);
      blocks.push({ sql: inner, baseLineOffset: pos.line - 1 });
    }
  }

  // 3. Single/double quoted single-line SQL strings inside .execute("...") / .query("...") / .raw("...")
  const singleQuoteRegex =
    /(?:\bexecute|\braw|\bquery|\bexec)\s*\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
  while ((match = singleQuoteRegex.exec(content)) !== null) {
    const literal = match[1];
    const startOffset = match.index + match[0].indexOf(literal) + 1;
    const inner = literal.slice(1, -1);
    if (/\b(?:CREATE|ALTER|DROP|TRUNCATE|DELETE|UPDATE|SET|REINDEX)\b/i.test(inner)) {
      const pos = offsetToLineCol(lineStarts, startOffset);
      blocks.push({ sql: inner, baseLineOffset: pos.line - 1 });
    }
  }

  return blocks;
}
