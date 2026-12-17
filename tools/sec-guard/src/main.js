// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG_FILENAME, loadConfig, STARTER_CONFIG } from "./config.js";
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
sec-guard - Catch OWASP and AI-introduced security bugs before commit or PR merge.

Usage:
  sec-guard [scan] [paths...] [options]   Scan JS/TS and Python files for security issues
  sec-guard rules [--config <path>]       List built-in security rules and status
  sec-guard init [--force]                Create a starter .sec-guard.json

Scan options:
  --staged              Scan staged git files
  --changed             Scan modified & untracked git files
  --diff <ref>          Scan files changed compared to <ref> (e.g. main)
  --include-tests       Include test files during repo/git scans
  --strict              Treat warnings as blocking errors (exit 1)
  --ignore-rule <id>    Disable a rule (repeatable)
  --config <path>       Path to .sec-guard.json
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
   *   includeTests: boolean | undefined,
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
    includeTests: undefined,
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
    } else if (a === "--diff") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("--diff requires a git ref (e.g. main).");
      opts.diffRef = val;
    } else if (a.startsWith("--diff=")) {
      opts.diffRef = a.slice(7);
      if (!opts.diffRef) throw new Error("--diff requires a git ref (e.g. main).");
    } else if (a === "--include-tests") {
      opts.includeTests = true;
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
 * Execute sec-guard CLI.
 * @param {string[]} argv
 * @param {{ cwd: string, out: (s: string) => void, err: (s: string) => void }} io
 * @returns {Promise<number>}
 */
export async function run(argv, io) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    io.err(`sec-guard: ${e instanceof Error ? e.message : String(e)}\n`);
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

  if (opts.subcommand === "init") {
    const dest = path.join(io.cwd, DEFAULT_CONFIG_FILENAME);
    if (fs.existsSync(dest) && !opts.force) {
      io.err(`sec-guard: ${DEFAULT_CONFIG_FILENAME} already exists (use --force to overwrite).\n`);
      return 2;
    }
    fs.writeFileSync(dest, JSON.stringify(STARTER_CONFIG, null, 2) + "\n", "utf8");
    io.out(`Created ${DEFAULT_CONFIG_FILENAME}\n`);
    return 0;
  }

  let loaded;
  try {
    loaded = loadConfig(io.cwd, opts.configPath);
  } catch (e) {
    io.err(`sec-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.subcommand === "rules") {
    const ignored = new Set([...loaded.config.ignoreRules, ...opts.ignoreRules]);
    io.out(formatRulesList(ignored));
    return 0;
  }

  const gitModes = [opts.staged, opts.changed, Boolean(opts.diffRef)].filter(Boolean).length;
  if (gitModes > 1) {
    io.err("sec-guard: use only one of --staged, --changed, or --diff.\n");
    return 2;
  }

  try {
    const result = scanRepository({
      cwd: io.cwd,
      targets: opts.targets,
      staged: opts.staged,
      changed: opts.changed,
      diffRef: opts.diffRef,
      includeTests: opts.includeTests,
      config: loaded.config,
      extraIgnoreRules: opts.ignoreRules,
    });

    const strict = opts.strict ?? loaded.config.strict;
    const summary = summarizeFindings(result.findings);
    const blocked = summary.errors > 0 || (strict && summary.warnings > 0);

    if (opts.format === "json") {
      io.out(
        formatJsonScan(result.findings, {
          scannedFiles: result.scannedFiles,
          skippedLarge: result.skippedLarge,
          skippedGenerated: result.skippedGenerated,
          strict,
          version: VERSION,
        })
      );
    } else if (opts.format === "md") {
      io.out(
        formatMarkdownScan(result.findings, {
          scannedFiles: result.scannedFiles,
          strict,
        })
      );
    } else if (opts.format === "sarif") {
      io.out(formatSarifScan(result.findings, { version: VERSION }));
    } else {
      io.out(
        formatHumanScan(result.findings, {
          scannedFiles: result.scannedFiles,
          skippedLarge: result.skippedLarge,
          skippedGenerated: result.skippedGenerated,
          strict,
          quiet: opts.quiet,
          modeLabel: result.modeLabel,
        })
      );
    }

    return blocked ? 1 : 0;
  } catch (e) {
    io.err(`sec-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
