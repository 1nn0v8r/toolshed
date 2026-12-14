// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, STARTER_CONFIG } from "./config.js";
import {
  formatCleanHuman,
  formatCleanMarkdown,
  formatHumanReport,
  formatJsonReport,
  formatMarkdownReport,
  formatRulesList,
} from "./format.js";
import { getRepoWorktrees } from "./git.js";
import {
  cleanWorktrees,
  createWorktree,
  inspectWorktrees,
} from "./inspector.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(here, "..", "package.json");
const VERSION = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;

const HELP_TEXT = `
worktree-guard - Audit git worktrees, detect cross-worktree collisions, and safely prune agent workspaces.

Usage:
  worktree-guard [status] [options]       Inventory all worktrees, collisions, and health findings
  worktree-guard check [options]          Exit 1 on collisions, broken worktrees, or warnings (--strict)
  worktree-guard collisions [options]     Show only cross-worktree file and lockfile overlaps
  worktree-guard clean [options]          Preview or safely prune merged/prunable worktrees (dry-run by default)
  worktree-guard create <branch> [opts]   Create a new worktree safely without collisions
  worktree-guard rules [--config <path>]  List built-in rules and enabled status
  worktree-guard init [--force]           Create a starter .worktree-guard.json

Inspect / Check options:
  --base <ref>            Base branch/ref to compare against (auto-detects main/master)
  --stale-days <n>        Mark worktrees older than <n> days as stale (default: 14)
  --strict                Treat warnings as blocking errors (exit 1 in check)
  --no-fail-collision     Downgrade wt.collision from error to warn
  --ignore-rule <id>      Disable a rule (repeatable)
  --ignore <glob>         Ignore matching file paths in collision checks (repeatable)
  --config <path>         Path to .worktree-guard.json
  --json                  Output JSON report
  --md                    Output Markdown report
  --quiet, -q             Suppress output when status is OK

Clean options:
  --yes, -y, --apply      Apply removals (without this flag, clean runs as a dry-run preview)
  --dry-run, -n           Preview cleanup plan without modifying disk or git
  --include-unmerged      Also allow cleaning clean worktrees whose branch is not merged yet
  --older-than <days>     Only clean worktrees whose last commit is >= <days> old
  --delete-branches       Delete merged branches after removing their worktrees (git branch -d)
  --save-patches <dir>    Archive uncommitted diffs as .patch files before forced removal
  --force                 Override dirty/locked/unmerged protections (use with --save-patches)

Create options:
  --base <ref>            Base branch for new branch creation
  --path <dir>            Target directory for the new worktree (default: ../<repo>-<branch>)

General:
  --cwd <dir>             Repository directory to inspect (default: current directory)
  -h, --help              Show this help message
  -v, --version           Show version
`.trimStart();

/**
 * Parse a positive integer flag strictly.
 * @param {string} flag
 * @param {string | undefined} raw
 * @param {number} min
 * @returns {number}
 */
function parsePositiveInt(flag, raw, min = 1) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`Flag ${flag} requires an integer >= ${min}.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`Flag ${flag} requires an integer >= ${min}.`);
  }
  return n;
}

/**
 * Parse CLI arguments into a structured request.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const knownCommands = new Set([
    "status",
    "check",
    "collisions",
    "clean",
    "create",
    "rules",
    "init",
  ]);

  let subcommand = "status";
  let idx = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    if (!knownCommands.has(argv[0])) {
      throw new Error(`Unknown subcommand "${argv[0]}". Run with --help for usage.`);
    }
    subcommand = argv[0];
    idx = 1;
  }

  /** @type {{
   *   subcommand: string,
   *   positional: string[],
   *   cwd: string | undefined,
   *   baseRef: string | undefined,
   *   configPath: string | undefined,
   *   staleDays: number | undefined,
   *   strict: boolean | undefined,
   *   failOnCollision: boolean | undefined,
   *   ignoreRules: string[],
   *   ignoreFiles: string[],
   *   format: "human" | "json" | "md",
   *   quiet: boolean,
   *   yes: boolean,
   *   dryRun: boolean,
   *   force: boolean,
   *   includeUnmerged: boolean,
   *   olderThanDays: number | undefined,
   *   deleteBranches: boolean,
   *   savePatchesDir: string | undefined,
   *   targetPath: string | undefined,
   *   help: boolean,
   *   version: boolean,
   * }} */
  const opts = {
    subcommand,
    positional: [],
    cwd: undefined,
    baseRef: undefined,
    configPath: undefined,
    staleDays: undefined,
    strict: undefined,
    failOnCollision: undefined,
    ignoreRules: [],
    ignoreFiles: [],
    format: "human",
    quiet: false,
    yes: false,
    dryRun: false,
    force: false,
    includeUnmerged: false,
    olderThanDays: undefined,
    deleteBranches: false,
    savePatchesDir: undefined,
    targetPath: undefined,
    help: false,
    version: false,
  };

  for (let i = idx; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--json") {
      opts.format = "json";
    } else if (a === "--md" || a === "--markdown") {
      opts.format = "md";
    } else if (a === "--quiet" || a === "-q") {
      opts.quiet = true;
    } else if (a === "--strict") {
      opts.strict = true;
    } else if (a === "--no-fail-collision") {
      opts.failOnCollision = false;
    } else if (a === "--yes" || a === "-y" || a === "--apply") {
      opts.yes = true;
    } else if (a === "--dry-run" || a === "-n") {
      opts.dryRun = true;
    } else if (a === "--force") {
      opts.force = true;
    } else if (a === "--include-unmerged") {
      opts.includeUnmerged = true;
    } else if (a === "--delete-branches") {
      opts.deleteBranches = true;
    } else if (a === "--cwd") {
      const val = argv[++i];
      if (!val) throw new Error("--cwd requires a directory path.");
      opts.cwd = val;
    } else if (a.startsWith("--cwd=")) {
      opts.cwd = a.slice(6);
    } else if (a === "--base") {
      const val = argv[++i];
      if (!val) throw new Error("--base requires a git ref.");
      opts.baseRef = val;
    } else if (a.startsWith("--base=")) {
      opts.baseRef = a.slice(7);
    } else if (a === "--config") {
      const val = argv[++i];
      if (!val) throw new Error("--config requires a file path.");
      opts.configPath = val;
    } else if (a.startsWith("--config=")) {
      opts.configPath = a.slice(9);
    } else if (a === "--stale-days") {
      opts.staleDays = parsePositiveInt("--stale-days", argv[++i], 1);
    } else if (a.startsWith("--stale-days=")) {
      opts.staleDays = parsePositiveInt("--stale-days", a.slice(13), 1);
    } else if (a === "--older-than") {
      opts.olderThanDays = parsePositiveInt("--older-than", argv[++i], 0);
    } else if (a.startsWith("--older-than=")) {
      opts.olderThanDays = parsePositiveInt("--older-than", a.slice(13), 0);
    } else if (a === "--ignore-rule") {
      const val = argv[++i];
      if (!val) throw new Error("--ignore-rule requires a rule ID.");
      opts.ignoreRules.push(val);
    } else if (a.startsWith("--ignore-rule=")) {
      opts.ignoreRules.push(a.slice(14));
    } else if (a === "--ignore") {
      const val = argv[++i];
      if (!val) throw new Error("--ignore requires a glob pattern.");
      opts.ignoreFiles.push(val);
    } else if (a.startsWith("--ignore=")) {
      opts.ignoreFiles.push(a.slice(9));
    } else if (a === "--save-patches") {
      const val = argv[++i];
      if (!val) throw new Error("--save-patches requires a directory path.");
      opts.savePatchesDir = val;
    } else if (a.startsWith("--save-patches=")) {
      opts.savePatchesDir = a.slice(15);
    } else if (a === "--path") {
      const val = argv[++i];
      if (!val) throw new Error("--path requires a directory path.");
      opts.targetPath = val;
    } else if (a.startsWith("--path=")) {
      opts.targetPath = a.slice(7);
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      opts.positional.push(a);
    }
  }

  return opts;
}

/**
 * Run the worktree-guard CLI.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: (s: string) => void, err?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const baseCwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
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

  const workDir = opts.cwd ? path.resolve(baseCwd, opts.cwd) : baseCwd;

  try {
    if (opts.subcommand === "init") {
      const { primaryRoot } = getRepoWorktrees(workDir);
      const target = path.join(primaryRoot, ".worktree-guard.json");
      if (fs.existsSync(target) && !opts.force) {
        err(`Config already exists: ${target} (pass --force to overwrite)\n`);
        return 2;
      }
      fs.writeFileSync(target, STARTER_CONFIG, "utf8");
      out(`Created ${target}\n`);
      return 0;
    }

    if (opts.subcommand === "rules") {
      const { primaryRoot } = getRepoWorktrees(workDir);
      const { config, configFile } = loadConfig(primaryRoot, opts.configPath);
      if (opts.format === "json") {
        const { RULES } = await import("./inspector.js");
        out(JSON.stringify({ configFile, rules: RULES, config }, null, 2) + "\n");
      } else {
        out(formatRulesList(config, configFile));
      }
      return 0;
    }

    if (opts.subcommand === "create") {
      const branch = opts.positional[0];
      if (!branch) {
        err("Usage: worktree-guard create <branch> [--base <ref>] [--path <dir>]\n");
        return 2;
      }
      const created = createWorktree(workDir, branch, {
        baseRef: opts.baseRef,
        targetPath: opts.targetPath,
      });
      if (opts.format === "json") {
        out(JSON.stringify(created, null, 2) + "\n");
      } else {
        const branchNote = created.createdBranch
          ? `new branch from ${created.baseRef}`
          : "existing branch";
        out(`Created worktree for "${created.branch}" (${branchNote}):\n  ${created.worktreePath}\n`);
      }
      return 0;
    }

    if (opts.subcommand === "clean") {
      const apply = opts.yes && !opts.dryRun;
      const plan = cleanWorktrees(workDir, {
        baseRef: opts.baseRef,
        configPath: opts.configPath,
        yes: apply,
        force: opts.force,
        includeUnmerged: opts.includeUnmerged,
        olderThanDays: opts.olderThanDays,
        deleteBranches: opts.deleteBranches,
        savePatchesDir: opts.savePatchesDir,
      });

      if (opts.format === "json") {
        out(JSON.stringify(plan, null, 2) + "\n");
      } else if (opts.format === "md") {
        out(formatCleanMarkdown(plan));
      } else {
        out(formatCleanHuman(plan));
      }

      return plan.errors.length > 0 ? 1 : 0;
    }

    const collisionsOnly = opts.subcommand === "collisions";
    const report = inspectWorktrees(workDir, {
      baseRef: opts.baseRef,
      configPath: opts.configPath,
      staleDays: opts.staleDays,
      strict: opts.strict,
      ignoreRules: opts.ignoreRules,
      ignoreFiles: opts.ignoreFiles,
      failOnCollision: opts.failOnCollision,
    });

    if (!(opts.quiet && report.status === "OK")) {
      if (opts.format === "json") {
        out(formatJsonReport(report));
      } else if (opts.format === "md") {
        out(formatMarkdownReport(report, { collisionsOnly }));
      } else {
        out(formatHumanReport(report, { collisionsOnly }));
      }
    }

    if (opts.subcommand === "check") {
      return report.status === "FAILED" ? 1 : 0;
    }

    if (opts.subcommand === "collisions") {
      const failCollisions = opts.failOnCollision ?? true;
      if (report.collisions.length > 0 && (failCollisions || opts.strict)) {
        return 1;
      }
      return 0;
    }

    return 0;
  } catch (e) {
    err(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
