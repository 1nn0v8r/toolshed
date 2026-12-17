// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, STARTER_CONFIG } from "./config.js";
import { detectDuplicates } from "./detector.js";
import {
  evaluateReport,
  formatHuman,
  formatJson,
  formatMarkdown,
  formatRules,
  formatSarif,
} from "./format.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(here, "..", "package.json");
const VERSION = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;

const HELP_TEXT = `
dup-check - Catch duplicated code blocks, copy-pasted functions, and AI micro-reinventions.

Usage:
  dup-check [scan] [paths...] [options]     Scan repo or paths for code duplication
  dup-check check [paths...] [options]      Fail (exit 1) if any clone is found
  dup-check rules [--config <path>]         List built-in clone detection rules
  dup-check init [--force]                  Create a starter .dup-check.json

Scope & detection options:
  --path <dir>              Working directory to scan (default: cwd)
  --staged                  Focus on staged git files/hunks
  --changed                 Focus on modified & untracked git files/hunks
  --base, --diff <ref>      Focus on changes compared to <ref> (e.g. main)
  --min-lines <n>           Minimum duplicated lines (default: 6)
  --min-tokens <n>          Minimum duplicated tokens (default: 50)
  --mode <structural|exact> structural catches renamed variables (default: structural)
  --near / --no-near        Toggle function-level near-clone check (auto-on in diff mode)
  --threshold <pct>         Minimum n-gram similarity % for near-clones (default: 85)
  --ignore <glob>           Ignore file glob (repeatable or comma-separated)
  --ignore-rule <id>        Disable rule DUP001, DUP002, or DUP003 (repeatable)
  --ignore-tests            Skip test files from scanning
  --include-imports         Include import/require headers in clone detection

Thresholds & output:
  --fail-on-dup             Exit 1 when any clone is detected (default for \`check\`)
  --strict                  Treat warnings as blocking errors (exit 1)
  --max-clones <n>          Fail if clone count exceeds <n>
  --max-duplication <pct>   Fail if repo duplication % exceeds <pct>
  --config <path>           Path to .dup-check.json
  --json                    Output JSON report
  --md                      Output Markdown summary
  --sarif                   Output SARIF 2.1.0 report
  --quiet, -q               Suppress output when status is OK

General:
  -h, --help                Show this help message
  -v, --version             Show version
`.trimStart();

/**
 * Parse an integer >= min from a CLI flag.
 * @param {string} flag
 * @param {string | undefined} raw
 * @param {number} min
 * @param {number} [max]
 * @returns {number}
 */
function parseIntRange(flag, raw, min, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`Flag ${flag} requires an integer >= ${min}.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    const bound = max < Number.MAX_SAFE_INTEGER ? ` between ${min} and ${max}` : ` >= ${min}`;
    throw new Error(`Flag ${flag} requires an integer${bound}.`);
  }
  return n;
}

/**
 * Parse a finite number >= min (and <= max) from a CLI flag.
 * @param {string} flag
 * @param {string | undefined} raw
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseFloatRange(flag, raw, min, max) {
  if (raw === undefined || raw.trim() === "") {
    throw new Error(`Flag ${flag} requires a number between ${min} and ${max}.`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Flag ${flag} requires a number between ${min} and ${max}.`);
  }
  return n;
}

/**
 * Parse CLI arguments into structured options.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let subcommand = "scan";
  let idx = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    if (["scan", "check", "rules", "init"].includes(argv[0])) {
      subcommand = argv[0];
      idx = 1;
    }
  }

  /** @type {{
   *   subcommand: string,
   *   help: boolean,
   *   version: boolean,
   *   json: boolean,
   *   md: boolean,
   *   sarif: boolean,
   *   quiet: boolean,
   *   strict: boolean,
   *   failOnDup: boolean,
   *   force: boolean,
   *   staged: boolean,
   *   changed: boolean,
   *   base: string | null,
   *   cwdOverride: string | null,
   *   configPath: string | undefined,
   *   minLines: number | null,
   *   minTokens: number | null,
   *   threshold: number | null,
   *   mode: "exact" | "structural" | null,
   *   near: boolean | null,
   *   ignoreTests: boolean | null,
   *   ignoreImports: boolean | null,
   *   maxClones: number | null,
   *   maxDuplicationPct: number | null,
   *   ignoreFiles: string[],
   *   ignoreRules: string[],
   *   targets: string[],
   * }} */
  const opts = {
    subcommand,
    help: false,
    version: false,
    json: false,
    md: false,
    sarif: false,
    quiet: false,
    strict: false,
    failOnDup: subcommand === "check",
    force: false,
    staged: false,
    changed: false,
    base: null,
    cwdOverride: null,
    configPath: undefined,
    minLines: null,
    minTokens: null,
    threshold: null,
    mode: null,
    near: null,
    ignoreTests: null,
    ignoreImports: null,
    maxClones: null,
    maxDuplicationPct: null,
    ignoreFiles: [],
    ignoreRules: [],
    targets: [],
  };

  /**
   * Read a value for `--flag val` or `--flag=val`, advancing `i` when needed.
   * @param {string} flag
   * @param {string} arg
   * @param {number} idxRef
   * @param {string} label
   * @returns {{ value: string, nextIdx: number }}
   */
  const readVal = (flag, arg, idxRef, label) => {
    const eq = arg.indexOf("=");
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[idxRef + 1];
    if (!val) throw new Error(`Flag ${flag} requires ${label}.`);
    return { value: val, nextIdx: eq >= 0 ? idxRef : idxRef + 1 };
  };

  /**
   * Check whether `arg` matches `--name` or `--name=...`.
   * @param {string} arg
   * @param {string} name
   * @returns {boolean}
   */
  const isFlag = (arg, name) => arg === name || arg.startsWith(name + "=");

  for (let i = idx; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--md") opts.md = true;
    else if (a === "--sarif") opts.sarif = true;
    else if (a === "-q" || a === "--quiet") opts.quiet = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--fail-on-dup") opts.failOnDup = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--staged") opts.staged = true;
    else if (a === "--changed") opts.changed = true;
    else if (a === "--near") opts.near = true;
    else if (a === "--no-near") opts.near = false;
    else if (a === "--ignore-tests") opts.ignoreTests = true;
    else if (a === "--include-imports") opts.ignoreImports = false;
    else if (isFlag(a, "--path")) {
      const r = readVal("--path", a, i, "a directory");
      opts.cwdOverride = r.value;
      i = r.nextIdx;
    } else if (isFlag(a, "--base") || isFlag(a, "--diff")) {
      const r = readVal("--base", a, i, "a git ref");
      opts.base = r.value;
      i = r.nextIdx;
    } else if (isFlag(a, "--config")) {
      const r = readVal("--config", a, i, "a file path");
      opts.configPath = r.value;
      i = r.nextIdx;
    } else if (isFlag(a, "--min-lines")) {
      const r = readVal("--min-lines", a, i, "an integer >= 2");
      opts.minLines = parseIntRange("--min-lines", r.value, 2);
      i = r.nextIdx;
    } else if (isFlag(a, "--min-tokens")) {
      const r = readVal("--min-tokens", a, i, "an integer >= 10");
      opts.minTokens = parseIntRange("--min-tokens", r.value, 10);
      i = r.nextIdx;
    } else if (isFlag(a, "--threshold")) {
      const r = readVal("--threshold", a, i, "an integer between 50 and 100");
      opts.threshold = parseIntRange("--threshold", r.value, 50, 100);
      i = r.nextIdx;
    } else if (isFlag(a, "--mode")) {
      const r = readVal("--mode", a, i, '"exact" or "structural"');
      if (r.value !== "exact" && r.value !== "structural") {
        throw new Error(`Invalid --mode "${r.value}". Expected "exact" or "structural".`);
      }
      opts.mode = r.value;
      i = r.nextIdx;
    } else if (isFlag(a, "--ignore")) {
      const r = readVal("--ignore", a, i, "a glob pattern");
      for (const item of r.value.split(",").map((s) => s.trim()).filter(Boolean)) {
        opts.ignoreFiles.push(item);
      }
      i = r.nextIdx;
    } else if (isFlag(a, "--ignore-rule")) {
      const r = readVal("--ignore-rule", a, i, "a rule ID");
      for (const item of r.value.split(",").map((s) => s.trim()).filter(Boolean)) {
        opts.ignoreRules.push(item);
      }
      i = r.nextIdx;
    } else if (isFlag(a, "--max-clones")) {
      const r = readVal("--max-clones", a, i, "an integer >= 0");
      opts.maxClones = parseIntRange("--max-clones", r.value, 0);
      i = r.nextIdx;
    } else if (isFlag(a, "--max-duplication")) {
      const r = readVal("--max-duplication", a, i, "a number between 0 and 100");
      opts.maxDuplicationPct = parseFloatRange("--max-duplication", r.value, 0, 100);
      i = r.nextIdx;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      opts.targets.push(a);
    }
  }

  return opts;
}

/**
 * Execute `dup-check` CLI with injectable I/O for testing.
 * @param {string[]} argv
 * @param {{ cwd: string, out: (s: string) => void, err: (s: string) => void }} io
 * @returns {Promise<number>}
 */
export async function run(argv, io) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.err(`dup-check: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (opts.help) {
    io.out(HELP_TEXT);
    return 0;
  }

  if (opts.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }

  const cwd = opts.cwdOverride ? path.resolve(io.cwd, opts.cwdOverride) : io.cwd;

  if (opts.subcommand === "init") {
    const destDir = opts.targets[0] ? path.resolve(cwd, opts.targets[0]) : cwd;
    const destFile = path.join(destDir, ".dup-check.json");
    if (fs.existsSync(destFile) && !opts.force) {
      io.err(`dup-check: ${destFile} already exists (use --force to overwrite).\n`);
      return 2;
    }
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(destFile, STARTER_CONFIG, "utf8");
    io.out(`Created ${destFile}\n`);
    return 0;
  }

  let loaded;
  try {
    loaded = loadConfig(cwd, opts.configPath);
  } catch (err) {
    io.err(`dup-check: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const config = {
    ...loaded.config,
    minLines: opts.minLines ?? loaded.config.minLines,
    minTokens: opts.minTokens ?? loaded.config.minTokens,
    threshold: opts.threshold ?? loaded.config.threshold,
    mode: opts.mode ?? loaded.config.mode,
    near: opts.near !== null ? opts.near : loaded.config.near,
    ignoreImports: opts.ignoreImports !== null ? opts.ignoreImports : loaded.config.ignoreImports,
    ignoreTests: opts.ignoreTests !== null ? opts.ignoreTests : loaded.config.ignoreTests,
    ignoreFiles: [...loaded.config.ignoreFiles, ...opts.ignoreFiles],
    ignoreRules: [...loaded.config.ignoreRules, ...opts.ignoreRules],
    maxClones: opts.maxClones !== null ? opts.maxClones : loaded.config.maxClones,
    maxDuplicationPct:
      opts.maxDuplicationPct !== null ? opts.maxDuplicationPct : loaded.config.maxDuplicationPct,
    strict: opts.strict || loaded.config.strict,
  };

  if (opts.subcommand === "rules") {
    io.out(formatRules(config));
    return 0;
  }

  let report;
  try {
    report = detectDuplicates(cwd, config, {
      targets: opts.targets,
      staged: opts.staged,
      changed: opts.changed,
      base: opts.base,
    });
  } catch (err) {
    io.err(`dup-check: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const evalOpts = {
    version: VERSION,
    strict: config.strict,
    failOnDup: opts.failOnDup,
    maxClones: config.maxClones,
    maxDuplicationPct: config.maxDuplicationPct,
    quiet: opts.quiet,
  };

  if (opts.json) {
    io.out(formatJson(report, evalOpts));
  } else if (opts.md) {
    io.out(formatMarkdown(report, evalOpts));
  } else if (opts.sarif) {
    io.out(formatSarif(report, { version: VERSION }));
  } else {
    io.out(formatHuman(report, evalOpts));
  }

  const evalRes = evaluateReport(report, evalOpts);
  return evalRes.blocked ? 1 : 0;
}
