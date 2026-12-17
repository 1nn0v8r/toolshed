// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {"error" | "warn" | "off"} RuleSeverity
 * @typedef {{
 *   rules: Record<string, RuleSeverity>,
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   maxFileSizeKB: number,
 *   strict: boolean,
 * }} VerifyGuardConfig
 */

/** @type {VerifyGuardConfig} */
export const DEFAULT_CONFIG = {
  rules: {},
  ignoreRules: [],
  ignoreFiles: [],
  maxFileSizeKB: 1024,
  strict: false,
};

export const STARTER_CONFIG = JSON.stringify(
  {
    rules: {
      "verify.any-escape": "warn",
      "verify.no-assertions": "warn",
    },
    ignoreRules: [],
    ignoreFiles: ["test/fixtures/**"],
    maxFileSizeKB: 1024,
    strict: false,
  },
  null,
  2,
) + "\n";

/**
 * Load `.verify-guard.json` from `cwd` or an explicit `configPath`.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: VerifyGuardConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.join(cwd, ".verify-guard.json");

  if (!fs.existsSync(resolved)) {
    if (configPath) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return {
      config: {
        ...DEFAULT_CONFIG,
        rules: {},
        ignoreRules: [],
        ignoreFiles: [],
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

  /** @type {Record<string, RuleSeverity>} */
  const rules = {};
  if (parsed.rules && typeof parsed.rules === "object" && !Array.isArray(parsed.rules)) {
    for (const [k, v] of Object.entries(parsed.rules)) {
      if (v === "error" || v === "warn" || v === "off") {
        rules[k] = v;
      }
    }
  }

  /** @type {VerifyGuardConfig} */
  const config = {
    rules,
    ignoreRules: Array.isArray(parsed.ignoreRules)
      ? parsed.ignoreRules.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [],
    ignoreFiles: Array.isArray(parsed.ignoreFiles)
      ? parsed.ignoreFiles.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [],
    maxFileSizeKB:
      typeof parsed.maxFileSizeKB === "number" && parsed.maxFileSizeKB > 0
        ? parsed.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    strict: typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
  };

  return { config, configFile: resolved };
}
