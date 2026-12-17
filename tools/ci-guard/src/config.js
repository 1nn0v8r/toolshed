// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   trustedOwners: string[],
 *   maxFileSizeKB: number,
 *   strict: boolean,
 * }} CiGuardConfig
 */

/** @type {CiGuardConfig} */
export const DEFAULT_CONFIG = {
  ignoreRules: [],
  ignoreFiles: [],
  trustedOwners: [],
  maxFileSizeKB: 1024,
  strict: false,
};

export const STARTER_CONFIG =
  JSON.stringify(
    {
      ignoreRules: [],
      ignoreFiles: [],
      trustedOwners: [],
      maxFileSizeKB: 1024,
      strict: false,
    },
    null,
    2,
  ) + "\n";

/**
 * Load `.ci-guard.json` from `cwd` or an explicit `configPath`.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: CiGuardConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.join(cwd, ".ci-guard.json");

  if (!fs.existsSync(resolved)) {
    if (configPath) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return { config: { ...DEFAULT_CONFIG }, configFile: null };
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

  /** @type {CiGuardConfig} */
  const config = {
    ignoreRules: Array.isArray(parsed.ignoreRules)
      ? parsed.ignoreRules.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreRules],
    ignoreFiles: Array.isArray(parsed.ignoreFiles)
      ? parsed.ignoreFiles.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreFiles],
    trustedOwners: Array.isArray(parsed.trustedOwners)
      ? parsed.trustedOwners
          .filter((/** @type {unknown} */ x) => typeof x === "string")
          .map((/** @type {string} */ x) => x.toLowerCase())
      : [...DEFAULT_CONFIG.trustedOwners],
    maxFileSizeKB:
      typeof parsed.maxFileSizeKB === "number" && parsed.maxFileSizeKB > 0
        ? parsed.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    strict: typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
  };

  return { config, configFile: resolved };
}
