// @ts-check
import {
  buildLineStarts,
  extractEmbeddedSql,
  isSuppressed,
  offsetToLineCol,
  parseSuppressions,
  splitSqlStatements,
} from "./sql.js";

/**
 * @typedef {"error" | "warn"} Severity
 * @typedef {"postgres" | "mysql" | "sqlite"} ResolvedDialect
 *
 * @typedef {{
 *   id: string,
 *   severity: Severity,
 *   title: string,
 *   description: string,
 *   fix: string,
 *   dialects: ("postgres" | "mysql" | "sqlite" | "all")[],
 * }} RuleDef
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: Severity,
 *   file: string,
 *   line: number,
 *   column: number,
 *   message: string,
 *   snippet: string,
 *   fix: string,
 * }} Finding
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "migrate.destructive-drop",
    severity: "error",
    title: "Destructive DROP or TRUNCATE",
    description:
      "Detects DROP TABLE, DROP COLUMN, DROP SCHEMA, DROP DATABASE, TRUNCATE, and ORM drop helpers in forward migrations.",
    fix: "Use expand-and-contract: stop reading/writing the table or column in app code, deploy, then drop in a follow-up migration (or suppress intentionally).",
    dialects: ["all"],
  },
  {
    id: "migrate.unbounded-dml",
    severity: "error",
    title: "Unbounded UPDATE or DELETE without WHERE",
    description:
      "Detects DELETE FROM or UPDATE statements missing a WHERE clause, which rewrite or wipe entire tables in one lock.",
    fix: "Add an explicit WHERE clause and batch large data backfills into bounded chunks.",
    dialects: ["all"],
  },
  {
    id: "migrate.not-null-no-default",
    severity: "error",
    title: "NOT NULL column added without DEFAULT",
    description:
      "Detects ALTER TABLE ... ADD COLUMN ... NOT NULL without a DEFAULT value, which fails on any non-empty table.",
    fix: "Add the column as nullable first, backfill existing rows, then enforce NOT NULL in a later step.",
    dialects: ["all"],
  },
  {
    id: "migrate.non-concurrent-index",
    severity: "warn",
    title: "Index operation without CONCURRENTLY",
    description:
      "Detects CREATE INDEX, DROP INDEX, or REINDEX without CONCURRENTLY in PostgreSQL, blocking concurrent writes.",
    fix: "Use CREATE INDEX CONCURRENTLY / DROP INDEX CONCURRENTLY outside an explicit transaction block.",
    dialects: ["postgres"],
  },
  {
    id: "migrate.concurrent-in-tx",
    severity: "error",
    title: "CONCURRENTLY inside transaction block",
    description:
      "Detects CREATE/DROP INDEX CONCURRENTLY or REINDEX CONCURRENTLY inside BEGIN...COMMIT, which PostgreSQL rejects at runtime.",
    fix: "Move the CONCURRENTLY statement outside BEGIN/COMMIT (or disable transaction wrapping in your migration runner).",
    dialects: ["postgres"],
  },
  {
    id: "migrate.alter-column-type",
    severity: "warn",
    title: "In-place column type change",
    description:
      "Detects ALTER COLUMN ... TYPE or MODIFY/CHANGE COLUMN, which often triggers an exclusive lock and full table rewrite.",
    fix: "Add a new column with the target type, dual-write, backfill in batches, swap reads, then drop the old column.",
    dialects: ["all"],
  },
  {
    id: "migrate.rename-in-place",
    severity: "warn",
    title: "In-place table or column rename",
    description:
      "Detects RENAME TABLE or RENAME COLUMN, which breaks running application instances during rolling deployments.",
    fix: "Add the new table/column, dual-write, migrate reads, and remove the old name in a subsequent release.",
    dialects: ["all"],
  },
  {
    id: "migrate.constraint-not-valid",
    severity: "warn",
    title: "Constraint or SET NOT NULL without NOT VALID",
    description:
      "Detects ALTER TABLE ADD CHECK / FOREIGN KEY or SET NOT NULL without NOT VALID validation, locking the table during full scan.",
    fix: "Add the constraint with NOT VALID first, then run ALTER TABLE ... VALIDATE CONSTRAINT in a separate statement.",
    dialects: ["postgres"],
  },
  {
    id: "migrate.volatile-default",
    severity: "warn",
    title: "Volatile DEFAULT forces table rewrite",
    description:
      "Detects ALTER TABLE ADD COLUMN with a volatile DEFAULT (e.g. random(), gen_random_uuid(), clock_timestamp()), rewriting the whole table.",
    fix: "Add the column nullable without the volatile default, set DEFAULT for new rows, and backfill existing rows in batches.",
    dialects: ["postgres"],
  },
  {
    id: "migrate.missing-lock-timeout",
    severity: "warn",
    title: "DDL without lock_timeout",
    description:
      "Detects table-locking DDL in PostgreSQL migrations without setting lock_timeout first, risking connection-pool pileups.",
    fix: "Add `SET lock_timeout = '2s';` before DDL statements (or disable this rule if your migration runner sets it globally).",
    dialects: ["postgres"],
  },
  {
    id: "migrate.edited-committed-migration",
    severity: "error",
    title: "Committed migration file modified or deleted",
    description:
      "Detects modifications, renames, or deletions of already-committed migration files in git diff or working tree.",
    fix: "Keep committed migrations immutable and create a new forward migration file instead.",
    dialects: ["all"],
  },
  {
    id: "migrate.duplicate-version",
    severity: "error",
    title: "Duplicate migration version prefix",
    description:
      "Detects two or more migration files sharing the same numeric or timestamp version prefix in a directory.",
    fix: "Renumber or regenerate the newer migration with a unique higher version prefix.",
    dialects: ["all"],
  },
  {
    id: "migrate.missing-down-migration",
    severity: "warn",
    title: "Missing paired .down.sql rollback file",
    description:
      "Detects an .up.sql migration without a matching .down.sql file in directories using paired up/down migrations.",
    fix: "Add the matching .down.sql rollback script alongside the .up.sql file.",
    dialects: ["all"],
  },
];

const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));

/**
 * Normalize whitespace in masked SQL for reliable keyword matching.
 * @param {string} masked
 * @returns {string}
 */
function normalizeSql(masked) {
  return masked.replace(/\s+/g, " ").trim();
}

/**
 * Extract normalized identifier name (unquoted lowercase).
 * @param {string} raw
 * @returns {string}
 */
function normalizeIdent(raw) {
  return raw
    .trim()
    .replace(/^["`[]|["`\]]$/g, "")
    .toLowerCase();
}

/**
 * Check if a statement starts with a specific keyword pattern.
 * @param {string} norm
 * @param {RegExp} re
 * @returns {boolean}
 */
function matchesNormalized(norm, re) {
  return re.test(norm);
}

/**
 * Split an `ALTER TABLE <tbl> ...` body into top-level comma-separated clauses.
 * @param {string} body
 * @returns {string[]}
 */
function splitAlterClauses(body) {
  /** @type {string[]} */
  const clauses = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      clauses.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) clauses.push(tail);
  return clauses;
}

/**
 * Compute line ranges of `down` / `downgrade` methods in JS/TS/Python/Ruby files
 * so rollback blocks don't trigger forward-migration drop warnings.
 * @param {string} content
 * @param {string} ext
 * @returns {Set<number>}
 */
function findDownBlockLines(content, ext) {
  const lines = content.split(/\r?\n/);
  /** @type {Set<number>} */
  const downLines = new Set();

  if (ext === ".py") {
    let inDown = false;
    let baseIndent = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const defMatch = line.match(/^(\s*)(?:async\s+)?def\s+(downgrade|down)\s*\(/);
      if (defMatch) {
        inDown = true;
        baseIndent = defMatch[1].length;
        downLines.add(i + 1);
        continue;
      }
      if (inDown) {
        if (!line.trim()) {
          downLines.add(i + 1);
          continue;
        }
        const indent = (line.match(/^(\s*)/)?.[1] ?? "").length;
        if (indent <= baseIndent && !/^\s*#/.test(line)) {
          inDown = false;
        } else {
          downLines.add(i + 1);
        }
      }
    }
    return downLines;
  }

  if (ext === ".rb") {
    let inDown = false;
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!inDown && /^def\s+(?:self\.)?down\b/.test(trimmed)) {
        inDown = true;
        depth = 1;
        downLines.add(i + 1);
        continue;
      }
      if (inDown) {
        downLines.add(i + 1);
        if (/^(?:def|class|module|do|if|unless|begin|case)\b/.test(trimmed) || /\bdo\s*(?:\|[^|]*\|)?\s*$/.test(trimmed)) {
          depth++;
        }
        if (/^end\b/.test(trimmed)) {
          depth--;
          if (depth <= 0) inDown = false;
        }
      }
    }
    return downLines;
  }

  // JS / TS
  let inDown = false;
  let braceDepth = 0;
  let sawOpenBrace = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      !inDown &&
      /(?:export\s+(?:async\s+)?function\s+down\b|(?:async\s+)?down\s*\(|exports\.down\s*=|down\s*:\s*(?:async\s*)?\()/.test(
        line,
      )
    ) {
      inDown = true;
      braceDepth = 0;
      sawOpenBrace = false;
    }
    if (inDown) {
      downLines.add(i + 1);
      for (const ch of line) {
        if (ch === "{") {
          braceDepth++;
          sawOpenBrace = true;
        } else if (ch === "}") {
          braceDepth--;
        }
      }
      if (sawOpenBrace && braceDepth <= 0) {
        inDown = false;
      }
    }
  }
  return downLines;
}

/**
 * Build a Finding object from rule metadata.
 * @param {string} ruleId
 * @param {string} file
 * @param {number} line
 * @param {number} column
 * @param {string} message
 * @param {string} snippet
 * @param {Set<string>} ignoredRules
 * @returns {Finding | null}
 */
function makeFinding(ruleId, file, line, column, message, snippet, ignoredRules) {
  if (ignoredRules.has(ruleId)) return null;
  const def = RULE_BY_ID.get(ruleId);
  if (!def) return null;
  return {
    ruleId: def.id,
    severity: def.severity,
    file,
    line,
    column,
    message,
    snippet,
    fix: def.fix,
  };
}

/**
 * Scan SQL statements extracted from a file (or embedded blocks).
 * @param {import("./sql.js").SqlStatement[]} statements
 * @param {{
 *   file: string,
 *   dialect: ResolvedDialect,
 *   isDownMigration: boolean,
 *   ignoredRules: Set<string>,
 *   suppressions: import("./sql.js").SuppressionMap,
 *   downBlockLines?: Set<number>,
 * }} ctx
 * @returns {Finding[]}
 */
function analyzeSqlStatements(statements, ctx) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const createdTables = new Set();
  /** @type {Set<string>} */
  const notValidCheckColumns = new Set();
  let hasLockTimeout = false;
  let flaggedMissingLockTimeout = false;

  const pushIfAllowed = (
    /** @type {string} */ ruleId,
    /** @type {number} */ line,
    /** @type {number} */ column,
    /** @type {string} */ message,
    /** @type {string} */ snippet,
  ) => {
    if (isSuppressed(ctx.suppressions, line, ruleId)) return;
    const f = makeFinding(ruleId, ctx.file, line, column, message, snippet, ctx.ignoredRules);
    if (f) findings.push(f);
  };

  for (const stmt of statements) {
    const norm = normalizeSql(stmt.masked);
    if (!norm) continue;
    const isDown = ctx.isDownMigration || (ctx.downBlockLines?.has(stmt.line) ?? false);

    // Track SET [LOCAL] lock_timeout
    if (/\bSET\s+(?:LOCAL\s+)?lock_timeout\b/i.test(norm)) {
      hasLockTimeout = true;
    }

    // Track CREATE [TEMP|TEMPORARY] TABLE <name> so dropping a temp/same-file table is allowed
    const createTblMatch = norm.match(
      /^CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i,
    );
    if (createTblMatch) {
      createdTables.add(normalizeIdent(createTblMatch[1]));
      continue;
    }

    // Track CHECK (... IS NOT NULL) NOT VALID for SET NOT NULL safe pattern
    const checkNotNullMatch = norm.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s]+)\s+ADD\s+(?:CONSTRAINT\s+\S+\s+)?CHECK\s*\(\s*([^\s)]+)\s+IS\s+NOT\s+NULL\s*\)\s+NOT\s+VALID\b/i,
    );
    if (checkNotNullMatch) {
      const key = `${normalizeIdent(checkNotNullMatch[1])}.${normalizeIdent(checkNotNullMatch[2])}`;
      notValidCheckColumns.add(key);
    }

    let requiresLockTimeout = false;

    // 1. DROP TABLE / DROP SCHEMA / DROP DATABASE / TRUNCATE
    if (!isDown) {
      const dropObjMatch = norm.match(
        /^DROP\s+(?:(TEMPORARY|TEMP)\s+)?(TABLE|SCHEMA|DATABASE)\s+(?:IF\s+EXISTS\s+)?([^\s;(]+)/i,
      );
      if (dropObjMatch) {
        const isTemp = Boolean(dropObjMatch[1]);
        const kind = dropObjMatch[2].toUpperCase();
        const target = normalizeIdent(dropObjMatch[3]);
        if (!isTemp && !(kind === "TABLE" && createdTables.has(target))) {
          requiresLockTimeout = true;
          pushIfAllowed(
            "migrate.destructive-drop",
            stmt.line,
            stmt.column,
            `Destructive DROP ${kind} "${dropObjMatch[3]}" permanently deletes schema and data`,
            stmt.snippet,
          );
        }
      }

      const truncateMatch = norm.match(/^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([^\s;(,]+)/i);
      if (truncateMatch) {
        const target = normalizeIdent(truncateMatch[1]);
        if (!createdTables.has(target)) {
          requiresLockTimeout = true;
          pushIfAllowed(
            "migrate.destructive-drop",
            stmt.line,
            stmt.column,
            `TRUNCATE on "${truncateMatch[1]}" wipes all rows and acquires an exclusive table lock`,
            stmt.snippet,
          );
        }
      }
    }

    // 2. Unbounded DELETE / UPDATE without WHERE
    if (/^DELETE\s+FROM\s+/i.test(norm) && !/\bWHERE\b/i.test(norm)) {
      pushIfAllowed(
        "migrate.unbounded-dml",
        stmt.line,
        stmt.column,
        "DELETE FROM without a WHERE clause deletes every row in the table",
        stmt.snippet,
      );
    }
    if (/^UPDATE\s+\S+\s+SET\s+/i.test(norm) && !/\bWHERE\b/i.test(norm)) {
      pushIfAllowed(
        "migrate.unbounded-dml",
        stmt.line,
        stmt.column,
        "UPDATE without a WHERE clause rewrites every row in the table",
        stmt.snippet,
      );
    }

    // 3. CREATE / DROP / REINDEX CONCURRENTLY checks (Postgres)
    const isCreateIndex = /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(norm);
    const isDropIndex = /^DROP\s+INDEX\b/i.test(norm);
    const isReindex = /^REINDEX\s+(?:TABLE|INDEX|SCHEMA|DATABASE|SYSTEM)\b/i.test(norm);

    if (ctx.dialect === "postgres" && (isCreateIndex || isDropIndex || isReindex)) {
      const hasConcurrently = /\bCONCURRENTLY\b/i.test(norm);
      let indexOnNewTable = false;
      if (isCreateIndex) {
        const onMatch = norm.match(
          /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[^\s(]+\s+)?ON\s+(?:ONLY\s+)?([^\s(]+)/i,
        );
        if (onMatch && createdTables.has(normalizeIdent(onMatch[1]))) {
          indexOnNewTable = true;
        }
      }
      if (hasConcurrently && stmt.inTransaction) {
        pushIfAllowed(
          "migrate.concurrent-in-tx",
          stmt.line,
          stmt.column,
          "CONCURRENTLY cannot run inside a BEGIN/COMMIT transaction block in PostgreSQL",
          stmt.snippet,
        );
      } else if (!hasConcurrently && !isDown && !indexOnNewTable) {
        requiresLockTimeout = true;
        pushIfAllowed(
          "migrate.non-concurrent-index",
          stmt.line,
          stmt.column,
          `${isCreateIndex ? "CREATE INDEX" : isDropIndex ? "DROP INDEX" : "REINDEX"} without CONCURRENTLY locks writes in PostgreSQL`,
          stmt.snippet,
        );
      }
    }

    // 4. RENAME TABLE (MySQL / general)
    if (!isDown && /^RENAME\s+TABLE\b/i.test(norm)) {
      requiresLockTimeout = true;
      pushIfAllowed(
        "migrate.rename-in-place",
        stmt.line,
        stmt.column,
        "In-place RENAME TABLE breaks running application code during rolling deployments",
        stmt.snippet,
      );
    }

    // 5. ALTER TABLE sub-clauses
    const alterMatch = norm.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s]+)\s+([\s\S]+)$/i,
    );
    if (alterMatch) {
      const tableName = alterMatch[1];
      const normTable = normalizeIdent(tableName);
      const isNewTableInSameFile = createdTables.has(normTable);
      const clauses = splitAlterClauses(alterMatch[2]);

      if (!isNewTableInSameFile) {
        requiresLockTimeout = true;
      }

      for (const clause of clauses) {
        // 5a. DROP COLUMN
        if (!isDown && /^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([^\s,]+)/i.test(clause)) {
          // Ignore DROP CONSTRAINT / DROP INDEX / DROP DEFAULT / DROP NOT NULL
          if (!/^DROP\s+(?:CONSTRAINT|INDEX|PRIMARY\s+KEY|FOREIGN\s+KEY|DEFAULT|NOT\s+NULL)\b/i.test(clause)) {
            const colMatch = clause.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([^\s,]+)/i);
            const colName = colMatch ? colMatch[1] : "column";
            pushIfAllowed(
              "migrate.destructive-drop",
              stmt.line,
              stmt.column,
              `ALTER TABLE ${tableName} DROP COLUMN "${colName}" permanently removes column data and breaks older app code`,
              stmt.snippet,
            );
          }
        }

        // 5b. ADD [COLUMN] checks
        if (
          /^ADD\s+(?:COLUMN\s+)?/i.test(clause) &&
          !/^ADD\s+(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|INDEX|KEY|FULLTEXT|SPATIAL)\b/i.test(
            clause,
          )
        ) {
          if (!isNewTableInSameFile) {
            const hasNotNull = /\bNOT\s+NULL\b/i.test(clause);
            const hasDefault = /\bDEFAULT\b/i.test(clause);
            const hasGenerated = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\b/i.test(clause);

            if (hasNotNull && !hasDefault && !hasGenerated) {
              pushIfAllowed(
                "migrate.not-null-no-default",
                stmt.line,
                stmt.column,
                `ALTER TABLE ${tableName} adds a NOT NULL column without a DEFAULT, which fails on non-empty tables`,
                stmt.snippet,
              );
            }

            if (ctx.dialect === "postgres" && hasDefault) {
              const volatileMatch = clause.match(
                /\bDEFAULT\s+(?:\(\s*)?(?:[\w."]+\.)?(random|clock_timestamp|timeofday|uuid_generate_v1|uuid_generate_v1mc|uuid_generate_v4|gen_random_uuid|nextval|txid_current)\s*\(/i,
              );
              if (volatileMatch) {
                pushIfAllowed(
                  "migrate.volatile-default",
                  stmt.line,
                  stmt.column,
                  `ALTER TABLE ${tableName} uses volatile DEFAULT "${volatileMatch[1]}()", forcing a full table rewrite in PostgreSQL`,
                  stmt.snippet,
                );
              }
            }
          }
        }

        // 5c. ALTER COLUMN ... TYPE / MODIFY COLUMN / CHANGE COLUMN
        if (
          !isNewTableInSameFile &&
          (/^(?:ALTER|MODIFY)\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(clause) ||
            /^(?:MODIFY|CHANGE)\s+(?:COLUMN\s+)?\S+\s+/i.test(clause))
        ) {
          pushIfAllowed(
            "migrate.alter-column-type",
            stmt.line,
            stmt.column,
            `ALTER TABLE ${tableName} changes column type in place, which can trigger a full table rewrite under an exclusive lock`,
            stmt.snippet,
          );
        }

        // 5d. RENAME TO / RENAME COLUMN
        if (!isDown && !isNewTableInSameFile && /^RENAME\s+(?:COLUMN\s+|TO\s+)/i.test(clause)) {
          pushIfAllowed(
            "migrate.rename-in-place",
            stmt.line,
            stmt.column,
            `ALTER TABLE ${tableName} renames a table or column in place, breaking running app instances during rolling deploys`,
            stmt.snippet,
          );
        }

        // 5e. Postgres constraint / SET NOT NULL without NOT VALID
        if (ctx.dialect === "postgres" && !isNewTableInSameFile) {
          const isAddCheckOrFk =
            /^ADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:CHECK|FOREIGN\s+KEY)\b/i.test(clause);
          if (isAddCheckOrFk && !/\bNOT\s+VALID\b/i.test(clause)) {
            pushIfAllowed(
              "migrate.constraint-not-valid",
              stmt.line,
              stmt.column,
              `ALTER TABLE ${tableName} adds a CHECK or FOREIGN KEY constraint without NOT VALID, locking writes while scanning existing rows`,
              stmt.snippet,
            );
          }

          const setNotNullMatch = clause.match(
            /^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+SET\s+NOT\s+NULL\b/i,
          );
          if (setNotNullMatch) {
            const key = `${normTable}.${normalizeIdent(setNotNullMatch[1])}`;
            if (!notValidCheckColumns.has(key)) {
              pushIfAllowed(
                "migrate.constraint-not-valid",
                stmt.line,
                stmt.column,
                `ALTER TABLE ${tableName} SET NOT NULL on "${setNotNullMatch[1]}" acquires an exclusive lock during full table scan without a prior NOT VALID check constraint`,
                stmt.snippet,
              );
            }
          }
        }
      }
    }

    // 6. Missing lock_timeout before locking DDL (Postgres)
    if (
      ctx.dialect === "postgres" &&
      !isDown &&
      requiresLockTimeout &&
      !hasLockTimeout &&
      !flaggedMissingLockTimeout
    ) {
      flaggedMissingLockTimeout = true;
      pushIfAllowed(
        "migrate.missing-lock-timeout",
        stmt.line,
        stmt.column,
        "PostgreSQL DDL statement runs without `SET lock_timeout`, risking connection-pool pileups behind long queries",
        stmt.snippet,
      );
    }
  }

  return findings;
}

/**
 * Check ORM helper calls in JS/TS/Python/Ruby migration files.
 * @param {string} content
 * @param {string} ext
 * @param {{
 *   file: string,
 *   dialect: ResolvedDialect,
 *   isDownMigration: boolean,
 *   ignoredRules: Set<string>,
 *   suppressions: import("./sql.js").SuppressionMap,
 *   downBlockLines: Set<number>,
 * }} ctx
 * @returns {Finding[]}
 */
function analyzeOrmCalls(content, ext, ctx) {
  /** @type {Finding[]} */
  const findings = [];
  const lineStarts = buildLineStarts(content);
  const lines = content.split(/\r?\n/);

  /**
   * @param {string} ruleId
   * @param {number} offset
   * @param {string} message
   */
  const record = (ruleId, offset, message) => {
    const pos = offsetToLineCol(lineStarts, offset);
    if (ctx.isDownMigration || ctx.downBlockLines.has(pos.line)) return;
    if (isSuppressed(ctx.suppressions, pos.line, ruleId)) return;
    const rawLine = (lines[pos.line - 1] ?? "").trim();
    if (/^\s*(?:\/\/|#|\/\*|\*)/.test(rawLine)) return;
    const snippet = rawLine.length > 140 ? rawLine.slice(0, 137) + "..." : rawLine;
    const f = makeFinding(ruleId, ctx.file, pos.line, pos.column, message, snippet, ctx.ignoredRules);
    if (f) findings.push(f);
  };

  /** @type {Array<{ re: RegExp, ruleId: string, message: (m: RegExpExecArray) => string, check?: (m: RegExpExecArray) => boolean }>} */
  const ormPatterns = [
    {
      re: /\b(?:op\.drop_table|op\.drop_column|\.dropTableIfExists|\.dropTable|\.dropColumns?)\s*\(/g,
      ruleId: "migrate.destructive-drop",
      message: (m) => `Destructive ORM drop call "${m[0].replace(/\($/, "")}" in forward migration`,
    },
    {
      re: /\b(?:op\.rename_table|\.renameTable|\.renameColumn)\s*\(/g,
      ruleId: "migrate.rename-in-place",
      message: (m) => `In-place ORM rename call "${m[0].replace(/\($/, "")}" breaks rolling deployments`,
    },
    {
      re: /\bop\.alter_column\s*\(([^)]+)\)/gs,
      ruleId: "migrate.alter-column-type",
      message: () => "op.alter_column() with type_ changes column type in place",
      check: (m) => /\btype_\s*=/.test(m[1]),
    },
    {
      re: /\bop\.alter_column\s*\(([^)]+)\)/gs,
      ruleId: "migrate.rename-in-place",
      message: () => "op.alter_column() with new_column_name renames column in place",
      check: (m) => /\bnew_column_name\s*=/.test(m[1]),
    },
    {
      re: /\bop\.create_index\s*\(([^)]+)\)/gs,
      ruleId: "migrate.non-concurrent-index",
      message: () => "op.create_index() without postgresql_concurrently=True locks writes in PostgreSQL",
      check: (m) =>
        ctx.dialect === "postgres" && !/\bpostgresql_concurrently\s*=\s*True\b/.test(m[1]),
    },
  ];

  if (ext === ".rb") {
    ormPatterns.push(
      {
        re: /^\s*(?:drop_table|remove_column|remove_columns)\b/gm,
        ruleId: "migrate.destructive-drop",
        message: (m) => `Destructive Rails migration "${m[0].trim()}" in forward migration`,
      },
      {
        re: /^\s*(?:rename_table|rename_column)\b/gm,
        ruleId: "migrate.rename-in-place",
        message: (m) => `In-place Rails rename "${m[0].trim()}" breaks rolling deployments`,
      },
      {
        re: /^\s*change_column\b/gm,
        ruleId: "migrate.alter-column-type",
        message: () => "Rails change_column rewrites column type in place under an exclusive lock",
      },
      {
        re: /^\s*add_index\b([^\n]*)/gm,
        ruleId: "migrate.non-concurrent-index",
        message: () => "Rails add_index without algorithm: :concurrently locks writes in PostgreSQL",
        check: (m) => ctx.dialect === "postgres" && !/algorithm:\s*:concurrently\b/.test(m[1]),
      },
    );
  }

  for (const pat of ormPatterns) {
    let m;
    while ((m = pat.re.exec(content)) !== null) {
      if (pat.check && !pat.check(m)) continue;
      record(pat.ruleId, m.index, pat.message(m));
    }
  }

  return findings;
}

/**
 * Scan a single migration file's content for safety findings.
 * @param {string} fileRelPosix
 * @param {string} content
 * @param {{
 *   dialect: ResolvedDialect,
 *   ignoredRules: Set<string>,
 * }} opts
 * @returns {Finding[]}
 */
export function scanMigrationContent(fileRelPosix, content, opts) {
  const suppressions = parseSuppressions(content);
  if (suppressions.fileIgnore) return [];

  const lower = fileRelPosix.toLowerCase();
  const isDownMigration =
    /\.down\.sql$/i.test(lower) ||
    /(?:^|\/)(?:down|rollback)\.sql$/i.test(lower) ||
    /\.down\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(lower);

  const extMatch = lower.match(/(\.[^./]+)$/);
  const ext = extMatch ? extMatch[1] : ".sql";

  if (ext === ".sql") {
    const statements = splitSqlStatements(content, 0);
    return analyzeSqlStatements(statements, {
      file: fileRelPosix,
      dialect: opts.dialect,
      isDownMigration,
      ignoredRules: opts.ignoredRules,
      suppressions,
    });
  }

  // Code-based migration (.js, .ts, .py, .rb, etc.)
  const downBlockLines = findDownBlockLines(content, ext);
  const embedded = extractEmbeddedSql(content);
  /** @type {Finding[]} */
  const all = [];

  for (const block of embedded) {
    const statements = splitSqlStatements(block.sql, block.baseLineOffset);
    all.push(
      ...analyzeSqlStatements(statements, {
        file: fileRelPosix,
        dialect: opts.dialect,
        isDownMigration,
        ignoredRules: opts.ignoredRules,
        suppressions,
        downBlockLines,
      }),
    );
  }

  all.push(
    ...analyzeOrmCalls(content, ext, {
      file: fileRelPosix,
      dialect: opts.dialect,
      isDownMigration,
      ignoredRules: opts.ignoredRules,
      suppressions,
      downBlockLines,
    }),
  );

  // Deduplicate identical findings at same rule+line and sort deterministically
  /** @type {Set<string>} */
  const seen = new Set();
  return all
    .filter((f) => {
      const key = `${f.ruleId}:${f.line}:${f.column}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      if (a.line !== b.line) return a.line - b.line;
      if (a.column !== b.column) return a.column - b.column;
      return a.ruleId.localeCompare(b.ruleId);
    });
}

/**
 * Create a Finding for non-SQL structural checks (git history, duplicate version, missing down).
 * @param {string} ruleId
 * @param {string} file
 * @param {string} message
 * @param {Set<string>} ignoredRules
 * @param {string} [snippet]
 * @returns {Finding | null}
 */
export function makeRepoFinding(ruleId, file, message, ignoredRules, snippet = "") {
  return makeFinding(ruleId, file, 1, 1, message, snippet, ignoredRules);
}
