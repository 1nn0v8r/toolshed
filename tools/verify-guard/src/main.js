// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, STARTER_CONFIG } from "./config.js";
import {
  formatHumanScan,
  formatJsonScan,
  formatMarkdownScan,
  formatRulesList,
  formatSarifScan,
  summarizeFindings,
} from "./format.js";
import { scanRepository } from "./scanner.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(here, "..", "package.json");
const VERSION = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;

const HELP_TEXT = `
verify-guard - Catch verification theater in AI-assisted diffs and repositories.

Usage:
  verify-guard [scan|check] [paths...] [options]   Scan files or git diffs for verification theater
  verify-guard rules [--config <path>]             List built-in rules and effective severities
  verify-guard init [--force]                      Create a starter .verify-guard.json

Scan options:
  --staged              Scan staged git changes (compares index vs HEAD)
  --changed             Scan modified and untracked working-tree files vs HEAD
  --diff <ref>          Scan diff against <ref> (or <base>..<head>)
  --base <ref>          Alias for --diff <ref>
  --strict              Treat warnings as blocking errors (exit 1)
  --ignore-rule <id>    Disable a rule (repeatable)
  --config <path>       Path to .verify-guard.json
  --json                Output JSON report
  --md                  Output Markdown summary
  --sarif               Output SARIF 2.1.0 report
  --quiet, -q           Suppress output when status is OK

General:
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
    if (["scan", "check", "rules", "init"].includes(argv[0])) {
      subcommand = argv[0] === "check" ? "scan" : argv[0];
      idx = 1;
    }
  }

  /** @type {{
   *   subcommand: string,
   *   targets: string[],
   *   staged: boolean,
   *   changed: boolean,
   *   diffRef: string | undefined,
   *   strict: boolean | undefined,
   *   quiet: boolean,
   *   force: boolean,
   *   format: "human" | "json" | "md" | "sarif",
   *   configPath: string | undefined,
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
    strict: undefined,
    quiet: false,
    force: false,
    format: "human",
    configPath: undefined,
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
    } else if ((a === "--diff" || a === "--base") && argv[i + 1]) {
      opts.diffRef = argv[++i];
    } else if (a.startsWith("--diff=")) {
      opts.diffRef = a.slice(7);
    } else if (a.startsWith("--base=")) {
      opts.diffRef = a.slice(7);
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
    } else if (a === "--config" && argv[i + 1]) {
      opts.configPath = argv[++i];
    } else if (a.startsWith("--config=")) {
      opts.configPath = a.slice(9);
    } else if (a === "--ignore-rule" && argv[i + 1]) {
      opts.ignoreRules.push(argv[++i]);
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
 * Run verify-guard CLI and return exit code.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: (s: string) => void, err?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const out = io.out ?? ((s) => process.stdout.write(s));
  const err = io.err ?? ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`verify-guard: ${e instanceof Error ? e.message : String(e)}\n`);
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

  if (opts.subcommand === "init") {
    const dest = path.join(cwd, ".verify-guard.json");
    if (fs.existsSync(dest) && !opts.force) {
      err(`verify-guard: ${dest} already exists. Pass --force to overwrite.\n`);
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
    err(`verify-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.subcommand === "rules") {
    out(formatRulesList(loaded.config));
    return 0;
  }

  const diffFlags = [opts.staged, opts.changed, Boolean(opts.diffRef)].filter(Boolean).length;
  if (diffFlags > 1) {
    err("verify-guard: Use at most one of --staged, --changed, or --diff/--base.\n");
    return 2;
  }

  const mode = opts.staged
    ? "staged"
    : opts.changed
      ? "changed"
      : opts.diffRef
        ? "diff"
        : opts.targets.length > 0
          ? "paths"
          : "repo";

  const strict = opts.strict ?? loaded.config.strict;

  let result;
  try {
    result = scanRepository({
      cwd,
      targets: opts.targets,
      mode,
      diffRef: opts.diffRef,
      config: loaded.config,
      ignoreRules: opts.ignoreRules,
    });
  } catch (e) {
    err(`verify-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  const summary = summarizeFindings(result.findings, strict);
  if (opts.quiet && summary.status === "OK") {
    return 0;
  }

  if (opts.format === "json") {
    out(formatJsonScan(result, strict, VERSION));
  } else if (opts.format === "md") {
    out(formatMarkdownScan(result, strict));
  } else if (opts.format === "sarif") {
    out(formatSarifScan(result, VERSION));
  } else {
    const color = process.stdout.isTTY && !process.env.NO_COLOR;
    out(formatHumanScan(result, strict, { color }));
  }

  return summary.exitCode;
}
