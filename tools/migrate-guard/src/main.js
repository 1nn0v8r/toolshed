// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, STARTER_CONFIG, VALID_DIALECTS } from "./config.js";
import {
  formatHumanScan,
  formatJsonScan,
  formatMarkdownScan,
  formatRulesList,
  formatSarifScan,
  summarizeFindings,
} from "./format.js";
import { scanMigrations } from "./scanner.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(here, "..", "package.json");
const VERSION = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;

const HELP_TEXT = `
migrate-guard - Audit SQL and ORM database migrations for zero-downtime locking hazards and immutable history violations.

Usage:
  migrate-guard [scan] [paths...] [options]   Scan migration files in the repo or given paths
  migrate-guard rules [--config <path>]       List built-in rules and enabled status
  migrate-guard init [--force]                Create a starter .migrate-guard.json

Options:
  --staged              Scan staged migration files (and flag modified committed migrations)
  --changed             Scan modified & untracked migration files in the working tree
  --diff <ref>          Scan migrations changed relative to <ref> (e.g. main)
  --dialect <name>      SQL dialect: auto, postgres, mysql, sqlite (default: auto)
  --strict              Treat warnings as blocking errors (exit 1)
  --ignore-rule <id>    Disable a rule (repeatable)
  --config <path>       Path to .migrate-guard.json
  --cwd <dir>           Working directory to scan
  --json                Output JSON report
  --md                  Output Markdown summary
  --sarif               Output SARIF 2.1.0 report
  --quiet, -q           Suppress output when status is OK
  --force               Overwrite existing .migrate-guard.json on init
  -h, --help            Show this help message
  -v, --version         Show version
`.trimStart();

/**
 * Parse CLI arguments into a structured command request.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let subcommand = "scan";
  let idx = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    if (["scan", "rules", "init"].includes(argv[0])) {
      subcommand = argv[0];
      idx = 1;
    }
  }

  /** @type {{
   *   subcommand: string,
   *   targets: string[],
   *   staged: boolean,
   *   changed: boolean,
   *   diffRef: string | undefined,
   *   dialect: import("./config.js").Dialect | undefined,
   *   strict: boolean | undefined,
   *   quiet: boolean,
   *   force: boolean,
   *   format: "human" | "json" | "md" | "sarif",
   *   configPath: string | undefined,
   *   cwdOverride: string | undefined,
   *   ignoreRules: string[],
   *   help: boolean,
   *   version: boolean,
   * }} */
  const opts = {
    subcommand,
    targets: [],
    staged: false,
    changed: false,
    diffRef: undefined,
    dialect: undefined,
    strict: undefined,
    quiet: false,
    force: false,
    format: "human",
    configPath: undefined,
    cwdOverride: undefined,
    ignoreRules: [],
    help: false,
    version: false,
  };

  for (let i = idx; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--staged") {
      opts.staged = true;
    } else if (a === "--changed") {
      opts.changed = true;
    } else if (a === "--diff") {
      const val = argv[++i];
      if (!val) throw new Error("--diff requires a git ref.");
      opts.diffRef = val;
    } else if (a.startsWith("--diff=")) {
      opts.diffRef = a.slice(7);
      if (!opts.diffRef) throw new Error("--diff requires a git ref.");
    } else if (a === "--dialect") {
      const val = argv[++i];
      if (!val || !VALID_DIALECTS.has(val)) {
        throw new Error("--dialect must be one of: auto, postgres, mysql, sqlite.");
      }
      opts.dialect = /** @type {import("./config.js").Dialect} */ (val);
    } else if (a.startsWith("--dialect=")) {
      const val = a.slice(10);
      if (!VALID_DIALECTS.has(val)) {
        throw new Error("--dialect must be one of: auto, postgres, mysql, sqlite.");
      }
      opts.dialect = /** @type {import("./config.js").Dialect} */ (val);
    } else if (a === "--strict") {
      opts.strict = true;
    } else if (a === "--quiet" || a === "-q") {
      opts.quiet = true;
    } else if (a === "--force") {
      opts.force = true;
    } else if (a === "--json") {
      opts.format = "json";
    } else if (a === "--md" || a === "--markdown") {
      opts.format = "md";
    } else if (a === "--sarif") {
      opts.format = "sarif";
    } else if (a === "--config") {
      const val = argv[++i];
      if (!val) throw new Error("--config requires a file path.");
      opts.configPath = val;
    } else if (a.startsWith("--config=")) {
      opts.configPath = a.slice(9);
    } else if (a === "--cwd") {
      const val = argv[++i];
      if (!val) throw new Error("--cwd requires a directory path.");
      opts.cwdOverride = val;
    } else if (a.startsWith("--cwd=")) {
      opts.cwdOverride = a.slice(6);
    } else if (a === "--ignore-rule") {
      const val = argv[++i];
      if (!val) throw new Error("--ignore-rule requires a rule ID.");
      opts.ignoreRules.push(val);
    } else if (a.startsWith("--ignore-rule=")) {
      opts.ignoreRules.push(a.slice(14));
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      opts.targets.push(a);
    }
  }

  return opts;
}

/**
 * CLI entrypoint.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: (s: string) => void, err?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const defaultCwd = io.cwd ?? process.cwd();
  const out = io.out ?? ((s) => process.stdout.write(s));
  const err = io.err ?? ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`migrate-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.help) {
    out(HELP_TEXT);
    return 0;
  }

  if (opts.version) {
    out(`${VERSION}\n`);
    return 0;
  }

  const cwd = opts.cwdOverride ? path.resolve(defaultCwd, opts.cwdOverride) : defaultCwd;
  if (!fs.existsSync(cwd)) {
    err(`migrate-guard: Working directory not found: ${cwd}\n`);
    return 2;
  }

  if (opts.subcommand === "init") {
    const dest = path.join(cwd, ".migrate-guard.json");
    if (fs.existsSync(dest) && !opts.force) {
      err(`migrate-guard: ${dest} already exists (pass --force to overwrite).\n`);
      return 2;
    }
    fs.writeFileSync(dest, STARTER_CONFIG, "utf8");
    out(`Created ${dest}\n`);
    return 0;
  }

  let loaded;
  try {
    loaded = loadConfig(cwd, opts.configPath);
  } catch (e) {
    err(`migrate-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.subcommand === "rules") {
    out(formatRulesList([...loaded.config.ignoreRules, ...opts.ignoreRules]));
    return 0;
  }

  let result;
  try {
    result = scanMigrations({
      cwd,
      targets: opts.targets,
      staged: opts.staged,
      changed: opts.changed,
      diffRef: opts.diffRef,
      dialectOverride: opts.dialect,
      config: loaded.config,
      cliIgnoreRules: opts.ignoreRules,
    });
  } catch (e) {
    err(`migrate-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  const strict = opts.strict ?? loaded.config.strict;
  const counts = summarizeFindings(result.findings);
  const blocked = counts.errors > 0 || (strict && counts.warnings > 0);

  if (opts.format === "json") {
    out(
      formatJsonScan(result.findings, {
        scannedFiles: result.scannedFiles,
        dialect: result.dialect,
        skippedLarge: result.skippedLarge,
        strict,
        version: VERSION,
      }),
    );
  } else if (opts.format === "md") {
    out(
      formatMarkdownScan(result.findings, {
        scannedFiles: result.scannedFiles,
        dialect: result.dialect,
        strict,
      }),
    );
  } else if (opts.format === "sarif") {
    out(formatSarifScan(result.findings, { version: VERSION }));
  } else {
    out(
      formatHumanScan(result.findings, {
        scannedFiles: result.scannedFiles,
        dialect: result.dialect,
        skippedLarge: result.skippedLarge,
        strict,
        quiet: opts.quiet,
        modeLabel: result.modeLabel,
      }),
    );
  }

  return blocked ? 1 : 0;
}
