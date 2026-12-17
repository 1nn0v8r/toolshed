// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_HARNESSES, discoverConfigs } from "./discovery.js";
import { formatSarifReport, formatTextReport } from "./format.js";
import { isInitHarness, runInit } from "./init.js";
import { parseJsonConfig, parseTomlConfig } from "./parsers.js";
import { auditConfigData } from "./rules.js";

/** @typedef {import("./discovery.js").HarnessId} HarnessId */
/** @typedef {import("./rules.js").Finding} Finding */
/** @typedef {import("./format.js").AuditReport} AuditReport */
/** @typedef {import("./format.js").ScannedFileSummary} ScannedFileSummary */

const PKG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(PKG_PATH, "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

const HELP_TEXT = `perm-guard v${VERSION}
Audit AI coding agent permissions, sandboxes, hooks, and MCP auto-approvals.

Usage:
  perm-guard [check] [paths...] [options]
  perm-guard init [--harness <name>] [--write] [--force]

Supported harnesses:
  claude    .claude/settings.json, .claude/settings.local.json
  cursor    .cursor/cli.json, .cursor/hooks.json, .cursor/mcp.json
  codex     .codex/config.toml
  gemini    .gemini/settings.json
  vscode    .vscode/settings.json, .vscode/mcp.json
  opencode  opencode.json, opencode.jsonc, .opencode/opencode.json
  mcp       .mcp.json

Options:
  --user                  Also audit user-level configs in home directory
  --harness <list>        Comma-separated harness filter (${ALL_HARNESSES.join(",")})
  --ignore-rule <id>      Suppress a rule ID (repeatable)
  --config <file>         Path to .perm-guard.json config file
  --strict                Treat warnings as errors (exit 1)
  --verbose               Include [INFO] findings in text output
  --json                  Output machine-readable JSON report
  --sarif                 Output SARIF 2.1.0 JSON report
  --write                 Write template file during \`init\` (prints to stdout otherwise)
  --force                 Overwrite existing file during \`init --write\`
  -h, --help              Show this help
  -v, --version           Show version

Exit codes:
  0  Pass (or warnings only without --strict)
  1  Audit failed (errors found, or warnings with --strict)
  2  Invalid CLI usage or config error
`;

/**
 * Load `.perm-guard.json` if present.
 * @param {string} cwd
 * @param {string | null} explicitPath
 * @returns {{ ok: true, ignoreRules: string[], harnesses: string[], strict: boolean, includeUser: boolean } | { ok: false, error: string }}
 */
function loadToolConfig(cwd, explicitPath) {
  const targetPath = explicitPath ? path.resolve(cwd, explicitPath) : path.join(cwd, ".perm-guard.json");
  if (!fs.existsSync(targetPath)) {
    if (explicitPath) {
      return { ok: false, error: `Config file not found: ${explicitPath}` };
    }
    return { ok: true, ignoreRules: [], harnesses: [], strict: false, includeUser: false };
  }
  const parsed = parseJsonConfig(fs.readFileSync(targetPath, "utf8"), false);
  if (!parsed.ok) {
    return { ok: false, error: `Invalid .perm-guard.json: ${parsed.error}` };
  }
  const cfg = parsed.data;
  return {
    ok: true,
    ignoreRules: Array.isArray(cfg.ignoreRules) ? cfg.ignoreRules.filter((x) => typeof x === "string") : [],
    harnesses: Array.isArray(cfg.harnesses) ? cfg.harnesses.filter((x) => typeof x === "string") : [],
    strict: cfg.strict === true,
    includeUser: cfg.includeUser === true,
  };
}

/**
 * @typedef {Object} ParsedOptions
 * @property {"check" | "init" | "help" | "version"} command
 * @property {string[]} paths
 * @property {boolean} user
 * @property {string[]} harnesses
 * @property {string[]} ignoreRules
 * @property {string | null} configPath
 * @property {boolean} strict
 * @property {boolean} verbose
 * @property {"text" | "json" | "sarif"} format
 * @property {string} initHarness
 * @property {boolean} write
 * @property {boolean} force
 */

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 * @returns {{ ok: true, opts: ParsedOptions } | { ok: false, error: string }}
 */
function parseArgs(argv) {
  /** @type {ParsedOptions} */
  const opts = {
    command: "check",
    paths: [],
    user: false,
    harnesses: [],
    ignoreRules: [],
    configPath: null,
    strict: false,
    verbose: false,
    format: "text",
    initHarness: "claude",
    write: false,
    force: false,
  };

  let idx = 0;
  if (argv[0] === "check" || argv[0] === "init") {
    opts.command = argv[0];
    idx = 1;
  }

  for (; idx < argv.length; idx++) {
    const arg = argv[idx];
    if (arg === "-h" || arg === "--help") {
      opts.command = "help";
      return { ok: true, opts };
    }
    if (arg === "-v" || arg === "--version") {
      opts.command = "version";
      return { ok: true, opts };
    }
    if (arg === "--user") {
      opts.user = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--verbose") {
      opts.verbose = true;
    } else if (arg === "--json") {
      opts.format = "json";
    } else if (arg === "--sarif") {
      opts.format = "sarif";
    } else if (arg === "--write") {
      opts.write = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--harness" && argv[idx + 1]) {
      const val = argv[++idx];
      if (opts.command === "init") opts.initHarness = val;
      else opts.harnesses.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--harness=")) {
      const val = arg.slice(10);
      if (opts.command === "init") opts.initHarness = val;
      else opts.harnesses.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--ignore-rule" && argv[idx + 1]) {
      opts.ignoreRules.push(argv[++idx]);
    } else if (arg.startsWith("--ignore-rule=")) {
      opts.ignoreRules.push(arg.slice(14));
    } else if (arg === "--config" && argv[idx + 1]) {
      opts.configPath = argv[++idx];
    } else if (arg.startsWith("--config=")) {
      opts.configPath = arg.slice(9);
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    } else {
      opts.paths.push(arg);
    }
  }

  return { ok: true, opts };
}

/**
 * Run perm-guard CLI.
 * @param {string[]} argv
 * @param {{ cwd: string, homeDir?: string, out: (s: string) => void, err: (s: string) => void, checkGitTracking?: boolean }} io
 * @returns {number}
 */
export function run(argv, io) {
  const parsedArgs = parseArgs(argv);
  if (!parsedArgs.ok) {
    io.err(`Error: ${parsedArgs.error}\nRun \`perm-guard --help\` for usage.\n`);
    return 2;
  }

  const { opts } = parsedArgs;
  if (opts.command === "help") {
    io.out(HELP_TEXT);
    return 0;
  }
  if (opts.command === "version") {
    io.out(`${VERSION}\n`);
    return 0;
  }

  if (opts.command === "init") {
    if (!isInitHarness(opts.initHarness)) {
      io.err(`Error: Unsupported init harness "${opts.initHarness}". Choose one of: claude, cursor, codex, gemini, vscode.\n`);
      return 2;
    }
    const res = runInit({
      harness: opts.initHarness,
      cwd: io.cwd,
      write: opts.write,
      force: opts.force,
    });
    if (!res.ok) {
      io.err(`Error: ${res.error}\n`);
      return 1;
    }
    if (res.written) {
      io.out(`Wrote hardened ${opts.initHarness} baseline to ${res.relPath}\n`);
    } else {
      io.out(res.content);
    }
    return 0;
  }

  const toolCfg = loadToolConfig(io.cwd, opts.configPath);
  if (!toolCfg.ok) {
    io.err(`Error: ${toolCfg.error}\n`);
    return 2;
  }

  const combinedHarnesses = opts.harnesses.length > 0 ? opts.harnesses : toolCfg.harnesses;
  /** @type {Set<HarnessId> | null} */
  let harnessFilter = null;
  if (combinedHarnesses.length > 0) {
    harnessFilter = new Set();
    for (const h of combinedHarnesses) {
      if (!ALL_HARNESSES.includes(/** @type {HarnessId} */ (h))) {
        io.err(`Error: Unknown harness "${h}". Supported: ${ALL_HARNESSES.join(", ")}\n`);
        return 2;
      }
      harnessFilter.add(/** @type {HarnessId} */ (h));
    }
  }

  const strict = opts.strict || toolCfg.strict;
  const includeUser = opts.user || toolCfg.includeUser;
  const ignoredRules = new Set([...toolCfg.ignoreRules, ...opts.ignoreRules]);

  const { targets, missingPaths } = discoverConfigs({
    cwd: io.cwd,
    paths: opts.paths,
    includeUser,
    homeDir: io.homeDir,
    harnesses: harnessFilter,
  });

  if (missingPaths.length > 0) {
    io.err(`Error: Could not find or classify path(s): ${missingPaths.join(", ")}\n`);
    return 2;
  }

  /** @type {Finding[]} */
  const allFindings = [];
  /** @type {ScannedFileSummary[]} */
  const fileSummaries = [];

  for (const target of targets) {
    const raw = fs.readFileSync(target.filePath, "utf8");
    const parsed =
      target.format === "toml"
        ? parseTomlConfig(raw)
        : parseJsonConfig(raw, target.format === "jsonc");

    /** @type {Finding[]} */
    let findings = [];
    if (!parsed.ok) {
      if (!ignoredRules.has("config.invalid-syntax")) {
        findings.push({
          ruleId: "config.invalid-syntax",
          severity: "error",
          harness: target.harness,
          file: target.displayPath,
          message: `Failed to parse ${target.format.toUpperCase()} configuration: ${parsed.error}`,
          remediation: "Fix the syntax error so AI harnesses do not silently ignore your guardrails.",
        });
      }
    } else {
      findings = auditConfigData(target, parsed.data, {
        ignoredRules,
        checkGitTracking: io.checkGitTracking !== false,
      });
    }

    const errors = findings.filter((f) => f.severity === "error").length;
    const warnings = findings.filter((f) => f.severity === "warn").length;
    const info = findings.filter((f) => f.severity === "info").length;
    /** @type {"PASS" | "WARN" | "FAIL"} */
    const status = errors > 0 || (strict && warnings > 0) ? "FAIL" : warnings > 0 ? "WARN" : "PASS";

    fileSummaries.push({
      harness: target.harness,
      scope: target.scope,
      file: target.displayPath,
      errors,
      warnings,
      info,
      status,
    });
    allFindings.push(...findings);
  }

  const totalErrors = fileSummaries.reduce((acc, f) => acc + f.errors, 0);
  const totalWarnings = fileSummaries.reduce((acc, f) => acc + f.warnings, 0);
  const totalInfo = fileSummaries.reduce((acc, f) => acc + f.info, 0);
  /** @type {"PASS" | "WARN" | "FAIL"} */
  const overallStatus =
    totalErrors > 0 || (strict && totalWarnings > 0) ? "FAIL" : totalWarnings > 0 ? "WARN" : "PASS";

  /** @type {AuditReport} */
  const report = {
    version: VERSION,
    files: fileSummaries,
    findings: allFindings,
    summary: {
      files: fileSummaries.length,
      errors: totalErrors,
      warnings: totalWarnings,
      info: totalInfo,
      status: overallStatus,
    },
  };

  if (opts.format === "json") {
    io.out(JSON.stringify(report, null, 2) + "\n");
  } else if (opts.format === "sarif") {
    io.out(formatSarifReport(report));
  } else {
    io.out(formatTextReport(report, opts.verbose));
  }

  return overallStatus === "FAIL" ? 1 : 0;
}
