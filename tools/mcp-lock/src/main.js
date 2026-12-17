// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LOCKFILE_NAME,
  detectUnpinnedPackage,
  discoverMcpConfig,
  normalizeCapabilityPayload,
  parseMcpConfig,
} from "./config.js";
import { formatStatusReport, formatTextReport, summarizeFindings } from "./format.js";
import {
  LOCKFILE_VERSION,
  buildLockedConfig,
  buildLockedServer,
  diffLockedServer,
  readLockfile,
  writeLockfile,
} from "./lockfile.js";
import { inspectStdioServer } from "./mcp-client.js";

const COMMANDS = new Set(["check", "verify", "init", "update", "diff", "status"]);
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * @typedef {import("./config.js").ServerSpec} ServerSpec
 * @typedef {import("./lockfile.js").Finding} Finding
 * @typedef {import("./lockfile.js").Lockfile} Lockfile
 * @typedef {import("./lockfile.js").LockedServer} LockedServer
 * @typedef {import("./format.js").LockReport} LockReport
 * @typedef {import("./format.js").ServerReportRow} ServerReportRow
 * @typedef {{
 *   cwd?: string,
 *   out?: (s: string) => void,
 *   err?: (s: string) => void,
 *   stdinText?: string,
 * }} RunContext
 */

/**
 * @returns {string}
 */
function readToolVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

/**
 * @returns {string}
 */
export function getHelpText() {
  return `mcp-lock v${readToolVersion()} - Lock MCP server tools, descriptions, schemas, and annotations in .mcp-lock.json

Usage:
  mcp-lock [command] [dir] [options]
  mcp-lock [command] -- <command> [args...]

Commands:
  check [dir]         Verify servers against .mcp-lock.json (default; alias: verify)
  init [dir]          Inspect servers and create .mcp-lock.json
  update [dir]        Refresh .mcp-lock.json (use --server to update one server)
  diff [dir]          Show semantic diff between current servers and .mcp-lock.json
  status [dir]        Summarize .mcp-lock.json and check coverage against MCP config

Options:
  --config <file>           Path to MCP config (.mcp.json, .cursor/mcp.json, .vscode/mcp.json)
  --lockfile <file>         Path to lockfile (default: <dir>/.mcp-lock.json)
  --server <name>           Filter to specific server name(s) (repeatable or comma-separated)
  --from-json <file>        Read saved tools/list JSON payload (or "-" for stdin)
  --timeout <ms>            Per-server stdio handshake timeout (default: ${DEFAULT_TIMEOUT_MS})
  --static, --no-connect    Verify config command/args/url against lockfile without spawning servers
  --allow-added             Downgrade newly added tools/prompts/resources/servers to warnings
  --allow-version-change    Downgrade serverInfo.version changes to info
  --strict                  Treat warnings as errors (exit 1)
  --force                   Overwrite existing .mcp-lock.json on init
  --dry-run                 Preview init/update without writing .mcp-lock.json
  --verbose                 Show [INFO] findings
  --json                    Output machine-readable JSON
  -h, --help                Show this help
  -v, --version             Show version
`;
}

/**
 * Parse CLI arguments into structured options.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const dashDashIdx = argv.indexOf("--");
  const head = dashDashIdx === -1 ? argv : argv.slice(0, dashDashIdx);
  const directCmdArgs = dashDashIdx === -1 ? null : argv.slice(dashDashIdx + 1);

  /** @type {{
   *   command: string,
   *   targetDir: string | null,
   *   configPath: string | null,
   *   lockfilePath: string | null,
   *   fromJson: string | null,
   *   servers: string[],
   *   timeoutMs: number,
   *   staticOnly: boolean,
   *   allowAdded: boolean,
   *   allowVersionChange: boolean,
   *   strict: boolean,
   *   force: boolean,
   *   dryRun: boolean,
   *   verbose: boolean,
   *   json: boolean,
   *   help: boolean,
   *   version: boolean,
   *   directCommand: string[] | null,
   * }} */
  const opts = {
    command: "check",
    targetDir: null,
    configPath: null,
    lockfilePath: null,
    fromJson: null,
    servers: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    staticOnly: false,
    allowAdded: false,
    allowVersionChange: false,
    strict: false,
    force: false,
    dryRun: false,
    verbose: false,
    json: false,
    help: false,
    version: false,
    directCommand: directCmdArgs && directCmdArgs.length > 0 ? directCmdArgs : null,
  };

  if (dashDashIdx !== -1 && (!directCmdArgs || directCmdArgs.length === 0)) {
    throw new UsageError('Expected a command after "--", e.g. mcp-lock init -- node server.js');
  }

  let commandSet = false;
  for (let i = 0; i < head.length; i++) {
    const arg = head[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-v" || arg === "--version") {
      opts.version = true;
    } else if (arg === "--static" || arg === "--no-connect") {
      opts.staticOnly = true;
    } else if (arg === "--allow-added") {
      opts.allowAdded = true;
    } else if (arg === "--allow-version-change") {
      opts.allowVersionChange = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--verbose") {
      opts.verbose = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--config" || arg.startsWith("--config=")) {
      opts.configPath = readOptionValue(arg, head, () => ++i, "--config");
    } else if (arg === "--lockfile" || arg.startsWith("--lockfile=")) {
      opts.lockfilePath = readOptionValue(arg, head, () => ++i, "--lockfile");
    } else if (arg === "--from-json" || arg.startsWith("--from-json=")) {
      opts.fromJson = readOptionValue(arg, head, () => ++i, "--from-json");
    } else if (arg === "--server" || arg.startsWith("--server=")) {
      const val = readOptionValue(arg, head, () => ++i, "--server");
      for (const s of val.split(",")) {
        const trimmed = s.trim();
        if (trimmed) opts.servers.push(trimmed);
      }
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const raw = readOptionValue(arg, head, () => ++i, "--timeout");
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new UsageError(`Invalid --timeout value "${raw}": expected positive milliseconds`);
      }
      opts.timeoutMs = n;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`Unknown option "${arg}". Run with --help for usage.`);
    } else if (!commandSet && COMMANDS.has(arg)) {
      opts.command = arg === "verify" ? "check" : arg;
      commandSet = true;
    } else if (opts.targetDir === null) {
      opts.targetDir = arg;
      commandSet = true;
    } else {
      throw new UsageError(`Unexpected positional argument "${arg}". Run with --help for usage.`);
    }
  }

  return opts;
}

/**
 * @param {string} arg
 * @param {string[]} list
 * @param {() => number} nextIdx
 * @param {string} flag
 * @returns {string}
 */
function readOptionValue(arg, list, nextIdx, flag) {
  const eq = arg.indexOf("=");
  if (eq !== -1) return arg.slice(eq + 1);
  const idx = nextIdx();
  if (idx >= list.length) {
    throw new UsageError(`Option "${flag}" requires a value`);
  }
  return list[idx];
}

/**
 * Read stdin completely as UTF-8.
 * @returns {Promise<string>}
 */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Resolve input servers and labels for the requested run.
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {string} cwd
 * @param {string | undefined} stdinText
 */
async function resolveTargetSpecs(opts, cwd, stdinText) {
  const baseDir = opts.targetDir ? path.resolve(cwd, opts.targetDir) : cwd;
  const lockfilePath = opts.lockfilePath
    ? path.resolve(cwd, opts.lockfilePath)
    : path.join(baseDir, DEFAULT_LOCKFILE_NAME);

  if (opts.fromJson !== null) {
    const raw =
      opts.fromJson === "-"
        ? (stdinText ?? (await readStdin()))
        : fs.readFileSync(path.resolve(cwd, opts.fromJson), "utf8");
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new UsageError(`Invalid JSON from "${opts.fromJson}": ${/** @type {Error} */ (err).message}`);
    }
    const normalized = normalizeCapabilityPayload(parsed);
    const serverName = opts.servers[0] ?? "default";
    /** @type {ServerSpec} */
    const spec = {
      name: serverName,
      transport: "json",
      envKeys: [],
      disabled: false,
    };
    return {
      baseDir,
      lockfilePath,
      sourceLabel: opts.fromJson === "-" ? "stdin (json)" : opts.fromJson,
      specs: [spec],
      jsonInspectMap: new Map([[serverName, normalized]]),
    };
  }

  if (opts.directCommand) {
    const [cmd, ...cmdArgs] = opts.directCommand;
    const serverName = opts.servers[0] ?? path.basename(cmd);
    /** @type {ServerSpec} */
    const spec = {
      name: serverName,
      transport: "stdio",
      command: cmd,
      args: cmdArgs,
      envKeys: [],
      cwd: baseDir,
      disabled: false,
    };
    return {
      baseDir,
      lockfilePath,
      sourceLabel: `${cmd}${cmdArgs.length ? ` ${cmdArgs.join(" ")}` : ""}`,
      specs: [spec],
      jsonInspectMap: null,
    };
  }

  let configPath = opts.configPath ? path.resolve(cwd, opts.configPath) : discoverMcpConfig(baseDir);
  if (!configPath) {
    if (opts.command === "status") {
      return {
        baseDir,
        lockfilePath,
        sourceLabel: null,
        specs: /** @type {ServerSpec[]} */ ([]),
        jsonInspectMap: null,
      };
    }
    throw new UsageError(
      `No MCP config found in "${baseDir}". Pass --config <file>, --from-json <file>, or -- <command> [args...].`,
    );
  }
  if (!fs.existsSync(configPath)) {
    throw new UsageError(`MCP config not found: "${configPath}"`);
  }

  let specs = parseMcpConfig(configPath).filter((s) => !s.disabled);
  if (opts.servers.length > 0) {
    const wanted = new Set(opts.servers);
    specs = specs.filter((s) => wanted.has(s.name));
  }

  return {
    baseDir,
    lockfilePath,
    sourceLabel: path.relative(cwd, configPath) || path.basename(configPath),
    specs,
    jsonInspectMap: null,
  };
}

/**
 * Inspect a single ServerSpec (live stdio, pre-parsed JSON, or static-only).
 * @param {ServerSpec} spec
 * @param {{
 *   baseDir: string,
 *   timeoutMs: number,
 *   staticOnly: boolean,
 *   jsonInspectMap: Map<string, ReturnType<typeof normalizeCapabilityPayload>> | null,
 * }} ctx
 * @returns {Promise<{ locked: LockedServer, skipped?: string }>}
 */
async function collectServerSnapshot(spec, ctx) {
  if (ctx.jsonInspectMap?.has(spec.name)) {
    const payload = ctx.jsonInspectMap.get(spec.name);
    return { locked: buildLockedServer(spec, payload) };
  }
  if (ctx.staticOnly) {
    return {
      locked: {
        config: buildLockedConfig(spec),
        serverInfo: {},
        capabilitiesSha256: "",
        snapshotSha256: "",
        tools: {},
        prompts: {},
        resources: {},
      },
      skipped: "static-only mode",
    };
  }
  if (spec.transport === "remote" || !spec.command) {
    return {
      locked: buildLockedServer(spec),
      skipped: "remote server (use --from-json to lock tool schemas)",
    };
  }

  const inspected = await inspectStdioServer({
    command: spec.command,
    args: spec.args,
    env: spec.env,
    cwd: spec.cwd ? path.resolve(ctx.baseDir, spec.cwd) : ctx.baseDir,
    timeoutMs: ctx.timeoutMs,
  });
  return { locked: buildLockedServer(spec, inspected) };
}

/**
 * Execute `mcp-lock` CLI logic.
 * @param {string[]} argv
 * @param {RunContext} [ctx]
 * @returns {Promise<number>}
 */
export async function run(argv, ctx = {}) {
  const cwd = ctx.cwd ?? process.cwd();
  const out = ctx.out ?? ((s) => process.stdout.write(s));
  const errOut = ctx.err ?? ((s) => process.stderr.write(s));

  /** @type {ReturnType<typeof parseArgs>} */
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    errOut(`${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  if (opts.help) {
    out(getHelpText());
    return 0;
  }
  if (opts.version) {
    out(`${readToolVersion()}\n`);
    return 0;
  }

  /** @type {Awaited<ReturnType<typeof resolveTargetSpecs>>} */
  let target;
  try {
    target = await resolveTargetSpecs(opts, cwd, ctx.stdinText);
  } catch (err) {
    errOut(`${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  if (opts.command === "status") {
    return runStatus(target, opts, out, errOut);
  }
  if (opts.command === "init" || opts.command === "update") {
    return runWriteLockfile(target, opts, cwd, out, errOut);
  }
  return runVerifyOrDiff(target, opts, cwd, out, errOut);
}

/**
 * @param {Awaited<ReturnType<typeof resolveTargetSpecs>>} target
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {(s: string) => void} out
 * @param {(s: string) => void} errOut
 * @returns {number}
 */
function runStatus(target, opts, out, errOut) {
  if (!fs.existsSync(target.lockfilePath)) {
    errOut(`Lockfile not found: "${target.lockfilePath}". Run \`mcp-lock init\` to create it.\n`);
    return 2;
  }
  /** @type {Lockfile} */
  let lockfile;
  try {
    lockfile = readLockfile(target.lockfilePath);
  } catch (err) {
    errOut(`${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  /** @type {Finding[]} */
  const findings = [];
  const configNames = target.specs.map((s) => s.name);
  if (target.sourceLabel) {
    const lockedSet = new Set(Object.keys(lockfile.servers));
    const configSet = new Set(configNames);
    for (const spec of target.specs) {
      if (!lockedSet.has(spec.name)) {
        findings.push({
          ruleId: "server.unlocked",
          severity: "warn",
          server: spec.name,
          message: `Configured server "${spec.name}" is not present in lockfile`,
        });
      }
      const unpinned = detectUnpinnedPackage(spec.command, spec.args);
      if (unpinned) {
        findings.push({
          ruleId: "config.unpinned-package",
          severity: "warn",
          server: spec.name,
          message: unpinned,
        });
      }
    }
    for (const lockedName of lockedSet) {
      if (!configSet.has(lockedName)) {
        findings.push({
          ruleId: "server.stale",
          severity: "info",
          server: lockedName,
          message: `Locked server "${lockedName}" is no longer in active config`,
        });
      }
    }
  }

  const summary = summarizeFindings(findings);
  const ok = summary.errors === 0 && (!opts.strict || summary.warnings === 0);

  if (opts.json) {
    out(
      `${JSON.stringify(
        {
          command: "status",
          lockfilePath: target.lockfilePath,
          configLabel: target.sourceLabel,
          lockfile,
          findings,
          summary,
          ok,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    out(
      formatStatusReport({
        lockfilePath: target.lockfilePath,
        lockfile,
        configLabel: target.sourceLabel,
        configServers: configNames,
        findings,
      }),
    );
  }
  return ok ? 0 : 1;
}

/**
 * @param {Awaited<ReturnType<typeof resolveTargetSpecs>>} target
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {string} cwd
 * @param {(s: string) => void} out
 * @param {(s: string) => void} errOut
 * @returns {Promise<number>}
 */
async function runWriteLockfile(target, opts, cwd, out, errOut) {
  const exists = fs.existsSync(target.lockfilePath);
  if (opts.command === "init" && exists && !opts.force) {
    errOut(`Lockfile already exists at "${target.lockfilePath}". Pass --force to overwrite or use \`mcp-lock update\`.\n`);
    return 2;
  }

  /** @type {Record<string, LockedServer>} */
  const nextServers = {};
  if (opts.command === "update" && exists) {
    try {
      const existing = readLockfile(target.lockfilePath);
      if (opts.servers.length > 0 || opts.fromJson !== null || opts.directCommand !== null) {
        Object.assign(nextServers, existing.servers);
      }
    } catch (err) {
      errOut(`${/** @type {Error} */ (err).message}\n`);
      return 2;
    }
  }

  /** @type {ServerReportRow[]} */
  const rows = [];
  /** @type {Finding[]} */
  const findings = [];

  for (const spec of target.specs) {
    const unpinned = detectUnpinnedPackage(spec.command, spec.args);
    if (unpinned) {
      findings.push({
        ruleId: "config.unpinned-package",
        severity: "warn",
        server: spec.name,
        message: unpinned,
      });
    }

    try {
      const { locked, skipped } = await collectServerSnapshot(spec, {
        baseDir: target.baseDir,
        timeoutMs: opts.timeoutMs,
        staticOnly: opts.staticOnly,
        jsonInspectMap: target.jsonInspectMap,
      });
      nextServers[spec.name] = locked;
      if (skipped) {
        findings.push({
          ruleId: "server.remote-skipped",
          severity: "info",
          server: spec.name,
          message: `Locked launch config only: ${skipped}`,
        });
      }
      rows.push({
        name: spec.name,
        transport: spec.transport,
        status: skipped ? "skipped" : "locked",
        tools: Object.keys(locked.tools).length,
        prompts: Object.keys(locked.prompts).length,
        resources: Object.keys(locked.resources).length,
        snapshotSha256: locked.snapshotSha256 || undefined,
      });
    } catch (err) {
      const msg = /** @type {Error} */ (err).message;
      findings.push({
        ruleId: "server.connect-failed",
        severity: "error",
        server: spec.name,
        message: msg,
      });
      rows.push({
        name: spec.name,
        transport: spec.transport,
        status: "failed",
        tools: 0,
        prompts: 0,
        resources: 0,
        error: msg,
      });
    }
  }

  const summary = summarizeFindings(findings);
  const ok = summary.errors === 0 && (!opts.strict || summary.warnings === 0);

  /** @type {Lockfile} */
  const lockfile = {
    lockfileVersion: LOCKFILE_VERSION,
    generatedAt: new Date().toISOString(),
    servers: nextServers,
  };

  if (ok && !opts.dryRun) {
    writeLockfile(target.lockfilePath, lockfile);
  }

  /** @type {LockReport} */
  const report = {
    command: opts.command,
    sourceLabel: target.sourceLabel ?? "-",
    lockfilePath: path.relative(cwd, target.lockfilePath) || path.basename(target.lockfilePath),
    servers: rows,
    findings,
    summary,
    ok,
    dryRun: opts.dryRun,
  };

  if (opts.json) {
    out(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    out(formatTextReport(report, { verbose: opts.verbose }));
  }

  return ok ? 0 : 1;
}

/**
 * @param {Awaited<ReturnType<typeof resolveTargetSpecs>>} target
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {string} cwd
 * @param {(s: string) => void} out
 * @param {(s: string) => void} errOut
 * @returns {Promise<number>}
 */
async function runVerifyOrDiff(target, opts, cwd, out, errOut) {
  if (!fs.existsSync(target.lockfilePath)) {
    errOut(`Lockfile not found: "${target.lockfilePath}". Run \`mcp-lock init\` to create it.\n`);
    return 2;
  }

  /** @type {Lockfile} */
  let lockfile;
  try {
    lockfile = readLockfile(target.lockfilePath);
  } catch (err) {
    errOut(`${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  /** @type {ServerReportRow[]} */
  const rows = [];
  /** @type {Finding[]} */
  const findings = [];
  const seenServers = new Set();

  for (const spec of target.specs) {
    seenServers.add(spec.name);
    const expected = lockfile.servers[spec.name];

    if (!expected) {
      findings.push({
        ruleId: "server.added",
        severity: opts.allowAdded ? "warn" : "error",
        server: spec.name,
        message: `Server "${spec.name}" is not present in .mcp-lock.json`,
      });
      rows.push({
        name: spec.name,
        transport: spec.transport,
        status: "added",
        tools: 0,
        prompts: 0,
        resources: 0,
      });
      continue;
    }

    try {
      const { locked: actual, skipped } = await collectServerSnapshot(spec, {
        baseDir: target.baseDir,
        timeoutMs: opts.timeoutMs,
        staticOnly: opts.staticOnly,
        jsonInspectMap: target.jsonInspectMap,
      });

      const isRemote = spec.transport === "remote" && !target.jsonInspectMap?.has(spec.name);
      const serverFindings = diffLockedServer(spec.name, expected, actual, {
        allowAdded: opts.allowAdded,
        allowVersionChange: opts.allowVersionChange,
        staticOnly: opts.staticOnly || isRemote,
      });

      if (skipped) {
        serverFindings.push({
          ruleId: "server.remote-skipped",
          severity: "info",
          server: spec.name,
          message: `Verified launch config only: ${skipped}`,
        });
      }

      findings.push(...serverFindings);
      const hasDrift = serverFindings.some((f) => f.severity === "error");
      rows.push({
        name: spec.name,
        transport: spec.transport,
        status: hasDrift ? "drifted" : opts.staticOnly ? "static-ok" : skipped ? "skipped" : "verified",
        tools: Object.keys(actual.tools).length,
        prompts: Object.keys(actual.prompts).length,
        resources: Object.keys(actual.resources).length,
        snapshotSha256: (actual.snapshotSha256 || expected.snapshotSha256) || undefined,
      });
    } catch (err) {
      const msg = /** @type {Error} */ (err).message;
      findings.push({
        ruleId: "server.connect-failed",
        severity: "error",
        server: spec.name,
        message: msg,
      });
      rows.push({
        name: spec.name,
        transport: spec.transport,
        status: "failed",
        tools: 0,
        prompts: 0,
        resources: 0,
        error: msg,
      });
    }
  }

  // Check for servers present in lockfile that disappeared from config (unless scoped via --server/--from-json/--)
  if (opts.servers.length === 0 && opts.fromJson === null && opts.directCommand === null) {
    for (const lockedName of Object.keys(lockfile.servers).sort()) {
      if (!seenServers.has(lockedName)) {
        const expected = lockfile.servers[lockedName];
        findings.push({
          ruleId: "server.removed",
          severity: "error",
          server: lockedName,
          message: `Locked server "${lockedName}" is missing from active MCP config`,
        });
        rows.push({
          name: lockedName,
          transport: expected.config.transport,
          status: "removed",
          tools: Object.keys(expected.tools ?? {}).length,
          prompts: Object.keys(expected.prompts ?? {}).length,
          resources: Object.keys(expected.resources ?? {}).length,
          snapshotSha256: expected.snapshotSha256 || undefined,
        });
      }
    }
  }

  const summary = summarizeFindings(findings);
  const hasAnyDiff = findings.some((f) => f.severity === "error" || (opts.command === "diff" && f.severity === "warn"));
  const ok = !hasAnyDiff && summary.errors === 0 && (!opts.strict || summary.warnings === 0);

  /** @type {LockReport} */
  const report = {
    command: opts.command,
    sourceLabel: target.sourceLabel ?? "-",
    lockfilePath: path.relative(cwd, target.lockfilePath) || path.basename(target.lockfilePath),
    servers: rows,
    findings,
    summary,
    ok,
  };

  if (opts.json) {
    out(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    out(formatTextReport(report, { verbose: opts.verbose }));
  }

  return ok ? 0 : 1;
}

class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}
