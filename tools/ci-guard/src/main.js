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
ci-guard - Audit GitHub Actions workflows and composite actions for supply-chain and CI hazards.

Usage:
  ci-guard [scan] [paths...] [options]   Scan workflows (.github/workflows, .github/actions)
  ci-guard rules [--config <path>]       List built-in rules and enabled status
  ci-guard init [--force]                Create a starter .ci-guard.json

Scan options:
  --staged                  Scan staged workflow/action YAML files
  --changed                 Scan modified & untracked workflow/action YAML files
  --diff <ref>              Scan workflow/action YAML files changed vs <ref> (e.g. main)
  --strict                  Treat warnings as blocking errors (exit 1)
  --ignore-rule <id>        Disable a rule (repeatable)
  --trust-owner <owner>     Trust tag-pinned actions from <owner> (repeatable or comma-separated)
  --pin-all                 Require 40-char SHA pinning even for trustedOwners
  --config <path>           Path to .ci-guard.json
  --json                    Output JSON report
  --md                      Output Markdown summary
  --sarif                   Output SARIF 2.1.0 report
  --quiet, -q               Suppress output when status is OK

Init options:
  --force                   Overwrite existing .ci-guard.json

General:
  -h, --help                Show this help message
  -v, --version             Show version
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
   *   strict: boolean | undefined,
   *   quiet: boolean,
   *   force: boolean,
   *   pinAll: boolean,
   *   format: "human" | "json" | "md" | "sarif",
   *   configPath: string | undefined,
   *   ignoreRules: string[],
   *   trustedOwners: string[],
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
    pinAll: false,
    format: "human",
    configPath: undefined,
    ignoreRules: [],
    trustedOwners: [],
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
      if (i + 1 >= argv.length) throw new Error("Flag --diff requires a git ref.");
      opts.diffRef = argv[++i];
    } else if (a.startsWith("--diff=")) {
      opts.diffRef = a.slice(7);
      if (!opts.diffRef) throw new Error("Flag --diff= requires a git ref.");
    } else if (a === "--strict") {
      opts.strict = true;
    } else if (a === "--quiet" || a === "-q") {
      opts.quiet = true;
    } else if (a === "--force") {
      opts.force = true;
    } else if (a === "--pin-all") {
      opts.pinAll = true;
    } else if (a === "--json") {
      opts.format = "json";
    } else if (a === "--md" || a === "--markdown") {
      opts.format = "md";
    } else if (a === "--sarif") {
      opts.format = "sarif";
    } else if (a === "--config") {
      if (i + 1 >= argv.length) throw new Error("Flag --config requires a file path.");
      opts.configPath = argv[++i];
    } else if (a.startsWith("--config=")) {
      opts.configPath = a.slice(9);
      if (!opts.configPath) throw new Error("Flag --config= requires a file path.");
    } else if (a === "--ignore-rule") {
      if (i + 1 >= argv.length) throw new Error("Flag --ignore-rule requires a rule ID.");
      opts.ignoreRules.push(argv[++i]);
    } else if (a.startsWith("--ignore-rule=")) {
      const id = a.slice(14);
      if (!id) throw new Error("Flag --ignore-rule= requires a rule ID.");
      opts.ignoreRules.push(id);
    } else if (a === "--trust-owner") {
      if (i + 1 >= argv.length) throw new Error("Flag --trust-owner requires an owner name.");
      for (const owner of argv[++i].split(",")) {
        const clean = owner.trim().toLowerCase();
        if (clean) opts.trustedOwners.push(clean);
      }
    } else if (a.startsWith("--trust-owner=")) {
      const raw = a.slice(14);
      if (!raw) throw new Error("Flag --trust-owner= requires an owner name.");
      for (const owner of raw.split(",")) {
        const clean = owner.trim().toLowerCase();
        if (clean) opts.trustedOwners.push(clean);
      }
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      opts.targets.push(a);
    }
  }

  return opts;
}

/**
 * Run the ci-guard CLI.
 * @param {string[]} argv
 * @param {{
 *   cwd?: string,
 *   out?: (s: string) => void,
 *   err?: (s: string) => void,
 * }} [io]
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
    err(`ci-guard: ${e instanceof Error ? e.message : String(e)}\n`);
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
    const targetPath = path.join(cwd, ".ci-guard.json");
    if (fs.existsSync(targetPath) && !opts.force) {
      err(`ci-guard: .ci-guard.json already exists at ${targetPath} (pass --force to overwrite).\n`);
      return 2;
    }
    fs.writeFileSync(targetPath, STARTER_CONFIG, "utf8");
    out(`Created ${targetPath}\n`);
    return 0;
  }

  let loaded;
  try {
    loaded = loadConfig(cwd, opts.configPath);
  } catch (e) {
    err(`ci-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  const config = {
    ...loaded.config,
    ignoreRules: [...new Set([...loaded.config.ignoreRules, ...opts.ignoreRules])],
    trustedOwners: opts.pinAll
      ? []
      : [...new Set([...loaded.config.trustedOwners, ...opts.trustedOwners])],
    strict: opts.strict ?? loaded.config.strict,
  };

  if (opts.subcommand === "rules") {
    out(formatRulesList({ ignoreRules: config.ignoreRules, json: opts.format === "json" }));
    return 0;
  }

  let report;
  try {
    report = scanRepository({
      cwd,
      targets: opts.targets,
      staged: opts.staged,
      changed: opts.changed,
      diffRef: opts.diffRef,
      config,
    });
  } catch (e) {
    err(`ci-guard: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.format === "json") {
    out(
      formatJsonScan(report.findings, {
        scannedFiles: report.scannedFiles,
        skippedLarge: report.skippedLarge,
        strict: config.strict,
        version: VERSION,
      }),
    );
  } else if (opts.format === "md") {
    out(
      formatMarkdownScan(report.findings, {
        scannedFiles: report.scannedFiles,
        strict: config.strict,
      }),
    );
  } else if (opts.format === "sarif") {
    out(formatSarifScan(report.findings, { version: VERSION }));
  } else {
    const rendered = formatHumanScan(report.findings, {
      scannedFiles: report.scannedFiles,
      skippedLarge: report.skippedLarge,
      strict: config.strict,
      quiet: opts.quiet,
      modeLabel: report.modeLabel,
    });
    if (rendered) out(rendered);
  }

  const counts = summarizeFindings(report.findings);
  const blocked = counts.errors > 0 || (config.strict && counts.warnings > 0);
  return blocked ? 1 : 0;
}
