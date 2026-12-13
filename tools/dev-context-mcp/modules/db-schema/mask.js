// @ts-check
// Masks secret-looking values in run_select results, including when the column
// was renamed, wrapped in a function or selected through a subquery.
//
// This stops secrets being shown by accident. It is not a permission system: a
// WHERE clause can still test a value, and a view that renames a secret column
// hides where it came from. Use a database role without access for that.
import { tokenize } from "./guard.js";
import { isSecretColumn, REDACTED } from "./redact.js";

/** @typedef {{ columns: string[], rows: unknown[][], origins?: (string | null)[] }} Result */

// Planner statistics hold real column values; *_to_xml runs SQL held in a string.
const STATS_COLUMN = /^(?:most_common_vals|most_common_elems|histogram_bounds|range_bounds_histogram)$/i;
const SQL_IN_STRING = /^(?:query|table|schema|database|cursor)_to_xml/i;
const CLAUSE_END = new Set(["GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "FETCH", "WINDOW"]);

// Words that can stand before "(" in FROM without being a function name.
const NOT_A_CALL = new Set(["FROM", "JOIN", "LATERAL", "AS", "ON", "USING", "ONLY"]);

/** @param {string} name */
const secretName = (name) => isSecretColumn(name) || STATS_COLUMN.test(name);

/** @param {import("./guard.js").Token} t */
const identOf = (t) => (t.type === "word" ? t.value : t.type === "ident" ? t.value.slice(1, -1).replace(/""/g, '"').replace(/``/g, "`") : null);

/**
 * Whether the query puts a secret column into a SELECT list, and whether it nests.
 * Using one only in WHERE, JOIN or COUNT() does not expose its value.
 * @param {string} sql
 * @param {"postgres" | "mysql"} kind
 */
export function analyzeSelect(sql, kind) {
  const r = tokenize(sql, kind);
  if ("error" in r) return { exposes: true, nested: true };
  const t = r.tokens;
  /** @param {number} i */
  const up = (i) => (t[i]?.type === "word" ? t[i].value.toUpperCase() : "");
  /** @param {number} i @param {string} v */
  const punct = (i, v) => t[i]?.type === "punct" && t[i].value === v;

  /** @type {{ clause: "select" | "from" | "args" | "other", saw: boolean }[]} */
  const stack = [{ clause: "other", saw: false }];
  /** @type {Set<string>} */
  const fromNames = new Set();
  /** @type {string[]} */
  const bare = [];
  let exposes = false, selects = 0, stars = 0, setOp = false;

  for (let i = 0; i < t.length; i++) {
    const frame = stack[stack.length - 1];
    if (punct(i, "(")) {
      // Arguments of a function in FROM, such as json_each(row_to_json(u)), are uses, not table names.
      const call = frame.clause === "from" && i > 0 && identOf(t[i - 1]) !== null && !NOT_A_CALL.has(up(i - 1));
      stack.push({ clause: call ? "args" : frame.clause, saw: false });
      continue;
    }
    if (punct(i, ")")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const word = up(i);
    if (word === "SELECT") {
      frame.clause = "select";
      frame.saw = true;
      selects++;
      let j = i + 1;
      if (["ALL", "DISTINCT"].includes(up(j))) j++;
      if (punct(j, "*") || (punct(j + 1, ".") && punct(j + 2, "*"))) stars++;
      continue;
    }
    if (word === "UNION" || word === "INTERSECT" || word === "EXCEPT") setOp = true;
    // FROM also appears in TRIM(x FROM y); it only ends a list that began with SELECT.
    if (word === "JOIN" || (word === "FROM" && frame.saw)) {
      frame.clause = "from";
      continue;
    }
    if (word === "WHERE" || (frame.saw && CLAUSE_END.has(word)) || (frame.clause === "from" && (word === "ON" || word === "USING"))) {
      frame.clause = "other";
      continue;
    }
    if (word === "COUNT" && punct(i + 1, "(")) {
      let depth = 0;
      for (i++; i < t.length; i++) {
        if (punct(i, "(")) depth++;
        else if (punct(i, ")") && --depth === 0) break;
      }
      continue;
    }
    const name = identOf(t[i]);
    if (name === null) continue;
    if (frame.clause === "from") fromNames.add(name.toLowerCase());
    if (frame.clause !== "select" && frame.clause !== "args") continue;
    if (up(i - 1) === "AS") continue; // the new name, or a type in CAST
    if (SQL_IN_STRING.test(name)) exposes = true;
    if (punct(i + 1, ".") || punct(i + 1, "(")) continue; // a table qualifier or function name
    if (secretName(name)) exposes = true;
    if (!punct(i - 1, ".")) bare.push(name.toLowerCase());
  }

  // PostgreSQL: selecting a table alias by itself returns the whole row.
  if (kind === "postgres" && bare.some((n) => fromNames.has(n))) exposes = true;
  // A star lined up against other names in a set operation, or a renamed star.
  if (setOp && stars > 0 && stars < selects) exposes = true;
  if (kind === "mysql" && stars > 0 && selects > 1 && /[\w`]\s*\(\s*[\w`]+(?:\s*,\s*[\w`]+)*\s*\)\s*(?:as\s*\(|select|$|where|order|limit|,|;)/i.test(sql)) exposes = true;
  return { exposes, nested: selects > 1 };
}

/**
 * Mask secret-looking keys inside JSON values.
 * @param {unknown} v
 * @returns {unknown}
 */
function maskJson(v) {
  if (Array.isArray(v)) return v.map(maskJson);
  if (v === null || typeof v !== "object" || v instanceof Date || Buffer.isBuffer(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x !== null && secretName(k) ? REDACTED : maskJson(x)]));
}

/**
 * @param {Result} res `origins` holds the real column behind each output column, or null when computed
 * @param {string} sql
 * @param {"postgres" | "mysql"} kind
 * @returns {{ mask: (i: number, v: unknown) => unknown, masked: string[] }}
 */
export function secretMask(res, sql, kind) {
  const explain = /^\s*explain\b/i.test(sql);
  const { exposes, nested } = explain ? { exposes: false, nested: false } : analyzeSelect(sql, kind);
  const hide = res.columns.map((name, i) => {
    const origin = res.origins?.[i] ?? null;
    if (origin !== null && secretName(origin)) return true;
    // MySQL reports the new name, not the real one, for columns of a subquery.
    if (exposes && kind === "mysql" && nested) return true;
    if (origin !== null) return false;
    return secretName(name) || exposes;
  });
  return {
    mask: (i, v) => (v === null || v === undefined ? v : hide[i] && typeof v !== "boolean" ? REDACTED : maskJson(v)),
    masked: res.columns.filter((_, i) => hide[i] && res.rows.some((r) => r[i] !== null && r[i] !== undefined && typeof r[i] !== "boolean")),
  };
}
