// @ts-check
import fs from "node:fs";
import path from "node:path";

export const CANDIDATE_MCP_CONFIGS = [
  ".mcp.json",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
  "mcp.json",
];

export const DEFAULT_LOCKFILE_NAME = ".mcp-lock.json";

/**
 * @typedef {{
 *   name: string,
 *   transport: "stdio" | "remote" | "json",
 *   command?: string,
 *   args?: string[],
 *   env?: Record<string, string>,
 *   envKeys: string[],
 *   url?: string,
 *   cwd?: string,
 *   disabled: boolean,
 * }} ServerSpec
 */

/**
 * Discover the first matching MCP config file in `rootDir`.
 * @param {string} rootDir
 * @returns {string | null}
 */
export function discoverMcpConfig(rootDir) {
  for (const rel of CANDIDATE_MCP_CONFIGS) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

/**
 * Parse a client MCP config JSON file into normalized server specs.
 * Supports `mcpServers` (Claude/Cursor/Windsurf/Antigravity), `servers` (VS Code),
 * and `context_servers` (Zed).
 * @param {string} configPath
 * @returns {ServerSpec[]}
 */
export function parseMcpConfig(configPath) {
  let rawText = "";
  try {
    rawText = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new Error(`Cannot read MCP config "${configPath}": ${/** @type {Error} */ (err).message}`);
  }

  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in MCP config "${configPath}": ${/** @type {Error} */ (err).message}`);
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid MCP config "${configPath}": expected a JSON object`);
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);
  const bag = obj.mcpServers ?? obj.servers ?? obj.context_servers;
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) {
    return [];
  }

  /** @type {ServerSpec[]} */
  const specs = [];
  for (const [name, value] of Object.entries(bag)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = /** @type {Record<string, unknown>} */ (value);

    const envObj =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? toStringMap(/** @type {Record<string, unknown>} */ (entry.env))
        : undefined;
    const envKeys = envObj ? Object.keys(envObj).sort() : [];
    const command = typeof entry.command === "string" && entry.command.trim() ? entry.command : undefined;
    const args = Array.isArray(entry.args) ? entry.args.map(String) : undefined;
    const url = typeof entry.url === "string" && entry.url.trim() ? entry.url : undefined;
    const cwd = typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd : undefined;
    const disabled = entry.disabled === true;

    specs.push({
      name,
      transport: url && !command ? "remote" : "stdio",
      command,
      args,
      env: envObj,
      envKeys,
      url,
      cwd,
      disabled,
    });
  }

  return specs.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * @param {Record<string, unknown>} input
 * @returns {Record<string, string>}
 */
function toStringMap(input) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);
const MUTABLE_TAGS = new Set(["latest", "next", "canary", "beta", "alpha", "dev", "edge", "nightly"]);

/**
 * Check if a command launches an unpinned or mutable-tag package via npx/pnpx/bunx/uvx.
 * Returns a human-readable warning reason, or null if pinned / not a package runner.
 * @param {string | undefined} command
 * @param {string[] | undefined} args
 * @returns {string | null}
 */
export function detectUnpinnedPackage(command, args = []) {
  if (!command) return null;
  const base = path.basename(command).toLowerCase().replace(/\.(cmd|exe|bat)$/i, "");
  if (!PACKAGE_RUNNERS.has(base)) return null;

  const pkgArg = findPackageArg(base, args);
  if (!pkgArg) return null;

  const pinStatus = checkPackageVersionSpec(pkgArg, base === "uvx");
  if (pinStatus === "pinned") return null;
  if (pinStatus === "mutable") {
    return `${base} runs "${pkgArg}" with a mutable dist-tag instead of an exact version`;
  }
  return `${base} runs "${pkgArg}" without a pinned package version`;
}

/**
 * @param {string} runner
 * @param {string[]} args
 * @returns {string | null}
 */
function findPackageArg(runner, args) {
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === "-p" || arg === "--package" || (runner === "uvx" && (arg === "--from" || arg === "--with"))) {
      skipNext = true;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/**
 * @param {string} spec
 * @param {boolean} isPython
 * @returns {"pinned" | "mutable" | "unpinned"}
 */
function checkPackageVersionSpec(spec, isPython) {
  if (isPython) {
    if (spec.includes("==")) {
      const ver = spec.split("==")[1]?.trim() ?? "";
      return ver.length > 0 ? "pinned" : "unpinned";
    }
    if (spec.includes("@")) {
      const ref = spec.split("@").pop()?.trim() ?? "";
      return ref.length > 0 && !MUTABLE_TAGS.has(ref.toLowerCase()) ? "pinned" : "mutable";
    }
    return "unpinned";
  }

  let rest = spec;
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    if (slash === -1) return "unpinned";
    rest = spec.slice(slash + 1);
  }
  const atIdx = rest.indexOf("@");
  if (atIdx === -1) return "unpinned";
  const tagOrVer = rest.slice(atIdx + 1).trim();
  if (!tagOrVer) return "unpinned";
  if (MUTABLE_TAGS.has(tagOrVer.toLowerCase())) return "mutable";
  return "pinned";
}

/**
 * Normalize an exported MCP capability JSON payload (`tools/list`, `prompts/list`, `resources/list`,
 * or a combined object).
 * @param {unknown} payload
 * @returns {{
 *   serverInfo: { name?: string, version?: string },
 *   protocolVersion?: string,
 *   capabilities: Record<string, unknown>,
 *   tools: Array<Record<string, unknown>>,
 *   prompts: Array<Record<string, unknown>>,
 *   resources: Array<Record<string, unknown>>,
 * }}
 */
export function normalizeCapabilityPayload(payload) {
  if (Array.isArray(payload)) {
    return {
      serverInfo: {},
      capabilities: {},
      tools: filterObjectArray(payload),
      prompts: [],
      resources: [],
    };
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid JSON payload: expected an object or tool array");
  }

  const obj = /** @type {Record<string, unknown>} */ (payload);
  const root =
    "result" in obj && obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
      ? /** @type {Record<string, unknown>} */ (obj.result)
      : obj;

  const serverInfo =
    root.serverInfo && typeof root.serverInfo === "object" && !Array.isArray(root.serverInfo)
      ? /** @type {{ name?: string, version?: string }} */ (root.serverInfo)
      : {};
  const capabilities =
    root.capabilities && typeof root.capabilities === "object" && !Array.isArray(root.capabilities)
      ? /** @type {Record<string, unknown>} */ (root.capabilities)
      : {};

  return {
    serverInfo,
    protocolVersion: typeof root.protocolVersion === "string" ? root.protocolVersion : undefined,
    capabilities,
    tools: Array.isArray(root.tools) ? filterObjectArray(root.tools) : [],
    prompts: Array.isArray(root.prompts) ? filterObjectArray(root.prompts) : [],
    resources: Array.isArray(root.resources) ? filterObjectArray(root.resources) : [],
  };
}

/**
 * @param {unknown[]} arr
 * @returns {Array<Record<string, unknown>>}
 */
function filterObjectArray(arr) {
  return arr.filter((x) => Boolean(x) && typeof x === "object" && !Array.isArray(x)).map((x) => /** @type {Record<string, unknown>} */ (x));
}
