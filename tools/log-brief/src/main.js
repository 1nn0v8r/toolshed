// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { analyzeLog } from "./analyze.js";
import { loadConfig } from "./config.js";
import { formatJson, formatMarkdown, formatQuietPass, formatText } from "./report.js";

export const HELP = `log-brief: distill sprawling build, CI, and crash logs into token-compact briefs

Usage:
  log-brief <file> [options]
  log-brief --file <file> [options]
  <command> 2>&1 | log-brief [options]
  log-brief [options] -- <command...>

Options:
  --file <path>           Read log from file ("-" for stdin)
  --stdin                 Read log from standard input
  --format <type>         Output format: text, md, json (default: text)
  --max-tokens <n>        Token budget for output (default: 1500, 0 = summary only)
  --context <n>           Context lines around primary failure (default: 3)
  --no-warnings           Exclude warning clusters
  --full-stacks           Do not collapse vendor/internal stack frames
  --no-redact             Disable automatic secret/token redaction
  --keep-timestamps       Preserve leading CI/logger timestamp prefixes
  --quiet-pass            Emit a 1-line summary when wrapped command exits 0
  --fail-on-error         Exit 1 if errors or failures are detected in log/stdin
  --ignore <regex>        Ignore matching lines (repeatable)
  -h, --help              Show this help
  -v, --version           Show the version

Config: .log-brief.json or "log-brief" key in package.json.
Exit codes: 0 success (or wrapped command exit code), 1 --fail-on-error triggered, 2 usage/IO error.
`;

/** @returns {string} */
function getVersion() {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return String(pkg.version);
}

export class UsageError extends Error {
  /** @param {string} msg */
  constructor(msg) {
    super(msg);
    this.name = "UsageError";
  }
}

/**
 * Read stdin completely as UTF-8.
 * @returns {Promise<string>}
 */
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

/**
 * Quote a single argument for cmd.exe when falling back to .cmd/.bat shims on Windows.
 * @param {string} arg
 * @returns {string}
 */
function quoteCmdArg(arg) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Run an external command, capturing combined stdout + stderr and exit code.
 * Spawns directly without shell concatenation; on Windows falls back to cmd.exe for .cmd/.bat shims.
 * @param {string[]} cmdArgs
 * @param {string} cwd
 * @returns {Promise<{ output: string, exitCode: number }>}
 */
function runWrappedCommand(cmdArgs, cwd) {
  const [cmd, ...args] = cmdArgs;

  /**
   * @param {string} bin
   * @param {string[]} binArgs
   * @returns {Promise<{ output: string, exitCode: number }>}
   */
  const execOnce = (bin, binArgs) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, binArgs, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        output += d;
      });
      child.stderr.on("data", (d) => {
        output += d;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ output, exitCode: typeof code === "number" ? code : 1 });
      });
    });

  return execOnce(cmd, args).catch((err) => {
    if (
      process.platform === "win32" &&
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err.code === "ENOENT" || err.code === "EINVAL")
    ) {
      const comspec = process.env.ComSpec || "cmd.exe";
      const line = [cmd, ...args].map(quoteCmdArg).join(" ");
      return execOnce(comspec, ["/d", "/s", "/c", line]);
    }
    throw err;
  });
}

/**
 * Run log-brief CLI logic.
 * @param {string[]} argv
 * @param {{
 *   stdout?: (s: string) => void,
 *   err?: (s: string) => void,
 *   stdinText?: string,
 *   cwd?: string,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s));
  const stderr = io.err ?? ((s) => process.stderr.write(s));
  const cwd = io.cwd ?? process.cwd();

  try {
    return await runInner(argv, cwd, io.stdinText, stdout);
  } catch (err) {
    if (err instanceof UsageError) {
      stderr(`${err.message}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`log-brief error: ${msg}\n`);
    return 2;
  }
}

/**
 * @param {string[]} argv
 * @param {string} cwd
 * @param {string | undefined} stdinText
 * @param {(s: string) => void} stdout
 * @returns {Promise<number>}
 */
async function runInner(argv, cwd, stdinText, stdout) {
  const dashIdx = argv.indexOf("--");
  const flagArgv = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
  const cmdArgv = dashIdx === -1 ? [] : argv.slice(dashIdx + 1);

  let parsed;
  try {
    parsed = parseArgs({
      args: flagArgv,
      allowPositionals: true,
      options: {
        file: { type: "string" },
        stdin: { type: "boolean", default: false },
        format: { type: "string" },
        "max-tokens": { type: "string" },
        context: { type: "string" },
        "no-warnings": { type: "boolean", default: false },
        "full-stacks": { type: "boolean", default: false },
        "no-redact": { type: "boolean", default: false },
        "keep-timestamps": { type: "boolean", default: false },
        "quiet-pass": { type: "boolean", default: false },
        "fail-on-error": { type: "boolean", default: false },
        ignore: { type: "string", multiple: true },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }

  const values = parsed.values;
  if (values.help) {
    stdout(HELP);
    return 0;
  }
  if (values.version) {
    stdout(`${getVersion()}\n`);
    return 0;
  }

  const cfg = loadConfig(cwd);
  const format = values.format ?? "text";
  if (format !== "text" && format !== "md" && format !== "json") {
    throw new UsageError(`Invalid --format "${format}". Expected text, md, or json.`);
  }

  let maxTokens = cfg.maxTokens;
  if (values["max-tokens"] !== undefined) {
    const n = Number(values["max-tokens"]);
    if (!Number.isInteger(n) || n < 0) {
      throw new UsageError(`Invalid --max-tokens "${values["max-tokens"]}". Expected a non-negative integer.`);
    }
    maxTokens = n;
  }

  let contextLines = cfg.contextLines;
  if (values.context !== undefined) {
    const n = Number(values.context);
    if (!Number.isInteger(n) || n < 0) {
      throw new UsageError(`Invalid --context "${values.context}". Expected a non-negative integer.`);
    }
    contextLines = n;
  }

  const includeWarnings = values["no-warnings"] ? false : cfg.includeWarnings;
  const foldVendor = values["full-stacks"] ? false : cfg.foldVendor;
  const redact = values["no-redact"] ? false : cfg.redact;
  const stripTimestamps = values["keep-timestamps"] ? false : cfg.stripTimestamps;
  const quietPass = values["quiet-pass"] ? true : cfg.quietPass;
  const ignorePatterns = [...cfg.ignorePatterns, ...(values.ignore ?? [])];

  let raw = "";
  /** @type {number | null} */
  let wrappedExit = null;
  let sourceLabel = "stdin";

  if (cmdArgv.length > 0) {
    sourceLabel = cmdArgv.join(" ");
    const res = await runWrappedCommand(cmdArgv, cwd);
    raw = res.output;
    wrappedExit = res.exitCode;
  } else if (values.file && values.file !== "-") {
    const target = path.resolve(cwd, values.file);
    if (!fs.existsSync(target)) {
      throw new UsageError(`Log file not found: ${target}`);
    }
    raw = fs.readFileSync(target, "utf8");
    sourceLabel = path.relative(cwd, target) || path.basename(target);
  } else if (parsed.positionals.length > 0 && parsed.positionals[0] !== "-") {
    const target = path.resolve(cwd, parsed.positionals[0]);
    if (!fs.existsSync(target)) {
      throw new UsageError(`Log file not found: ${target}`);
    }
    raw = fs.readFileSync(target, "utf8");
    sourceLabel = path.relative(cwd, target) || path.basename(target);
  } else if (values.stdin || values.file === "-" || parsed.positionals[0] === "-" || stdinText !== undefined || !process.stdin.isTTY) {
    raw = stdinText !== undefined ? stdinText : await readStdin();
  } else {
    throw new UsageError("No input provided. Pass a log file path, pipe via stdin, or use `-- <command>`. Run `log-brief --help` for usage.");
  }

  const analysis = analyzeLog(raw, {
    redact,
    stripTimestamps,
    foldVendor,
    includeWarnings,
    contextLines,
    ignorePatterns,
    exitCode: wrappedExit,
  });

  if (quietPass && wrappedExit === 0 && !analysis.hasFailures) {
    if (format === "json") {
      stdout(formatJson(analysis, { maxTokens, includeWarnings, sourceLabel }));
    } else {
      stdout(formatQuietPass(analysis, { sourceLabel }));
    }
    return 0;
  }

  if (format === "json") {
    stdout(formatJson(analysis, { maxTokens, includeWarnings, sourceLabel }));
  } else if (format === "md") {
    stdout(formatMarkdown(analysis, { maxTokens, includeWarnings, sourceLabel }));
  } else {
    stdout(formatText(analysis, { maxTokens, includeWarnings, sourceLabel }));
  }

  if (wrappedExit !== null) return wrappedExit;
  if (values["fail-on-error"] && analysis.hasFailures) return 1;
  return 0;
}
