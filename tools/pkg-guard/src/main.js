// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, STARTER_CONFIG } from "./config.js";
import { parseDiffAdditions, parseFileContent, parseInstallCommand } from "./parsers.js";
import { isNonRegistrySpec, verifyPackages } from "./registry.js";
import { evaluateFindings } from "./rules.js";
import { collectTargetFiles, getGitDiff } from "./scanner.js";
import {
  formatHuman,
  formatJson,
  formatMarkdown,
  formatSarif,
  summarizeFindings,
} from "./format.js";

const TOOL_VERSION = (() => {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

export function printHelp() {
  return `pkg-guard v${TOOL_VERSION} - Catch AI-hallucinated (slopsquatted) packages, typosquats, and supply-chain risks.

Usage:
  pkg-guard [scan] [paths...] [options]   Scan manifests and install scripts
  pkg-guard cmd <command...> [options]    Verify an install command before running it
  pkg-guard init [--force]                Create a starter .pkg-guard.json config

Scan options:
  --staged                 Only check dependencies added in staged git changes
  --changed                Only check dependencies added in uncommitted changes
  --diff <ref>             Only check dependencies added since git <ref> (e.g. main)
  --verify, --online       Query npm, PyPI, and crates.io to catch 404s & new packages
  --offline                Disable live registry lookups (default for scan unless configured)
  --min-age-days <n>       Warn if a registry package was published < n days ago (default: 30)
  --require-network        Treat registry lookup failures as errors instead of warnings
  --strict                 Treat warnings as errors (exit code 1)
  --allow <pkg>            Allowlist package name or prefix* (repeatable)
  --ignore-rule <ruleId>   Disable a specific rule ID (repeatable)
  --config <path>          Path to .pkg-guard.json
  --format <fmt>           Output format: text (default), json, md, sarif
  --json | --md | --sarif  Format shortcuts
  --quiet, -q              Suppress output unless findings block the check
  -h, --help               Show this help text
  -v, --version            Show version

Examples:
  pkg-guard
  pkg-guard scan --diff main --verify
  pkg-guard cmd "npm install express-rate-limiter-pro"
  pkg-guard cmd --offline "pip install reqeusts"
  pkg-guard init
`;
}

/**
 * Parse CLI arguments into structured options.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  let subcommand = "scan";
  let idx = 0;

  if (argv[0] && ["scan", "cmd", "init", "help"].includes(argv[0])) {
    subcommand = argv[0];
    idx = 1;
  }

  /** @type {string[]} */
  const positionals = [];
  /** @type {string[]} */
  const allow = [];
  /** @type {string[]} */
  const ignoreRules = [];
  let staged = false;
  let changed = false;
  /** @type {string | undefined} */
  let diffRef;
  /** @type {boolean | undefined} */
  let verifyFlag;
  let strict = false;
  let requireNetwork = false;
  let quiet = false;
  let force = false;
  /** @type {number | undefined} */
  let minAgeDays;
  /** @type {string | undefined} */
  let configPath;
  /** @type {"text" | "json" | "md" | "sarif"} */
  let format = "text";
  let showHelp = subcommand === "help";
  let showVersion = false;

  // For `pkg-guard cmd ...`, flags after `--` belong to the command being audited.
  for (let i = idx; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h" || a === "--help") {
      showHelp = true;
      continue;
    }
    if (a === "-v" || a === "--version") {
      showVersion = true;
      continue;
    }
    if (a === "--staged") {
      staged = true;
      continue;
    }
    if (a === "--changed") {
      changed = true;
      continue;
    }
    if (a === "--diff") {
      if (!argv[i + 1]) throw new Error("--diff requires a git ref argument.");
      diffRef = argv[++i];
      continue;
    }
    if (a.startsWith("--diff=")) {
      diffRef = a.slice(7);
      continue;
    }
    if (a === "--verify" || a === "--online") {
      verifyFlag = true;
      continue;
    }
    if (a === "--offline") {
      verifyFlag = false;
      continue;
    }
    if (a === "--strict") {
      strict = true;
      continue;
    }
    if (a === "--require-network") {
      requireNetwork = true;
      continue;
    }
    if (a === "--quiet" || a === "-q") {
      quiet = true;
      continue;
    }
    if (a === "--force") {
      force = true;
      continue;
    }
    if (a === "--json") {
      format = "json";
      continue;
    }
    if (a === "--md") {
      format = "md";
      continue;
    }
    if (a === "--sarif") {
      format = "sarif";
      continue;
    }
    if (a === "--format") {
      const val = argv[++i];
      if (val !== "text" && val !== "json" && val !== "md" && val !== "sarif") {
        throw new Error(`Invalid format "${val}". Expected text, json, md, or sarif.`);
      }
      format = val;
      continue;
    }
    if (a.startsWith("--format=")) {
      const val = a.slice(9);
      if (val !== "text" && val !== "json" && val !== "md" && val !== "sarif") {
        throw new Error(`Invalid format "${val}". Expected text, json, md, or sarif.`);
      }
      format = val;
      continue;
    }
    if (a === "--min-age-days") {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 0) throw new Error("--min-age-days must be a non-negative number.");
      minAgeDays = val;
      continue;
    }
    if (a.startsWith("--min-age-days=")) {
      const val = Number(a.slice(15));
      if (!Number.isFinite(val) || val < 0) throw new Error("--min-age-days must be a non-negative number.");
      minAgeDays = val;
      continue;
    }
    if (a === "--allow" || a === "--ignore") {
      if (!argv[i + 1]) throw new Error(`${a} requires a package pattern.`);
      allow.push(argv[++i]);
      continue;
    }
    if (a === "--ignore-rule") {
      if (!argv[i + 1]) throw new Error("--ignore-rule requires a rule ID.");
      ignoreRules.push(argv[++i]);
      continue;
    }
    if (a === "--config") {
      if (!argv[i + 1]) throw new Error("--config requires a file path.");
      configPath = argv[++i];
      continue;
    }
    if (a.startsWith("-") && subcommand !== "cmd") {
      throw new Error(`Unknown option: ${a}`);
    }
    positionals.push(a);
  }

  return {
    subcommand,
    positionals,
    staged,
    changed,
    diffRef,
    verifyFlag,
    strict,
    requireNetwork,
    quiet,
    force,
    minAgeDays,
    configPath,
    allow,
    ignoreRules,
    format,
    showHelp,
    showVersion,
  };
}

/**
 * Execute pkg-guard CLI logic.
 * @param {string[]} argv
 * @param {{
 *   cwd?: string,
 *   out?: (s: string) => void,
 *   err?: (s: string) => void,
 *   fetchImpl?: typeof fetch,
 *   nowMs?: number,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`pkg-guard error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  if (opts.showHelp) {
    out(printHelp());
    return 0;
  }

  if (opts.showVersion) {
    out(`${TOOL_VERSION}\n`);
    return 0;
  }

  if (opts.subcommand === "init") {
    const dest = path.join(cwd, ".pkg-guard.json");
    if (fs.existsSync(dest) && !opts.force) {
      err(`Config already exists: ${dest} (pass --force to overwrite).\n`);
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
    err(`pkg-guard error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  const config = loaded.config;
  const allowPackages = [...config.allowPackages, ...opts.allow];
  const ignoreRules = [...config.ignoreRules, ...opts.ignoreRules];
  const minAgeDays = opts.minAgeDays ?? config.minAgeDays;
  const strict = opts.strict || config.strict;
  const requireNetwork = opts.requireNetwork || config.requireNetwork;

  /** @type {import("./parsers.js").ExtractedDep[]} */
  let deps = [];
  /** @type {import("./parsers.js").ExtractedMeta[]} */
  let meta = [];
  let scannedFilesCount = 0;
  /** @type {string[]} */
  const skippedLarge = [];
  let modeLabel = "scan";
  let shouldVerify = false;

  try {
    if (opts.subcommand === "cmd") {
      if (opts.positionals.length === 0) {
        err("pkg-guard error: `cmd` requires a command string to verify.\n");
        return 2;
      }
      const cmdLine = opts.positionals.join(" ");
      const parsed = parseInstallCommand(cmdLine, "<command>", 1, false);
      deps = parsed.deps;
      meta = parsed.meta;
      scannedFilesCount = 1;
      modeLabel = "command";
      shouldVerify = opts.verifyFlag !== false;
    } else if (opts.staged || opts.changed || opts.diffRef) {
      const diff = getGitDiff(cwd, {
        staged: opts.staged,
        changed: opts.changed,
        diffRef: opts.diffRef,
      });
      modeLabel = diff.modeLabel;
      const parsed = parseDiffAdditions(diff.diffText, (relPath) => {
        const abs = path.join(cwd, relPath);
        if (!fs.existsSync(abs)) return null;
        try {
          const st = fs.statSync(abs);
          if (st.size > config.maxFileSizeKB * 1024) {
            skippedLarge.push(relPath);
            return null;
          }
          return fs.readFileSync(abs, "utf8");
        } catch {
          return null;
        }
      });
      deps = parsed.result.deps;
      meta = parsed.result.meta;
      scannedFilesCount = parsed.scannedFiles.length;
      shouldVerify = opts.verifyFlag ?? config.verify;
    } else {
      const collected = collectTargetFiles(cwd, opts.positionals, config.ignoreFiles);
      modeLabel = collected.modeLabel;
      scannedFilesCount = collected.files.length;
      for (const rel of collected.files) {
        const abs = path.resolve(cwd, rel);
        const st = fs.statSync(abs);
        if (st.size > config.maxFileSizeKB * 1024) {
          skippedLarge.push(rel);
          continue;
        }
        const content = fs.readFileSync(abs, "utf8");
        const parsed = parseFileContent(rel, content);
        deps.push(...parsed.deps);
        meta.push(...parsed.meta);
      }
      shouldVerify = opts.verifyFlag ?? config.verify;
    }
  } catch (e) {
    err(`pkg-guard error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  /** @type {Map<string, import("./registry.js").RegistryResult>} */
  let registryMap = new Map();
  if (shouldVerify) {
    const toCheck = deps.filter((d) => !isNonRegistrySpec(d.name, d.spec));
    if (toCheck.length > 0) {
      registryMap = await verifyPackages(
        toCheck.map((d) => ({ ecosystem: d.ecosystem, name: d.name })),
        {
          registries: config.registries,
          timeoutMs: config.timeoutMs,
          fetchImpl: io.fetchImpl,
          nowMs: io.nowMs,
        },
      );
    }
  }

  const findings = evaluateFindings(deps, meta, registryMap, {
    allowPackages,
    ignoreRules,
    minAgeDays,
    requireNetwork,
  });

  const renderMeta = {
    scannedFiles: scannedFilesCount,
    checkedPackages: deps.length,
    skippedLarge,
    strict,
    quiet: opts.quiet,
    verifiedOnline: shouldVerify,
    modeLabel,
    version: TOOL_VERSION,
  };

  if (opts.format === "json") {
    out(formatJson(findings, renderMeta));
  } else if (opts.format === "md") {
    out(formatMarkdown(findings, renderMeta));
  } else if (opts.format === "sarif") {
    out(formatSarif(findings, TOOL_VERSION));
  } else {
    out(formatHuman(findings, renderMeta));
  }

  const summary = summarizeFindings(findings);
  const blocked = summary.errors > 0 || (strict && summary.warnings > 0);
  return blocked ? 1 : 0;
}
