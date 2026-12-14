// @ts-check
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILENAME = ".resilience-guard.json";

export const DEFAULT_CONFIG = {
  /** @type {Record<string, "error" | "warn" | "off">} */
  rules: {},
  /** @type {string[]} */
  ignoreRules: [],
  /** @type {string[]} */
  ignoreFiles: [],
  includeTests: false,
  maxFileSizeKB: 1024,
  strict: false,
};

export const STARTER_CONFIG = `${JSON.stringify(
  {
    rules: {},
    ignoreRules: [],
    ignoreFiles: [],
    includeTests: false,
    maxFileSizeKB: 1024,
    strict: false,
  },
  null,
  2,
)}\n`;

const VALID_SEVERITIES = new Set(["error", "warn", "off"]);

/**
 * Load `.resilience-guard.json` from `cwd` or an explicit `--config` path.
 * @param {string} cwd
 * @param {string | undefined} explicitPath
 * @returns {{ config: typeof DEFAULT_CONFIG, configPath: string | null }}
 */
export function loadConfig(cwd, explicitPath) {
  let resolvedPath = null;
  if (explicitPath) {
    resolvedPath = path.isAbsolute(explicitPath)
      ? explicitPath
      : path.resolve(cwd, explicitPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Config file not found: ${resolvedPath}`);
    }
  } else {
    const candidate = path.join(cwd, CONFIG_FILENAME);
    if (fs.existsSync(candidate)) {
      resolvedPath = candidate;
    }
  }

  if (!resolvedPath) {
    return {
      config: {
        rules: {},
        ignoreRules: [],
        ignoreFiles: [],
        includeTests: false,
        maxFileSizeKB: 1024,
        strict: false,
      },
      configPath: null,
    };
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (e) {
    throw new Error(
      `Invalid JSON in ${resolvedPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config in ${resolvedPath} must be a JSON object.`);
  }

  /** @type {Record<string, "error" | "warn" | "off">} */
  const rules = {};
  if (raw.rules !== undefined) {
    if (!raw.rules || typeof raw.rules !== "object" || Array.isArray(raw.rules)) {
      throw new Error(`Config "rules" in ${resolvedPath} must be an object.`);
    }
    for (const [k, v] of Object.entries(raw.rules)) {
      if (typeof v !== "string" || !VALID_SEVERITIES.has(v)) {
        throw new Error(
          `Invalid severity "${String(v)}" for rule "${k}" in ${resolvedPath} (expected "error", "warn", or "off").`,
        );
      }
      rules[k] = /** @type {"error" | "warn" | "off"} */ (v);
    }
  }

  const ignoreRules = Array.isArray(raw.ignoreRules)
    ? raw.ignoreRules.filter(
        /** @param {unknown} x @returns {x is string} */
        (x) => typeof x === "string" && x.trim().length > 0,
      )
    : [];

  const ignoreFiles = Array.isArray(raw.ignoreFiles)
    ? raw.ignoreFiles.filter(
        /** @param {unknown} x @returns {x is string} */
        (x) => typeof x === "string" && x.trim().length > 0,
      )
    : [];

  const includeTests =
    typeof raw.includeTests === "boolean" ? raw.includeTests : false;

  const maxFileSizeKB =
    typeof raw.maxFileSizeKB === "number" &&
    Number.isFinite(raw.maxFileSizeKB) &&
    raw.maxFileSizeKB > 0
      ? raw.maxFileSizeKB
      : 1024;

  const strict = typeof raw.strict === "boolean" ? raw.strict : false;

  return {
    config: {
      rules,
      ignoreRules,
      ignoreFiles,
      includeTests,
      maxFileSizeKB,
      strict,
    },
    configPath: resolvedPath,
  };
}
