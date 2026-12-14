// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeRepoFinding, scanMigrationContent } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 * @typedef {import("./rules.js").ResolvedDialect} ResolvedDialect
 * @typedef {import("./config.js").MigrateGuardConfig} MigrateGuardConfig
 */

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".turbo",
]);

const MIGRATION_CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".py", ".rb"]);
const MIGRATION_ALL_EXTS = new Set([".sql", ...MIGRATION_CODE_EXTS]);

const MIGRATION_DIR_RE =
  /(?:^|\/)(?:migrations?|migrate|db\/migrate|prisma\/migrations|drizzle|supabase\/migrations|flyway|liquibase|alembic\/versions|schema\/migrations)(?:\/|$)/i;

/**
 * Normalize path separators to forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosixPath(p) {
  return p.split(path.sep).join("/");
}

/**
 * Convert a glob pattern to RegExp.
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegex(glob) {
  const normalized = toPosixPath(glob).replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out);
}

/**
 * Check if a relative POSIX path matches any ignore glob.
 * @param {string} relPosix
 * @param {string[]} patterns
 * @returns {boolean}
 */
function isIgnoredByGlob(relPosix, patterns) {
  for (const pat of patterns) {
    if (globToRegex(pat).test(relPosix)) return true;
  }
  return false;
}

/**
 * Check whether a relative POSIX path looks like a migration file.
 * @param {string} relPosix
 * @param {string[]} [extraDirs]
 * @returns {boolean}
 */
export function isMigrationFile(relPosix, extraDirs = []) {
  const base = path.posix.basename(relPosix);
  const ext = path.posix.extname(base).toLowerCase();
  if (!MIGRATION_ALL_EXTS.has(ext)) return false;

  // Exclude non-migration test/seed files
  if (/(?:\.test\.|\.spec\.|_test\.|^test_)/i.test(base)) return false;
  if (/(?:^|\/)(?:seeds?|fixtures?)(?:\/|$)/i.test(relPosix)) return false;

  // Check custom configured migration directories
  for (const dir of extraDirs) {
    const clean = toPosixPath(dir).replace(/^\.\//, "").replace(/\/+$/, "");
    if (clean && (relPosix.startsWith(clean + "/") || relPosix.includes("/" + clean + "/"))) {
      return true;
    }
  }

  // Standard migration directory patterns
  if (MIGRATION_DIR_RE.test(relPosix)) {
    // Inside drizzle/, skip meta/_journal.json etc. (handled by ext check) and snapshot files
    if (/\.sql$/i.test(base) || MIGRATION_CODE_EXTS.has(ext)) {
      // Skip __init__.py or env.py in alembic
      if (base === "__init__.py" || base === "env.py") return false;
      return true;
    }
  }

  // Explicit migration naming conventions anywhere
  if (/^(?:V\d+(?:[._]\d+)*|R|U\d+)__.*\.sql$/i.test(base)) return true;
  if (/\.(?:up|down)\.sql$/i.test(base)) return true;

  return false;
}

/**
 * Auto-detect project SQL dialect from manifest/config files in `cwd`.
 * @param {string} cwd
 * @returns {ResolvedDialect}
 */
export function detectProjectDialect(cwd) {
  // 1. Prisma schema
  for (const rel of ["prisma/schema.prisma", "schema.prisma"]) {
    const full = path.join(cwd, rel);
    if (fs.existsSync(full)) {
      try {
        const text = fs.readFileSync(full, "utf8");
        const m = text.match(/provider\s*=\s*"([^"]+)"/);
        if (m) {
          const p = m[1].toLowerCase();
          if (p.includes("sqlite")) return "sqlite";
          if (p.includes("mysql")) return "mysql";
          if (p.includes("postgres")) return "postgres";
        }
      } catch {
        // ignore read error
      }
    }
  }

  // 2. Drizzle config
  for (const rel of ["drizzle.config.ts", "drizzle.config.js", "drizzle.config.mjs"]) {
    const full = path.join(cwd, rel);
    if (fs.existsSync(full)) {
      try {
        const text = fs.readFileSync(full, "utf8");
        if (/dialect\s*:\s*["']sqlite["']/i.test(text) || /driver\s*:\s*["'](?:better-sqlite|libsql|turso)/i.test(text)) {
          return "sqlite";
        }
        if (/dialect\s*:\s*["']mysql["']/i.test(text) || /driver\s*:\s*["']mysql/i.test(text)) {
          return "mysql";
        }
        if (/dialect\s*:\s*["']postgresql["']/i.test(text) || /driver\s*:\s*["']pg["']/i.test(text)) {
          return "postgres";
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. package.json dependencies
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const keys = Object.keys(deps);
      if (keys.some((k) => k === "pg" || k === "postgres" || k === "@neondatabase/serverless" || k === "@vercel/postgres")) {
        return "postgres";
      }
      if (keys.some((k) => k === "mysql2" || k === "mysql")) {
        return "mysql";
      }
      if (keys.some((k) => k === "better-sqlite3" || k === "sqlite3" || k === "@libsql/client")) {
        return "sqlite";
      }
    } catch {
      // ignore
    }
  }

  // 4. Python pyproject.toml / requirements.txt / alembic.ini
  for (const rel of ["alembic.ini", "pyproject.toml", "requirements.txt"]) {
    const full = path.join(cwd, rel);
    if (fs.existsSync(full)) {
      try {
        const text = fs.readFileSync(full, "utf8").toLowerCase();
        if (text.includes("postgresql") || text.includes("psycopg") || text.includes("asyncpg")) {
          return "postgres";
        }
        if (text.includes("mysql") || text.includes("pymysql")) {
          return "mysql";
        }
        if (text.includes("sqlite")) {
          return "sqlite";
        }
      } catch {
        // ignore
      }
    }
  }

  return "postgres";
}

/**
 * Recursively walk `dir` to find migration files.
 * @param {string} rootDir
 * @param {string} dir
 * @param {string[]} ignoreGlobs
 * @param {string[]} extraDirs
 * @param {string[]} out
 */
function walkMigrations(rootDir, dir, ignoreGlobs, extraDirs, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = toPosixPath(path.relative(rootDir, abs));
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (isIgnoredByGlob(rel, ignoreGlobs) || isIgnoredByGlob(rel + "/", ignoreGlobs)) continue;
      walkMigrations(rootDir, abs, ignoreGlobs, extraDirs, out);
    } else if (entry.isFile()) {
      if (isIgnoredByGlob(rel, ignoreGlobs)) continue;
      if (isMigrationFile(rel, extraDirs)) out.push(rel);
    }
  }
}

/**
 * Run a git command in `cwd`, returning stdout or null on failure.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string | null}
 */
function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  return res.stdout;
}

/**
 * Parse git `-z --name-status` output into `{ status, file, oldFile? }`.
 * @param {string} raw
 * @returns {Array<{ status: string, file: string, oldFile?: string }>}
 */
function parseGitNameStatusZ(raw) {
  const tokens = raw.split("\0").filter((t) => t.length > 0);
  /** @type {Array<{ status: string, file: string, oldFile?: string }>} */
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldFile = tokens[++i];
      const newFile = tokens[++i];
      if (newFile) entries.push({ status: status[0], file: toPosixPath(newFile), oldFile: toPosixPath(oldFile) });
    } else {
      const file = tokens[++i];
      if (file) entries.push({ status: status[0], file: toPosixPath(file) });
    }
  }
  return entries;
}

/**
 * Inspect git history/working-tree status for modified/deleted committed migrations
 * and collect changed migration files for `--staged`, `--changed`, or `--diff`.
 * @param {string} cwd
 * @param {{ staged?: boolean, changed?: boolean, diffRef?: string }} opts
 * @param {string[]} extraDirs
 * @returns {{
 *   isGitRepo: boolean,
 *   changedMigrations: string[],
 *   mutatedCommitted: Array<{ status: string, file: string, oldFile?: string }>,
 * }}
 */
function inspectGitMigrations(cwd, opts, extraDirs) {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    return { isGitRepo: false, changedMigrations: [], mutatedCommitted: [] };
  }

  /** @type {Set<string>} */
  const changedSet = new Set();
  /** @type {Array<{ status: string, file: string, oldFile?: string }>} */
  const mutatedCommitted = [];

  if (opts.diffRef) {
    const ranged = opts.diffRef.includes("..");
    // Compare with where this branch left the ref, uncommitted work included.
    const base = (!ranged && runGit(cwd, ["merge-base", opts.diffRef, "HEAD"])?.trim()) || opts.diffRef;
    const raw = runGit(cwd, ["diff", "--relative", "--name-status", "-z", base]);
    if (raw === null) {
      throw new Error(`Unable to run git diff against ref "${opts.diffRef}".`);
    }
    for (const item of parseGitNameStatusZ(raw)) {
      const rel = item.file;
      const oldRel = item.oldFile;
      if (isMigrationFile(rel, extraDirs) || (oldRel && isMigrationFile(oldRel, extraDirs))) {
        if (item.status === "M" || item.status === "D" || item.status === "R") {
          mutatedCommitted.push(item);
        }
        if (item.status !== "D" && isMigrationFile(rel, extraDirs)) {
          changedSet.add(rel);
        }
      }
    }
    const untracked = ranged ? null : runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const entry of (untracked ?? "").split("\0")) {
      const rel = toPosixPath(entry);
      if (rel && isMigrationFile(rel, extraDirs)) changedSet.add(rel);
    }
  } else if (opts.staged) {
    const raw = runGit(cwd, ["diff", "--cached", "--relative", "--name-status", "-z"]);
    if (raw) {
      for (const item of parseGitNameStatusZ(raw)) {
        if (isMigrationFile(item.file, extraDirs) || (item.oldFile && isMigrationFile(item.oldFile, extraDirs))) {
          if (item.status === "M" || item.status === "D" || item.status === "R") {
            mutatedCommitted.push(item);
          }
          if (item.status !== "D" && isMigrationFile(item.file, extraDirs)) {
            changedSet.add(item.file);
          }
        }
      }
    }
  } else {
    // Both `--changed` and default scan inspect working tree for uncommitted edits to committed migrations
    // Paths from `git status` start at the repository root; drop the part above `cwd`.
    const prefix = runGit(cwd, ["rev-parse", "--show-prefix"])?.trim() ?? "";
    /** @param {string} p */
    const local = (p) => toPosixPath(p.startsWith(prefix) ? p.slice(prefix.length) : p);
    const raw = runGit(cwd, ["status", "--porcelain", "-uall", "-z", "--", "."]);
    if (raw) {
      const parts = raw.split("\0").filter((p) => p.length > 0);
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i];
        const xy = entry.slice(0, 2);
        const filePath = local(entry.slice(3));
        let oldPath;
        if (xy.includes("R") || xy.includes("C")) {
          oldPath = parts[++i] ? local(parts[i]) : undefined;
        }
        const relevant =
          isMigrationFile(filePath, extraDirs) || (oldPath && isMigrationFile(oldPath, extraDirs));
        if (!relevant) continue;

        if (xy !== "??") {
          changedSet.add(filePath);
          if (xy.includes("M") || xy.includes("D") || xy.includes("R")) {
            // Only flag as editing a *committed* migration if file existed in HEAD
            const headCheck = runGit(cwd, ["cat-file", "-e", `HEAD:${prefix}${oldPath ?? filePath}`]);
            if (headCheck !== null) {
              mutatedCommitted.push({
                status: xy.includes("D") ? "D" : xy.includes("R") ? "R" : "M",
                file: filePath,
                oldFile: oldPath,
              });
            }
          }
        } else {
          changedSet.add(filePath);
        }
      }
    }
  }

  return {
    isGitRepo: true,
    changedMigrations: Array.from(changedSet).sort(),
    mutatedCommitted,
  };
}

/**
 * Extract migration sequence key & grouping directory from a relative POSIX path.
 * Returns null for non-versioned files.
 * @param {string} relPosix
 * @returns {{ groupDir: string, version: string, pairKind: "up" | "down" | "single", pairBase: string } | null}
 */
function parseMigrationVersion(relPosix) {
  const dir = path.posix.dirname(relPosix);
  const base = path.posix.basename(relPosix);

  // Prisma folder layout: prisma/migrations/20261209120000_init/migration.sql
  if (base === "migration.sql") {
    const parentName = path.posix.basename(dir);
    const prismaParent = path.posix.dirname(dir);
    const m = parentName.match(/^(\d{8,14})[_-]/);
    if (m) {
      return {
        groupDir: prismaParent,
        version: m[1],
        pairKind: "single",
        pairBase: relPosix,
      };
    }
    return null;
  }

  // Paired .up.sql / .down.sql
  const upDownMatch = base.match(/^(.+)\.(up|down)\.sql$/i);
  if (upDownMatch) {
    const stem = upDownMatch[1];
    const kind = /** @type {"up" | "down"} */ (upDownMatch[2].toLowerCase());
    const verMatch = stem.match(/^(\d+)[_-]/);
    return {
      groupDir: dir,
      version: verMatch ? verMatch[1] : stem,
      pairKind: kind,
      pairBase: `${dir}/${stem}`,
    };
  }

  // Flyway: V1__init.sql or V1.2__desc.sql
  const flywayMatch = base.match(/^V(\d+(?:[._]\d+)*)__/i);
  if (flywayMatch) {
    return {
      groupDir: dir,
      version: `V${flywayMatch[1]}`,
      pairKind: "single",
      pairBase: relPosix,
    };
  }

  // Numeric/timestamp prefix: 0001_init.sql, 20261209_add_users.ts
  const numMatch = base.match(/^(\d+)[_-]/);
  if (numMatch) {
    return {
      groupDir: dir,
      version: numMatch[1],
      pairKind: "single",
      pairBase: relPosix,
    };
  }

  return null;
}

/**
 * Check duplicate version prefixes and missing `.down.sql` pairs across scanned migrations.
 * @param {string[]} files
 * @param {Set<string>} ignoredRules
 * @returns {Finding[]}
 */
function checkSequenceAndPairs(files, ignoredRules) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {Map<string, Map<string, string[]>>} */
  const versionsByDir = new Map();
  /** @type {Map<string, { ups: Map<string, string>, downs: Set<string> }>} */
  const pairsByDir = new Map();

  for (const rel of files) {
    const info = parseMigrationVersion(rel);
    if (!info) continue;

    if (info.pairKind !== "single") {
      let group = pairsByDir.get(info.groupDir);
      if (!group) {
        group = { ups: new Map(), downs: new Set() };
        pairsByDir.set(info.groupDir, group);
      }
      if (info.pairKind === "up") group.ups.set(info.pairBase, rel);
      else group.downs.add(info.pairBase);
    }

    // Only check forward/single files for duplicate versions (don't count .down.sql against .up.sql)
    if (info.pairKind !== "down") {
      let dirMap = versionsByDir.get(info.groupDir);
      if (!dirMap) {
        dirMap = new Map();
        versionsByDir.set(info.groupDir, dirMap);
      }
      const list = dirMap.get(info.version) ?? [];
      list.push(rel);
      dirMap.set(info.version, list);
    }
  }

  for (const [, dirMap] of versionsByDir) {
    for (const [version, list] of dirMap) {
      if (list.length > 1) {
        for (const dupFile of list.slice(1)) {
          const f = makeRepoFinding(
            "migrate.duplicate-version",
            dupFile,
            `Duplicate migration version "${version}" (also used by ${list[0]})`,
            ignoredRules,
          );
          if (f) findings.push(f);
        }
      }
    }
  }

  for (const [, group] of pairsByDir) {
    if (group.downs.size === 0) continue;
    for (const [pairBase, upFile] of group.ups) {
      if (!group.downs.has(pairBase)) {
        const f = makeRepoFinding(
          "migrate.missing-down-migration",
          upFile,
          `Missing matching rollback file "${pairBase}.down.sql"`,
          ignoredRules,
        );
        if (f) findings.push(f);
      }
    }
  }

  return findings;
}

/**
 * Scan repository or explicit targets for migration hazards.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   staged: boolean,
 *   changed: boolean,
 *   diffRef: string | undefined,
 *   dialectOverride?: ResolvedDialect | "auto",
 *   config: MigrateGuardConfig,
 *   cliIgnoreRules: string[],
 * }} opts
 * @returns {{
 *   findings: Finding[],
 *   scannedFiles: number,
 *   skippedLarge: string[],
 *   dialect: ResolvedDialect,
 *   modeLabel: string,
 * }}
 */
export function scanMigrations(opts) {
  const { cwd, targets, staged, changed, diffRef, config, cliIgnoreRules } = opts;
  const ignoredRules = new Set([...config.ignoreRules, ...cliIgnoreRules]);

  const effectiveDialectSetting =
    opts.dialectOverride && opts.dialectOverride !== "auto"
      ? opts.dialectOverride
      : config.dialect;

  const dialect =
    effectiveDialectSetting === "auto" ? detectProjectDialect(cwd) : effectiveDialectSetting;

  const gitInfo = inspectGitMigrations(
    cwd,
    { staged, changed, diffRef },
    config.migrationDirs,
  );

  /** @type {string[]} */
  let filesToScan = [];
  let modeLabel = "repo scan";

  if (staged || changed || diffRef) {
    modeLabel = diffRef
      ? `diff vs ${diffRef}`
      : staged
        ? "staged changes"
        : "working tree changes";
    filesToScan = gitInfo.changedMigrations.filter(
      (f) => !isIgnoredByGlob(f, config.ignoreFiles) && fs.existsSync(path.join(cwd, f)),
    );
  } else if (targets.length > 0) {
    modeLabel = "targeted scan";
    /** @type {Set<string>} */
    const collected = new Set();
    for (const target of targets) {
      const abs = path.resolve(cwd, target);
      if (!fs.existsSync(abs)) {
        throw new Error(`Target path not found: ${target}`);
      }
      const stat = fs.statSync(abs);
      if (stat.isFile()) {
        const rel = toPosixPath(path.relative(cwd, abs));
        if (!isIgnoredByGlob(rel, config.ignoreFiles)) collected.add(rel);
      } else if (stat.isDirectory()) {
        /** @type {string[]} */
        const found = [];
        walkMigrations(cwd, abs, config.ignoreFiles, config.migrationDirs, found);
        for (const f of found) collected.add(f);
      }
    }
    filesToScan = Array.from(collected).sort();
  } else {
    /** @type {string[]} */
    const found = [];
    walkMigrations(cwd, cwd, config.ignoreFiles, config.migrationDirs, found);
    filesToScan = Array.from(new Set(found)).sort();
  }

  /** @type {Finding[]} */
  const findings = [];
  /** @type {string[]} */
  const skippedLarge = [];
  const maxBytes = config.maxFileSizeKB * 1024;

  // 1. Check committed migrations modified/deleted/renamed
  if (config.allowImmutableCheck) {
    for (const mut of gitInfo.mutatedCommitted) {
      if (isIgnoredByGlob(mut.file, config.ignoreFiles)) continue;
      const action =
        mut.status === "D" ? "deleted" : mut.status === "R" ? `renamed from ${mut.oldFile}` : "modified";
      const f = makeRepoFinding(
        "migrate.edited-committed-migration",
        mut.file,
        `Committed migration file was ${action}; keep applied migrations immutable and add a new migration instead`,
        ignoredRules,
      );
      if (f) findings.push(f);
    }
  }

  // 2. Scan contents of each migration file
  let scannedCount = 0;
  for (const rel of filesToScan) {
    const abs = path.join(cwd, rel);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > maxBytes) {
      skippedLarge.push(rel);
      continue;
    }

    const content = fs.readFileSync(abs, "utf8");
    scannedCount++;
    findings.push(
      ...scanMigrationContent(rel, content, {
        dialect,
        ignoredRules,
      }),
    );
  }

  // 3. Sequence & .down.sql pairing checks on full repo/targeted scans
  if (!staged && !changed && !diffRef) {
    findings.push(...checkSequenceAndPairs(filesToScan, ignoredRules));
  }

  findings.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return {
    findings,
    scannedFiles: scannedCount,
    skippedLarge,
    dialect,
    modeLabel,
  };
}
