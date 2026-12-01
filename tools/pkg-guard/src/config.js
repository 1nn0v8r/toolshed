// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   allowPackages: string[],
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   minAgeDays: number,
 *   verify: boolean,
 *   strict: boolean,
 *   requireNetwork: boolean,
 *   maxFileSizeKB: number,
 *   timeoutMs: number,
 *   registries: {
 *     npm: string,
 *     pypi: string,
 *     cargo: string,
 *   },
 * }} PkgGuardConfig
 */

/** @type {PkgGuardConfig} */
export const DEFAULT_CONFIG = {
  allowPackages: [],
  ignoreRules: [],
  ignoreFiles: [],
  minAgeDays: 30,
  verify: false,
  strict: false,
  requireNetwork: false,
  maxFileSizeKB: 1024,
  timeoutMs: 8000,
  registries: {
    npm: "https://registry.npmjs.org",
    pypi: "https://pypi.org",
    cargo: "https://crates.io",
  },
};

export const STARTER_CONFIG =
  JSON.stringify(
    {
      allowPackages: [],
      ignoreRules: [],
      ignoreFiles: ["test/fixtures/**"],
      minAgeDays: 30,
      verify: false,
      strict: false,
      requireNetwork: false,
      maxFileSizeKB: 1024,
      timeoutMs: 8000,
    },
    null,
    2,
  ) + "\n";

/**
 * Normalize a string array field from parsed JSON config.
 * @param {unknown} value
 * @param {string[]} fallback
 * @returns {string[]}
 */
function readStringArray(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((x) => typeof x === "string");
}

/**
 * Strip trailing slashes from a base registry URL.
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
function readRegistryUrl(value, fallback) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.trim().replace(/\/+$/, "");
}

/**
 * Load `.pkg-guard.json` from `cwd` or an explicit `configPath`.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: PkgGuardConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.join(cwd, ".pkg-guard.json");

  if (!fs.existsSync(resolved)) {
    if (configPath) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return {
      config: {
        ...DEFAULT_CONFIG,
        allowPackages: [],
        ignoreRules: [],
        ignoreFiles: [],
        registries: { ...DEFAULT_CONFIG.registries },
      },
      configFile: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config in ${resolved} must be a JSON object.`);
  }

  const rawReg =
    parsed.registries && typeof parsed.registries === "object" && !Array.isArray(parsed.registries)
      ? parsed.registries
      : {};

  /** @type {PkgGuardConfig} */
  const config = {
    allowPackages: readStringArray(parsed.allowPackages, DEFAULT_CONFIG.allowPackages),
    ignoreRules: readStringArray(parsed.ignoreRules, DEFAULT_CONFIG.ignoreRules),
    ignoreFiles: readStringArray(parsed.ignoreFiles, DEFAULT_CONFIG.ignoreFiles),
    minAgeDays:
      typeof parsed.minAgeDays === "number" && Number.isFinite(parsed.minAgeDays) && parsed.minAgeDays >= 0
        ? parsed.minAgeDays
        : DEFAULT_CONFIG.minAgeDays,
    verify: typeof parsed.verify === "boolean" ? parsed.verify : DEFAULT_CONFIG.verify,
    strict: typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
    requireNetwork:
      typeof parsed.requireNetwork === "boolean"
        ? parsed.requireNetwork
        : DEFAULT_CONFIG.requireNetwork,
    maxFileSizeKB:
      typeof parsed.maxFileSizeKB === "number" && parsed.maxFileSizeKB > 0
        ? parsed.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    timeoutMs:
      typeof parsed.timeoutMs === "number" && parsed.timeoutMs >= 200
        ? parsed.timeoutMs
        : DEFAULT_CONFIG.timeoutMs,
    registries: {
      npm: readRegistryUrl(rawReg.npm, DEFAULT_CONFIG.registries.npm),
      pypi: readRegistryUrl(rawReg.pypi, DEFAULT_CONFIG.registries.pypi),
      cargo: readRegistryUrl(rawReg.cargo, DEFAULT_CONFIG.registries.cargo),
    },
  };

  return { config, configFile: resolved };
}
