// @ts-check
import fs from "node:fs";
import path from "node:path";

export const VERSION = "0.1.0";

export const ALL_RULES = [
  "broken-client-call",
  "method-mismatch",
  "spec-missing-route",
  "undocumented-route",
  "payload-drift",
  "dead-route",
  "breaking-contract-change",
];

export const DEFAULT_FAIL_ON = [
  "broken-client-call",
  "method-mismatch",
  "breaking-contract-change",
];

export const STRICT_FAIL_ON = [
  "broken-client-call",
  "method-mismatch",
  "spec-missing-route",
  "undocumented-route",
  "payload-drift",
  "breaking-contract-change",
];

export const DEFAULT_API_PREFIXES = [
  "/api",
  "/v1",
  "/v2",
  "/v3",
  "/graphql",
  "/rpc",
  "/auth",
  "/oauth",
];

/**
 * @typedef {Object} ContractCheckOptions
 * @property {"check" | "diff" | "routes" | "init"} command
 * @property {string} rootDir
 * @property {string | null} base
 * @property {boolean} staged
 * @property {"text" | "md" | "json"} format
 * @property {string[]} specs
 * @property {string[]} apiPrefixes
 * @property {string[]} baseUrls
 * @property {string[]} ignoreFiles
 * @property {string[]} ignoreRoutes
 * @property {string[]} ignoreRules
 * @property {string[]} failOn
 * @property {boolean} strict
 * @property {Record<string, string>} clientWrappers
 * @property {boolean} includeDeadRoutes
 * @property {boolean} help
 * @property {boolean} version
 */

/**
 * Read optional `.contract-check.json` configuration from the project root or explicit path.
 * @param {string} rootDir
 * @param {string | null} configPath
 * @returns {Record<string, unknown>}
 */
function loadConfigFile(rootDir, configPath) {
  const target = configPath
    ? path.resolve(rootDir, configPath)
    : path.join(rootDir, ".contract-check.json");

  if (!fs.existsSync(target)) {
    if (configPath) {
      throw new Error(`Config file not found: ${target}`);
    }
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${target}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config in ${target} must be a JSON object.`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Coerce unknown value to string array.
 * @param {unknown} val
 * @returns {string[]}
 */
function toStringArray(val) {
  if (!Array.isArray(val)) return [];
  return val.filter((v) => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

/**
 * Parse CLI arguments into normalized options.
 * @param {string[]} argv
 * @param {string} [cwd]
 * @returns {ContractCheckOptions}
 */
export function parseArgs(argv, cwd = process.cwd()) {
  /** @type {"check" | "diff" | "routes" | "init"} */
  let command = "check";
  let dirArg = "";
  /** @type {string | null} */
  let configPath = null;
  /** @type {string | null} */
  let base = null;
  let staged = false;
  /** @type {"text" | "md" | "json"} */
  let format = "text";
  let help = false;
  let version = false;
  let strict = false;
  let includeDeadRoutes = true;

  /** @type {string[]} */
  const cliSpecs = [];
  /** @type {string[]} */
  const cliPrefixes = [];
  /** @type {string[]} */
  const cliBaseUrls = [];
  /** @type {string[]} */
  const cliIgnoreFiles = [];
  /** @type {string[]} */
  const cliIgnoreRoutes = [];
  /** @type {string[]} */
  const cliIgnoreRules = [];
  /** @type {string[] | null} */
  let cliFailOn = null;

  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) {
    const first = args[0];
    if (first === "check" || first === "diff" || first === "routes" || first === "init") {
      command = first;
      args.shift();
    }
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      help = true;
    } else if (a === "-v" || a === "--version") {
      version = true;
    } else if (a === "--staged") {
      staged = true;
      if (command === "check") command = "diff";
    } else if (a === "--strict") {
      strict = true;
    } else if (a === "--no-dead-routes") {
      includeDeadRoutes = false;
    } else if (a === "--json") {
      format = "json";
    } else if (a === "--md") {
      format = "md";
    } else if (a === "--format" && i + 1 < args.length) {
      const f = args[++i];
      if (f !== "text" && f !== "md" && f !== "json") {
        throw new Error(`Unsupported format "${f}". Expected text, md, or json.`);
      }
      format = f;
    } else if (a.startsWith("--format=")) {
      const f = a.slice("--format=".length);
      if (f !== "text" && f !== "md" && f !== "json") {
        throw new Error(`Unsupported format "${f}". Expected text, md, or json.`);
      }
      format = f;
    } else if (a === "--path" && i + 1 < args.length) {
      dirArg = args[++i];
    } else if (a.startsWith("--path=")) {
      dirArg = a.slice("--path=".length);
    } else if (a === "--config" && i + 1 < args.length) {
      configPath = args[++i];
    } else if (a.startsWith("--config=")) {
      configPath = a.slice("--config=".length);
    } else if (a === "--base" && i + 1 < args.length) {
      base = args[++i];
      if (command === "check") command = "diff";
    } else if (a.startsWith("--base=")) {
      base = a.slice("--base=".length);
      if (command === "check") command = "diff";
    } else if (a === "--spec" && i + 1 < args.length) {
      cliSpecs.push(args[++i]);
    } else if (a.startsWith("--spec=")) {
      cliSpecs.push(a.slice("--spec=".length));
    } else if (a === "--api-prefix" && i + 1 < args.length) {
      cliPrefixes.push(args[++i]);
    } else if (a.startsWith("--api-prefix=")) {
      cliPrefixes.push(a.slice("--api-prefix=".length));
    } else if (a === "--base-url" && i + 1 < args.length) {
      cliBaseUrls.push(args[++i]);
    } else if (a.startsWith("--base-url=")) {
      cliBaseUrls.push(a.slice("--base-url=".length));
    } else if (a === "--ignore" && i + 1 < args.length) {
      cliIgnoreFiles.push(args[++i]);
    } else if (a.startsWith("--ignore=")) {
      cliIgnoreFiles.push(a.slice("--ignore=".length));
    } else if (a === "--ignore-route" && i + 1 < args.length) {
      cliIgnoreRoutes.push(args[++i]);
    } else if (a.startsWith("--ignore-route=")) {
      cliIgnoreRoutes.push(a.slice("--ignore-route=".length));
    } else if (a === "--ignore-rule" && i + 1 < args.length) {
      cliIgnoreRules.push(args[++i]);
    } else if (a.startsWith("--ignore-rule=")) {
      cliIgnoreRules.push(a.slice("--ignore-rule=".length));
    } else if (a === "--fail-on" && i + 1 < args.length) {
      cliFailOn = parseFailOnValue(args[++i]);
    } else if (a.startsWith("--fail-on=")) {
      cliFailOn = parseFailOnValue(a.slice("--fail-on=".length));
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!dirArg) {
      dirArg = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  const rootDir = path.resolve(cwd, dirArg || ".");
  if (help || version) {
    return {
      command,
      rootDir,
      base,
      staged,
      format,
      specs: cliSpecs,
      apiPrefixes: DEFAULT_API_PREFIXES,
      baseUrls: cliBaseUrls,
      ignoreFiles: cliIgnoreFiles,
      ignoreRoutes: cliIgnoreRoutes,
      ignoreRules: cliIgnoreRules,
      failOn: cliFailOn || DEFAULT_FAIL_ON,
      strict,
      clientWrappers: {},
      includeDeadRoutes,
      help,
      version,
    };
  }

  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Target directory does not exist: ${rootDir}`);
  }

  const cfg = loadConfigFile(rootDir, configPath);
  const cfgPrefixes = toStringArray(cfg.apiPrefixes);
  const apiPrefixes = Array.from(
    new Set([
      ...(cfgPrefixes.length > 0 ? cfgPrefixes : DEFAULT_API_PREFIXES),
      ...cliPrefixes,
    ])
  );

  const cfgSpecs = toStringArray(cfg.specs);
  const specs = Array.from(new Set([...cfgSpecs, ...cliSpecs]));

  const cfgBaseUrls = toStringArray(cfg.baseUrls);
  const baseUrls = Array.from(new Set([...cfgBaseUrls, ...cliBaseUrls]));

  const ignoreFiles = Array.from(
    new Set([...toStringArray(cfg.ignoreFiles), ...cliIgnoreFiles])
  );
  const ignoreRoutes = Array.from(
    new Set([...toStringArray(cfg.ignoreRoutes), ...cliIgnoreRoutes])
  );
  const ignoreRules = Array.from(
    new Set([...toStringArray(cfg.ignoreRules), ...cliIgnoreRules])
  );

  /** @type {Record<string, string>} */
  const clientWrappers = {};
  if (cfg.clientWrappers && typeof cfg.clientWrappers === "object" && !Array.isArray(cfg.clientWrappers)) {
    for (const [k, v] of Object.entries(cfg.clientWrappers)) {
      if (typeof v === "string" && v.trim()) {
        clientWrappers[k] = v.trim().toUpperCase();
      }
    }
  }

  if (typeof cfg.includeDeadRoutes === "boolean" && includeDeadRoutes) {
    includeDeadRoutes = cfg.includeDeadRoutes;
  }

  let failOn = DEFAULT_FAIL_ON;
  if (strict) {
    failOn = STRICT_FAIL_ON;
  } else if (cliFailOn) {
    failOn = cliFailOn;
  } else if (Array.isArray(cfg.failOn)) {
    failOn = toStringArray(cfg.failOn);
  }

  return {
    command,
    rootDir,
    base,
    staged,
    format,
    specs,
    apiPrefixes,
    baseUrls,
    ignoreFiles,
    ignoreRoutes,
    ignoreRules,
    failOn,
    strict,
    clientWrappers,
    includeDeadRoutes,
    help,
    version,
  };
}

/**
 * Parse `--fail-on` comma list or keyword.
 * @param {string} raw
 * @returns {string[]}
 */
function parseFailOnValue(raw) {
  const trimmed = raw.trim();
  if (trimmed === "all") return [...ALL_RULES];
  if (trimmed === "none" || trimmed === "") return [];
  const items = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!ALL_RULES.includes(item)) {
      throw new Error(`Unknown rule in --fail-on: "${item}"`);
    }
  }
  return items;
}
