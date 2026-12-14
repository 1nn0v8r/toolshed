// @ts-check
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Error thrown for invalid CLI flags or configuration files (exit code 2).
 */
export class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * @typedef {{
 *   command?: string,
 *   args?: string[],
 *   env?: Record<string, string>,
 *   cwd?: string,
 *   url?: string,
 *   headers?: Record<string, string>,
 * }} ServerSpec
 *
 * @typedef {{
 *   name?: string,
 *   tool?: string,
 *   resource?: string,
 *   prompt?: string,
 *   args?: Record<string, unknown>,
 *   expectError?: boolean,
 *   expectText?: string,
 *   expectRegex?: string,
 *   expectJson?: unknown,
 *   maxMs?: number,
 * }} SmokeCheckSpec
 *
 * @typedef {{
 *   server?: ServerSpec,
 *   timeoutMs?: number,
 *   maxHandshakeMs?: number,
 *   protocolVersion?: string,
 *   strict?: boolean,
 *   negativeChecks?: boolean,
 *   probeUnknownTool?: boolean,
 *   ignoreRules?: string[],
 *   expectTools?: string[],
 *   checks?: SmokeCheckSpec[],
 * }} ProbeSuiteConfig
 */

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
export const DEFAULT_TIMEOUT_MS = 8000;

const SUITE_CANDIDATES = ["mcp-probe.json", ".mcp-probe.json"];
const MCP_CONFIG_CANDIDATES = [
  ".mcp.json",
  path.join(".cursor", "mcp.json"),
  path.join(".vscode", "mcp.json"),
];

/**
 * Discover a suite file in cwd if present.
 * @param {string} cwd
 * @returns {string | null}
 */
export function discoverSuiteFile(cwd) {
  for (const rel of SUITE_CANDIDATES) {
    const full = path.join(cwd, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

/**
 * Discover a client MCP config file in cwd if present.
 * @param {string} cwd
 * @returns {string | null}
 */
export function discoverMcpConfig(cwd) {
  for (const rel of MCP_CONFIG_CANDIDATES) {
    const full = path.join(cwd, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

/**
 * Read and parse a JSON file with a helpful error message.
 * @param {string} filePath
 * @returns {unknown}
 */
export function readJsonFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new UsageError(`Cannot read JSON file "${filePath}": ${msg}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new UsageError(`Invalid JSON in "${filePath}": ${msg}`);
  }
}

/**
 * Expand `${VAR}` placeholders in env values using baseEnv.
 * @param {Record<string, unknown> | undefined} envObj
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {Record<string, string>}
 */
export function normalizeEnvRecord(envObj, baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!envObj || typeof envObj !== "object") return out;
  for (const [key, val] of Object.entries(envObj)) {
    if (val === undefined || val === null) continue;
    const str = String(val).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => baseEnv[name] ?? "");
    out[key] = str;
  }
  return out;
}

/**
 * Load and validate an mcp-probe suite config file.
 * @param {string} filePath
 * @returns {ProbeSuiteConfig}
 */
export function loadSuiteFile(filePath) {
  const data = readJsonFile(filePath);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new UsageError(`Suite config "${filePath}" must be a JSON object`);
  }
  const raw = /** @type {Record<string, unknown>} */ (data);
  const suiteDir = path.dirname(path.resolve(filePath));

  /** @type {ProbeSuiteConfig} */
  const config = {};

  if (raw.server !== undefined) {
    if (!raw.server || typeof raw.server !== "object" || Array.isArray(raw.server)) {
      throw new UsageError(`"server" in "${filePath}" must be an object`);
    }
    const srv = /** @type {Record<string, unknown>} */ (raw.server);
    /** @type {ServerSpec} */
    const spec = {};
    if (typeof srv.command === "string" && srv.command.trim()) {
      spec.command = srv.command;
    }
    if (Array.isArray(srv.args)) {
      spec.args = srv.args.map((a) => String(a));
    }
    if (srv.env && typeof srv.env === "object" && !Array.isArray(srv.env)) {
      spec.env = normalizeEnvRecord(/** @type {Record<string, unknown>} */ (srv.env));
    }
    if (typeof srv.cwd === "string" && srv.cwd.trim()) {
      spec.cwd = path.isAbsolute(srv.cwd) ? srv.cwd : path.resolve(suiteDir, srv.cwd);
    } else {
      spec.cwd = suiteDir;
    }
    if (typeof srv.url === "string" && srv.url.trim()) {
      spec.url = srv.url;
    }
    if (srv.headers && typeof srv.headers === "object" && !Array.isArray(srv.headers)) {
      spec.headers = normalizeEnvRecord(/** @type {Record<string, unknown>} */ (srv.headers));
    }
    config.server = spec;
  }

  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
      throw new UsageError(`"timeoutMs" in "${filePath}" must be a positive number`);
    }
    config.timeoutMs = raw.timeoutMs;
  }

  if (raw.maxHandshakeMs !== undefined) {
    if (
      typeof raw.maxHandshakeMs !== "number" ||
      !Number.isFinite(raw.maxHandshakeMs) ||
      raw.maxHandshakeMs <= 0
    ) {
      throw new UsageError(`"maxHandshakeMs" in "${filePath}" must be a positive number`);
    }
    config.maxHandshakeMs = raw.maxHandshakeMs;
  }

  if (typeof raw.protocolVersion === "string" && raw.protocolVersion.trim()) {
    config.protocolVersion = raw.protocolVersion.trim();
  }
  if (typeof raw.strict === "boolean") config.strict = raw.strict;
  if (typeof raw.negativeChecks === "boolean") config.negativeChecks = raw.negativeChecks;
  if (typeof raw.probeUnknownTool === "boolean") config.probeUnknownTool = raw.probeUnknownTool;

  if (Array.isArray(raw.ignoreRules)) {
    config.ignoreRules = raw.ignoreRules.map((r) => String(r));
  }
  if (Array.isArray(raw.expectTools)) {
    config.expectTools = raw.expectTools.map((t) => String(t));
  }

  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks)) {
      throw new UsageError(`"checks" in "${filePath}" must be an array`);
    }
    config.checks = raw.checks.map((item, idx) => validateCheckSpec(item, idx, filePath));
  }

  return config;
}

/**
 * Validate one entry in `checks`.
 * @param {unknown} item
 * @param {number} idx
 * @param {string} filePath
 * @returns {SmokeCheckSpec}
 */
function validateCheckSpec(item, idx, filePath) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new UsageError(`checks[${idx}] in "${filePath}" must be an object`);
  }
  const obj = /** @type {Record<string, unknown>} */ (item);
  const kinds = [
    typeof obj.tool === "string" && obj.tool.trim() ? "tool" : null,
    typeof obj.resource === "string" && obj.resource.trim() ? "resource" : null,
    typeof obj.prompt === "string" && obj.prompt.trim() ? "prompt" : null,
  ].filter(Boolean);

  if (kinds.length !== 1) {
    throw new UsageError(
      `checks[${idx}] in "${filePath}" must specify exactly one of "tool", "resource", or "prompt"`
    );
  }

  /** @type {SmokeCheckSpec} */
  const check = {};
  if (typeof obj.name === "string" && obj.name.trim()) check.name = obj.name.trim();
  if (typeof obj.tool === "string") check.tool = obj.tool.trim();
  if (typeof obj.resource === "string") check.resource = obj.resource.trim();
  if (typeof obj.prompt === "string") check.prompt = obj.prompt.trim();

  if (obj.args !== undefined) {
    if (!obj.args || typeof obj.args !== "object" || Array.isArray(obj.args)) {
      throw new UsageError(`checks[${idx}].args in "${filePath}" must be a JSON object`);
    }
    check.args = /** @type {Record<string, unknown>} */ (obj.args);
  }

  if (obj.expectError !== undefined) check.expectError = Boolean(obj.expectError);
  if (typeof obj.expectText === "string") check.expectText = obj.expectText;
  if (typeof obj.expectRegex === "string") {
    try {
      new RegExp(obj.expectRegex);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new UsageError(`checks[${idx}].expectRegex is invalid: ${msg}`);
    }
    check.expectRegex = obj.expectRegex;
  }
  if (obj.expectJson !== undefined) check.expectJson = obj.expectJson;
  if (obj.maxMs !== undefined) {
    if (typeof obj.maxMs !== "number" || !Number.isFinite(obj.maxMs) || obj.maxMs <= 0) {
      throw new UsageError(`checks[${idx}].maxMs in "${filePath}" must be a positive number`);
    }
    check.maxMs = obj.maxMs;
  }

  return check;
}

/**
 * Parse servers from an `.mcp.json` / `.cursor/mcp.json` / `.vscode/mcp.json` file.
 * @param {string} filePath
 * @returns {Array<{ name: string, spec: ServerSpec }>}
 */
export function loadMcpConfigServers(filePath) {
  const data = readJsonFile(filePath);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new UsageError(`MCP config "${filePath}" must be a JSON object`);
  }
  const obj = /** @type {Record<string, unknown>} */ (data);
  const rawMap =
    obj.mcpServers && typeof obj.mcpServers === "object"
      ? obj.mcpServers
      : obj.servers && typeof obj.servers === "object"
        ? obj.servers
        : null;

  if (!rawMap || Array.isArray(rawMap)) {
    throw new UsageError(`MCP config "${filePath}" does not contain "mcpServers" or "servers"`);
  }

  const baseDir = path.dirname(path.resolve(filePath));
  /** @type {Array<{ name: string, spec: ServerSpec }>} */
  const servers = [];

  for (const [name, entry] of Object.entries(rawMap)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const srv = /** @type {Record<string, unknown>} */ (entry);
    if (srv.disabled === true) continue;

    /** @type {ServerSpec} */
    const spec = {};
    if (typeof srv.url === "string" && srv.url.trim()) {
      spec.url = srv.url.trim();
      if (srv.headers && typeof srv.headers === "object" && !Array.isArray(srv.headers)) {
        spec.headers = normalizeEnvRecord(/** @type {Record<string, unknown>} */ (srv.headers));
      }
      servers.push({ name, spec });
    } else if (typeof srv.command === "string" && srv.command.trim()) {
      spec.command = srv.command.trim();
      spec.args = Array.isArray(srv.args) ? srv.args.map((a) => String(a)) : [];
      if (srv.env && typeof srv.env === "object" && !Array.isArray(srv.env)) {
        spec.env = normalizeEnvRecord(/** @type {Record<string, unknown>} */ (srv.env));
      }
      spec.cwd =
        typeof srv.cwd === "string" && srv.cwd.trim()
          ? path.isAbsolute(srv.cwd)
            ? srv.cwd
            : path.resolve(baseDir, srv.cwd)
          : baseDir;
      servers.push({ name, spec });
    }
  }
  return servers;
}

/**
 * Parse a CLI `--call name[=json]` or `--get-prompt name[=json]` expression.
 * @param {string} raw
 * @param {"tool" | "prompt"} kind
 * @returns {SmokeCheckSpec}
 */
export function parseCallExpression(raw, kind) {
  const eqIdx = raw.indexOf("=");
  const target = (eqIdx === -1 ? raw : raw.slice(0, eqIdx)).trim();
  if (!target) {
    throw new UsageError(`Expected non-empty ${kind} name in "${raw}"`);
  }
  /** @type {Record<string, unknown>} */
  let args = {};
  if (eqIdx !== -1) {
    const jsonPart = raw.slice(eqIdx + 1).trim();
    if (jsonPart.length > 0) {
      let parsed;
      try {
        parsed = JSON.parse(jsonPart);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UsageError(`Invalid JSON arguments for ${kind} "${target}": ${msg}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new UsageError(`Arguments for ${kind} "${target}" must be a JSON object`);
      }
      args = /** @type {Record<string, unknown>} */ (parsed);
    }
  }
  return kind === "tool" ? { tool: target, args } : { prompt: target, args };
}

/**
 * Parse a `KEY=VALUE` string.
 * @param {string} raw
 * @returns {{ key: string, value: string }}
 */
export function parseKeyValue(raw) {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    throw new UsageError(`Expected KEY=VALUE, got "${raw}"`);
  }
  return { key: raw.slice(0, eq), value: raw.slice(eq + 1) };
}

/**
 * Parse an HTTP header `Name: Value`.
 * @param {string} raw
 * @returns {{ name: string, value: string }}
 */
export function parseHeader(raw) {
  const colon = raw.indexOf(":");
  if (colon <= 0) {
    throw new UsageError(`Expected "Header-Name: value", got "${raw}"`);
  }
  return { name: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trim() };
}

/**
 * Build a starter `mcp-probe.json` suite template.
 * @returns {string}
 */
export function buildStarterSuite() {
  const template = {
    server: {
      command: "node",
      args: ["dist/server.js"],
      env: {},
    },
    timeoutMs: 8000,
    maxHandshakeMs: 3000,
    strict: false,
    ignoreRules: [],
    expectTools: [],
    checks: [
      {
        name: "Example tool smoke check",
        tool: "ping",
        args: {},
        expectError: false,
        expectText: "pong",
        maxMs: 1000,
      },
    ],
  };
  return JSON.stringify(template, null, 2) + "\n";
}
