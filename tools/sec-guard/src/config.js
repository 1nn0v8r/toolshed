// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   includeTests: boolean,
 *   maxFileSizeKB: number,
 *   strict: boolean,
 * }} SecGuardConfig
 */

export const DEFAULT_CONFIG_FILENAME = ".sec-guard.json";

/** @type {SecGuardConfig} */
export const DEFAULT_CONFIG = {
  ignoreRules: [],
  ignoreFiles: [],
  includeTests: false,
  maxFileSizeKB: 1024,
  strict: false,
};

export const STARTER_CONFIG = {
  ignoreRules: [],
  ignoreFiles: ["dist/**", "build/**", "fixtures/**"],
  includeTests: false,
  maxFileSizeKB: 1024,
  strict: false,
};

/**
 * Load `.sec-guard.json` from `configPath` or `cwd`, merged with defaults.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: SecGuardConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.join(cwd, DEFAULT_CONFIG_FILENAME);

  if (configPath && !fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }
  if (!fs.existsSync(resolved)) {
    return { config: { ...DEFAULT_CONFIG }, configFile: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${resolved}: ${msg}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config in ${resolved} must be a JSON object.`);
  }

  /** @type {SecGuardConfig} */
  const config = {
    ignoreRules: Array.isArray(parsed.ignoreRules)
      ? parsed.ignoreRules.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreRules],
    ignoreFiles: Array.isArray(parsed.ignoreFiles)
      ? parsed.ignoreFiles.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreFiles],
    includeTests:
      typeof parsed.includeTests === "boolean"
        ? parsed.includeTests
        : DEFAULT_CONFIG.includeTests,
    maxFileSizeKB:
      typeof parsed.maxFileSizeKB === "number" && parsed.maxFileSizeKB > 0
        ? parsed.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    strict:
      typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
  };

  return { config, configFile: resolved };
}
