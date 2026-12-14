// @ts-check
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildStarterSuite,
  DEFAULT_PROTOCOL_VERSION,
  DEFAULT_TIMEOUT_MS,
  discoverMcpConfig,
  discoverSuiteFile,
  loadMcpConfigServers,
  loadSuiteFile,
  parseCallExpression,
  parseHeader,
  parseKeyValue,
  UsageError,
} from "./config.js";
import { formatHumanReport, formatMarkdownReport, formatRulesList } from "./format.js";
import { buildReport, probeServer } from "./validator.js";

/**
 * @typedef {import('./config.js').ServerSpec} ServerSpec
 * @typedef {import('./config.js').SmokeCheckSpec} SmokeCheckSpec
 * @typedef {import('./config.js').ProbeSuiteConfig} ProbeSuiteConfig
 */

const HELP_TEXT = `mcp-probe - Test MCP servers for stdio wire pollution, protocol/schema bugs, and smoke checks

Usage:
  mcp-probe [options] -- <command> [args...]
  mcp-probe --url <http-url> [options]
  mcp-probe [--suite <file>] [options]
  mcp-probe --config <mcp-json> [--server <name>] [options]
  mcp-probe init [--force]

Options:
  --suite <file>             Path to mcp-probe.json suite file
  --config <file>            Path to .mcp.json / .cursor/mcp.json / .vscode/mcp.json
  --server <name>            Server name from --config to probe (repeatable)
  --url <url>                Streamable HTTP MCP endpoint URL
  --header <name: value>     HTTP header for --url requests (repeatable)
  --env <KEY=VALUE>          Extra env var for stdio server (repeatable)
  --cwd <dir>                Working directory for stdio server
  --call <tool[=json]>       Invoke a tool as a smoke check (repeatable)
  --read-resource <uri>      Read a resource URI as a smoke check (repeatable)
  --get-prompt <name[=json]> Fetch a prompt as a smoke check (repeatable)
  --expect-text <str>        Assert last CLI check output includes <str>
  --expect-regex <pattern>   Assert last CLI check output matches regex
  --expect-json <json>       Assert last CLI check JSON contains subset
  --expect-error             Assert last CLI check returns an error
  --max-ms <n>               Assert last CLI check finishes within <n> ms
  --expect-tool <name>       Require tool <name> in tools/list (repeatable)
  --timeout <ms>             Per-request timeout in ms (default: 8000)
  --max-handshake-ms <ms>    Fail if initialize handshake exceeds <ms>
  --protocol-version <ver>   MCP protocolVersion to advertise (default: 2025-06-18)
  --ignore-rule <id>         Suppress a lint rule ID (repeatable)
  --no-negative              Skip unknown JSON-RPC method (-32601) probe
  --probe-unknown-tool       Verify tools/call with unknown tool returns an error
  --strict                   Treat warnings as errors (exit 1)
  --rules                    List all built-in probe rules and exit
  --quiet                    Show only errors in text output
  --verbose                  Include info-level findings in text output
  --json                     Print full report as JSON
  --md                       Print report as Markdown
  -h, --help                 Show this help message
  -v, --version              Show version
`;

/**
 * Read package.json version.
 * @returns {string}
 */
function readVersion() {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

/**
 * Parse CLI arguments into structured options.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const dashDash = argv.indexOf("--");
  const flagArgs = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const directCommand = dashDash === -1 ? [] : argv.slice(dashDash + 1);

  /** @type {{
   *   help: boolean,
   *   version: boolean,
   *   rules: boolean,
   *   subcommand: "probe" | "init",
   *   force: boolean,
   *   suite?: string,
   *   config?: string,
   *   servers: string[],
   *   url?: string,
   *   headers: Record<string, string>,
   *   env: Record<string, string>,
   *   cwd?: string,
   *   checks: SmokeCheckSpec[],
   *   expectTools: string[],
   *   timeoutMs?: number,
   *   maxHandshakeMs?: number,
   *   protocolVersion?: string,
   *   ignoreRules: string[],
   *   noNegative: boolean,
   *   probeUnknownTool: boolean,
   *   strict: boolean,
   *   quiet: boolean,
   *   verbose: boolean,
   *   format: "text" | "json" | "md",
   *   directCommand: string[],
   * }} */
  const parsed = {
    help: false,
    version: false,
    rules: false,
    subcommand: "probe",
    force: false,
    servers: [],
    headers: {},
    env: {},
    checks: [],
    expectTools: [],
    ignoreRules: [],
    noNegative: false,
    probeUnknownTool: false,
    strict: false,
    quiet: false,
    verbose: false,
    format: "text",
    directCommand,
  };

  /** @param {string} flag @param {string | undefined} val */
  const requireStr = (flag, val) => {
    if (val === undefined) throw new UsageError(`Option ${flag} requires a value`);
    return val;
  };

  /** @param {string} flag @param {string | undefined} val */
  const requirePosInt = (flag, val) => {
    const s = requireStr(flag, val);
    if (!/^\d+$/.test(s) || Number.parseInt(s, 10) <= 0) {
      throw new UsageError(`Option ${flag} expects a positive integer, got "${s}"`);
    }
    return Number.parseInt(s, 10);
  };

  /** @param {string} flag */
  const requireLastCheck = (flag) => {
    const last = parsed.checks[parsed.checks.length - 1];
    if (!last) {
      throw new UsageError(`${flag} must follow --call, --read-resource, or --get-prompt`);
    }
    return last;
  };

  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "-v" || arg === "--version") {
      parsed.version = true;
    } else if (arg === "--rules") {
      parsed.rules = true;
    } else if (arg === "init" && i === 0) {
      parsed.subcommand = "init";
    } else if (arg === "check" && i === 0) {
      parsed.subcommand = "probe";
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--suite") {
      parsed.suite = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--suite=")) {
      parsed.suite = arg.slice(8);
    } else if (arg === "--config") {
      parsed.config = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--config=")) {
      parsed.config = arg.slice(9);
    } else if (arg === "--server") {
      parsed.servers.push(requireStr(arg, flagArgs[++i]));
    } else if (arg.startsWith("--server=")) {
      parsed.servers.push(arg.slice(9));
    } else if (arg === "--url") {
      parsed.url = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--url=")) {
      parsed.url = arg.slice(6);
    } else if (arg === "--header") {
      const h = parseHeader(requireStr(arg, flagArgs[++i]));
      parsed.headers[h.name] = h.value;
    } else if (arg.startsWith("--header=")) {
      const h = parseHeader(arg.slice(9));
      parsed.headers[h.name] = h.value;
    } else if (arg === "--env") {
      const kv = parseKeyValue(requireStr(arg, flagArgs[++i]));
      parsed.env[kv.key] = kv.value;
    } else if (arg.startsWith("--env=")) {
      const kv = parseKeyValue(arg.slice(6));
      parsed.env[kv.key] = kv.value;
    } else if (arg === "--cwd") {
      parsed.cwd = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--cwd=")) {
      parsed.cwd = arg.slice(6);
    } else if (arg === "--call") {
      parsed.checks.push(parseCallExpression(requireStr(arg, flagArgs[++i]), "tool"));
    } else if (arg.startsWith("--call=")) {
      parsed.checks.push(parseCallExpression(arg.slice(7), "tool"));
    } else if (arg === "--read-resource") {
      parsed.checks.push({ resource: requireStr(arg, flagArgs[++i]) });
    } else if (arg.startsWith("--read-resource=")) {
      parsed.checks.push({ resource: arg.slice(16) });
    } else if (arg === "--get-prompt") {
      parsed.checks.push(parseCallExpression(requireStr(arg, flagArgs[++i]), "prompt"));
    } else if (arg.startsWith("--get-prompt=")) {
      parsed.checks.push(parseCallExpression(arg.slice(13), "prompt"));
    } else if (arg === "--expect-text") {
      requireLastCheck(arg).expectText = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--expect-text=")) {
      requireLastCheck("--expect-text").expectText = arg.slice(14);
    } else if (arg === "--expect-regex") {
      const pattern = requireStr(arg, flagArgs[++i]);
      try {
        new RegExp(pattern);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UsageError(`Invalid --expect-regex: ${msg}`);
      }
      requireLastCheck(arg).expectRegex = pattern;
    } else if (arg.startsWith("--expect-regex=")) {
      const pattern = arg.slice(15);
      try {
        new RegExp(pattern);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UsageError(`Invalid --expect-regex: ${msg}`);
      }
      requireLastCheck("--expect-regex").expectRegex = pattern;
    } else if (arg === "--expect-json") {
      const rawJson = requireStr(arg, flagArgs[++i]);
      try {
        requireLastCheck(arg).expectJson = JSON.parse(rawJson);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UsageError(`Invalid --expect-json: ${msg}`);
      }
    } else if (arg.startsWith("--expect-json=")) {
      const rawJson = arg.slice(14);
      try {
        requireLastCheck("--expect-json").expectJson = JSON.parse(rawJson);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UsageError(`Invalid --expect-json: ${msg}`);
      }
    } else if (arg === "--expect-error") {
      requireLastCheck(arg).expectError = true;
    } else if (arg === "--max-ms") {
      requireLastCheck(arg).maxMs = requirePosInt(arg, flagArgs[++i]);
    } else if (arg.startsWith("--max-ms=")) {
      requireLastCheck("--max-ms").maxMs = requirePosInt("--max-ms", arg.slice(9));
    } else if (arg === "--expect-tool") {
      parsed.expectTools.push(requireStr(arg, flagArgs[++i]));
    } else if (arg.startsWith("--expect-tool=")) {
      parsed.expectTools.push(arg.slice(14));
    } else if (arg === "--timeout") {
      parsed.timeoutMs = requirePosInt(arg, flagArgs[++i]);
    } else if (arg.startsWith("--timeout=")) {
      parsed.timeoutMs = requirePosInt("--timeout", arg.slice(10));
    } else if (arg === "--max-handshake-ms") {
      parsed.maxHandshakeMs = requirePosInt(arg, flagArgs[++i]);
    } else if (arg.startsWith("--max-handshake-ms=")) {
      parsed.maxHandshakeMs = requirePosInt("--max-handshake-ms", arg.slice(19));
    } else if (arg === "--protocol-version") {
      parsed.protocolVersion = requireStr(arg, flagArgs[++i]);
    } else if (arg.startsWith("--protocol-version=")) {
      parsed.protocolVersion = arg.slice(19);
    } else if (arg === "--ignore-rule") {
      parsed.ignoreRules.push(requireStr(arg, flagArgs[++i]));
    } else if (arg.startsWith("--ignore-rule=")) {
      parsed.ignoreRules.push(arg.slice(14));
    } else if (arg === "--no-negative") {
      parsed.noNegative = true;
    } else if (arg === "--probe-unknown-tool") {
      parsed.probeUnknownTool = true;
    } else if (arg === "--strict") {
      parsed.strict = true;
    } else if (arg === "--quiet") {
      parsed.quiet = true;
    } else if (arg === "--verbose") {
      parsed.verbose = true;
    } else if (arg === "--json") {
      parsed.format = "json";
    } else if (arg === "--md") {
      parsed.format = "md";
    } else if (arg.startsWith("-")) {
      throw new UsageError(`Unknown option: ${arg}`);
    } else if (!parsed.suite) {
      parsed.suite = arg;
    } else {
      throw new UsageError(`Unexpected positional argument: ${arg}`);
    }
  }

  return parsed;
}

/**
 * Run the mcp-probe CLI and return a process exit code.
 * @param {string[]} argv
 * @param {{ cwd?: string, out?: (s: string) => void, err?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const cwd = io.cwd || process.cwd();
  const out = io.out || ((s) => process.stdout.write(s));
  const errOut = io.err || ((s) => process.stderr.write(s));

  try {
    const args = parseArgs(argv);

    if (args.help) {
      out(HELP_TEXT);
      return 0;
    }
    if (args.version) {
      out(`${readVersion()}\n`);
      return 0;
    }
    if (args.rules) {
      out(formatRulesList());
      return 0;
    }

    if (args.subcommand === "init") {
      const targetPath = path.resolve(cwd, args.suite || "mcp-probe.json");
      if (existsSync(targetPath) && !args.force) {
        errOut(`Refusing to overwrite existing file: ${targetPath} (pass --force to overwrite)\n`);
        return 2;
      }
      writeFileSync(targetPath, buildStarterSuite(), "utf8");
      out(`Created starter suite at ${targetPath}\n`);
      return 0;
    }

    /** @type {ProbeSuiteConfig} */
    let suiteConfig = {};
    let suitePath = /** @type {string | null} */ (null);

    if (args.suite) {
      suitePath = path.resolve(cwd, args.suite);
      if (!existsSync(suitePath)) {
        throw new UsageError(`Suite file not found: ${suitePath}`);
      }
      suiteConfig = loadSuiteFile(suitePath);
    } else if (args.directCommand.length === 0 && !args.url && !args.config) {
      suitePath = discoverSuiteFile(cwd);
      if (suitePath) {
        suiteConfig = loadSuiteFile(suitePath);
      }
    }

    /** @type {Array<{ name: string, spec: ServerSpec }>} */
    let targets = [];
    let sourceLabel = "";

    if (args.directCommand.length > 0) {
      const [command, ...cmdArgs] = args.directCommand;
      targets = [
        {
          name: path.basename(command),
          spec: {
            command,
            args: cmdArgs,
            env: { ...(suiteConfig.server?.env ?? {}), ...args.env },
            cwd: args.cwd ? path.resolve(cwd, args.cwd) : cwd,
          },
        },
      ];
      sourceLabel = `${command} ${cmdArgs.join(" ")}`.trim();
    } else if (args.url) {
      targets = [
        {
          name: args.url,
          spec: {
            url: args.url,
            headers: { ...(suiteConfig.server?.headers ?? {}), ...args.headers },
          },
        },
      ];
      sourceLabel = args.url;
    } else if (args.config) {
      const cfgPath = path.resolve(cwd, args.config);
      if (!existsSync(cfgPath)) {
        throw new UsageError(`MCP config file not found: ${cfgPath}`);
      }
      targets = loadMcpConfigServers(cfgPath);
      sourceLabel = path.relative(cwd, cfgPath) || path.basename(cfgPath);
    } else if (suiteConfig.server && (suiteConfig.server.command || suiteConfig.server.url)) {
      const mergedSpec = { ...suiteConfig.server };
      if (Object.keys(args.env).length > 0) {
        mergedSpec.env = { ...(mergedSpec.env ?? {}), ...args.env };
      }
      if (Object.keys(args.headers).length > 0) {
        mergedSpec.headers = { ...(mergedSpec.headers ?? {}), ...args.headers };
      }
      if (args.cwd) {
        mergedSpec.cwd = path.resolve(cwd, args.cwd);
      }
      const label = mergedSpec.url || `${mergedSpec.command} ${(mergedSpec.args ?? []).join(" ")}`.trim();
      targets = [{ name: label, spec: mergedSpec }];
      sourceLabel = suitePath ? path.relative(cwd, suitePath) || path.basename(suitePath) : label;
    } else {
      const discoveredCfg = discoverMcpConfig(cwd);
      if (!discoveredCfg) {
        throw new UsageError(
          "No MCP target specified. Pass `-- <command> [args...]`, `--url <url>`, `--suite <file>`, or `--config <mcp.json>`."
        );
      }
      targets = loadMcpConfigServers(discoveredCfg);
      sourceLabel = path.relative(cwd, discoveredCfg) || path.basename(discoveredCfg);
    }

    if (args.servers.length > 0) {
      const wanted = new Set(args.servers);
      targets = targets.filter((t) => wanted.has(t.name));
      if (targets.length === 0) {
        throw new UsageError(`None of the requested servers (${args.servers.join(", ")}) were found`);
      }
    }

    if (targets.length === 0) {
      throw new UsageError("No enabled MCP servers found to probe");
    }

    const strict = args.strict || Boolean(suiteConfig.strict);
    const timeoutMs = args.timeoutMs ?? suiteConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxHandshakeMs = args.maxHandshakeMs ?? suiteConfig.maxHandshakeMs ?? null;
    const protocolVersion =
      args.protocolVersion ?? suiteConfig.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const negativeChecks = args.noNegative ? false : suiteConfig.negativeChecks !== false;
    const probeUnknownTool = args.probeUnknownTool || Boolean(suiteConfig.probeUnknownTool);
    const ignoreRules = [...(suiteConfig.ignoreRules ?? []), ...args.ignoreRules];
    const expectTools = [...(suiteConfig.expectTools ?? []), ...args.expectTools];
    const checks = [...(suiteConfig.checks ?? []), ...args.checks];

    const results = [];
    for (const target of targets) {
      const res = await probeServer(target.name, target.spec, {
        protocolVersion,
        timeoutMs,
        maxHandshakeMs,
        strict,
        negativeChecks,
        probeUnknownTool,
        ignoreRules,
        expectTools,
        checks,
      });
      results.push(res);
    }

    const report = buildReport(sourceLabel, results, strict);

    if (args.format === "json") {
      out(JSON.stringify(report, null, 2) + "\n");
    } else if (args.format === "md") {
      out(formatMarkdownReport(report));
    } else {
      out(formatHumanReport(report, { quiet: args.quiet, verbose: args.verbose }));
    }

    return report.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      errOut(`Error: ${err.message}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    errOut(`Unexpected error: ${msg}\n`);
    return 2;
  }
}
