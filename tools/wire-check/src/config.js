// @ts-check
import fs from "node:fs";
import path from "node:path";

export const VERSION = "0.1.0";

const ALL_RULES = [
  "broken-import",
  "missing-export",
  "broken-entrypoint",
  "test-only-module",
  "orphan-file",
  "unused-export",
  "circular-import",
];

const DEFAULT_FAIL_RULES = [
  "broken-import",
  "missing-export",
  "broken-entrypoint",
];

/**
 * @typedef {"scan" | "diff" | "impact"} CommandMode
 * @typedef {"text" | "md" | "json"} OutputFormat
 * @typedef {"broken-import" | "missing-export" | "broken-entrypoint" | "test-only-module" | "orphan-file" | "unused-export" | "circular-import"} RuleId
 *
 * @typedef {object} WireCheckOptions
 * @property {CommandMode} command
 * @property {string} rootDir
 * @property {OutputFormat} format
 * @property {string | undefined} base
 * @property {boolean} staged
 * @property {string[]} ignore
 * @property {string[]} entryPoints
 * @property {string[]} testPatterns
 * @property {string[]} ignoreExports
 * @property {string[]} ignoreRules
 * @property {string[]} failOn
 * @property {boolean} strict
 * @property {boolean} checkCycles
 * @property {boolean} includeUnusedExports
 * @property {string[]} targets
 * @property {boolean} help
 * @property {boolean} version
 */

/**
 * Convert a glob pattern to a RegExp matching POSIX relative paths.
 * Supports `**`, `*`, `?`, and `{a,b}` brace alternation.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let g = glob.replace(/\\/g, "/").trim();
  if (g.startsWith("./")) g = g.slice(2);
  if (g.startsWith("/")) g = g.slice(1);

  let out = "^";
  let i = 0;
  while (i < g.length) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const end = g.indexOf("}", i + 1);
      if (end !== -1) {
        const parts = g
          .slice(i + 1, end)
          .split(",")
          .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${parts.join("|")})`;
        i = end + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

/**
 * Check whether a relative POSIX path matches any glob in a list.
 * @param {string} relPath
 * @param {string[]} patterns
 * @returns {boolean}
 */
export function matchesAnyGlob(relPath, patterns) {
  if (!patterns || patterns.length === 0) return false;
  const norm = relPath.replace(/\\/g, "/");
  for (const pat of patterns) {
    if (!pat) continue;
    if (globToRegExp(pat).test(norm)) return true;
  }
  return false;
}

/**
 * Load `.wirecheckrc.json` or `package.json["wire-check"]` if present.
 * @param {string} rootDir
 * @returns {Record<string, unknown>}
 */
function loadProjectConfig(rootDir) {
  const rcPath = path.join(rootDir, ".wirecheckrc.json");
  if (fs.existsSync(rcPath)) {
    try {
      const raw = fs.readFileSync(rcPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return /** @type {Record<string, unknown>} */ (parsed);
      }
    } catch (err) {
      throw new Error(
        `Invalid .wirecheckrc.json: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg && typeof pkg["wire-check"] === "object" && pkg["wire-check"] !== null) {
        return /** @type {Record<string, unknown>} */ (pkg["wire-check"]);
      }
    } catch {
      // Ignore malformed package.json here; scanner will report if needed.
    }
  }

  return {};
}

/**
 * Coerce unknown config field into a string array.
 * @param {unknown} val
 * @returns {string[]}
 */
function toStringArray(val) {
  if (Array.isArray(val)) return val.map((v) => String(v)).filter(Boolean);
  if (typeof val === "string" && val.trim()) {
    return val.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Parse CLI arguments and merge with project configuration.
 * @param {string[]} argv
 * @param {string} [cwd]
 * @returns {WireCheckOptions}
 */
export function parseArgs(argv, cwd = process.cwd()) {
  /** @type {CommandMode | undefined} */
  let command;
  let rootDir = cwd;
  /** @type {OutputFormat | undefined} */
  let format;
  /** @type {string | undefined} */
  let base;
  let staged = false;
  let strict = false;
  let checkCycles = true;
  let includeUnusedExports = true;
  let help = false;
  let version = false;
  /** @type {string[]} */
  const cliIgnore = [];
  /** @type {string[]} */
  const cliEntry = [];
  /** @type {string[]} */
  const cliTest = [];
  /** @type {string[]} */
  const cliIgnoreExports = [];
  /** @type {string[]} */
  const cliIgnoreRules = [];
  /** @type {string[] | undefined} */
  let cliFailOn;
  /** @type {string[]} */
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--path" && argv[i + 1]) {
      rootDir = path.resolve(cwd, argv[++i]);
    } else if (arg.startsWith("--path=")) {
      rootDir = path.resolve(cwd, arg.slice(7));
    } else if (arg === "--format" && argv[i + 1]) {
      const f = argv[++i];
      if (f !== "text" && f !== "md" && f !== "json") {
        throw new Error(`Invalid format "${f}". Expected text, md, or json.`);
      }
      format = f;
    } else if (arg.startsWith("--format=")) {
      const f = arg.slice(9);
      if (f !== "text" && f !== "md" && f !== "json") {
        throw new Error(`Invalid format "${f}". Expected text, md, or json.`);
      }
      format = f;
    } else if (arg === "--json") {
      format = "json";
    } else if (arg === "--md") {
      format = "md";
    } else if (arg === "--base" && argv[i + 1]) {
      base = argv[++i];
    } else if (arg.startsWith("--base=")) {
      base = arg.slice(7);
    } else if (arg === "--staged") {
      staged = true;
    } else if (arg === "--ignore" && argv[i + 1]) {
      cliIgnore.push(...toStringArray(argv[++i]));
    } else if (arg.startsWith("--ignore=")) {
      cliIgnore.push(...toStringArray(arg.slice(9)));
    } else if (arg === "--entry" && argv[i + 1]) {
      cliEntry.push(...toStringArray(argv[++i]));
    } else if (arg.startsWith("--entry=")) {
      cliEntry.push(...toStringArray(arg.slice(8)));
    } else if (arg === "--test" && argv[i + 1]) {
      cliTest.push(...toStringArray(argv[++i]));
    } else if (arg.startsWith("--test=")) {
      cliTest.push(...toStringArray(arg.slice(7)));
    } else if (arg === "--ignore-export" && argv[i + 1]) {
      cliIgnoreExports.push(...toStringArray(argv[++i]));
    } else if (arg.startsWith("--ignore-export=")) {
      cliIgnoreExports.push(...toStringArray(arg.slice(16)));
    } else if (arg === "--ignore-rule" && argv[i + 1]) {
      cliIgnoreRules.push(...toStringArray(argv[++i]));
    } else if (arg.startsWith("--ignore-rule=")) {
      cliIgnoreRules.push(...toStringArray(arg.slice(14)));
    } else if (arg === "--fail-on" && argv[i + 1]) {
      cliFailOn = (cliFailOn || []).concat(toStringArray(argv[++i]));
    } else if (arg.startsWith("--fail-on=")) {
      cliFailOn = (cliFailOn || []).concat(toStringArray(arg.slice(10)));
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--no-cycles") {
      checkCycles = false;
    } else if (arg === "--no-unused-exports") {
      includeUnusedExports = false;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (help || version) {
    return {
      command: "scan",
      rootDir,
      format: format || "text",
      base,
      staged,
      ignore: [],
      entryPoints: [],
      testPatterns: [],
      ignoreExports: [],
      ignoreRules: [],
      failOn: [...DEFAULT_FAIL_RULES],
      strict,
      checkCycles,
      includeUnusedExports,
      targets: [],
      help,
      version,
    };
  }

  let targets = positional;
  if (positional[0] === "scan" || positional[0] === "diff" || positional[0] === "impact") {
    command = positional[0];
    targets = positional.slice(1);
  } else {
    command = "scan";
    if (positional.length === 1 && cliIgnore.length === 0) {
      const candidate = path.resolve(cwd, positional[0]);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        rootDir = candidate;
        targets = [];
      }
    }
  }

  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Directory not found: ${rootDir}`);
  }

  const fileCfg = loadProjectConfig(rootDir);

  const cfgIgnore = toStringArray(fileCfg.ignore);
  const cfgEntry = toStringArray(fileCfg.entryPoints);
  const cfgTest = toStringArray(fileCfg.testPatterns);
  const cfgIgnoreExports = toStringArray(fileCfg.ignoreExports);
  const cfgIgnoreRules = toStringArray(fileCfg.ignoreRules);
  const cfgFailOn = fileCfg.failOn !== undefined ? toStringArray(fileCfg.failOn) : undefined;
  const cfgStrict = Boolean(fileCfg.strict);
  const effectiveStrict = strict || cfgStrict;

  let failOn = cliFailOn || cfgFailOn || [...DEFAULT_FAIL_RULES];
  if (failOn.includes("all") || failOn.includes("any")) {
    failOn = [...ALL_RULES];
  } else if (failOn.includes("none")) {
    failOn = [];
  }
  if (effectiveStrict) {
    failOn = [...ALL_RULES];
  }

  const resolvedFormat =
    format ||
    (fileCfg.format === "json" || fileCfg.format === "md" || fileCfg.format === "text"
      ? fileCfg.format
      : "text");

  if (fileCfg.checkCycles === false) checkCycles = false;
  if (fileCfg.includeUnusedExports === false) includeUnusedExports = false;

  return {
    command,
    rootDir,
    format: resolvedFormat,
    base,
    staged,
    ignore: [...cfgIgnore, ...cliIgnore],
    entryPoints: [...cfgEntry, ...cliEntry],
    testPatterns: [...cfgTest, ...cliTest],
    ignoreExports: [...cfgIgnoreExports, ...cliIgnoreExports],
    ignoreRules: [...cfgIgnoreRules, ...cliIgnoreRules],
    failOn,
    strict: effectiveStrict,
    checkCycles,
    includeUnusedExports,
    targets,
    help,
    version,
  };
}
