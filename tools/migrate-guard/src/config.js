// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {"auto" | "postgres" | "mysql" | "sqlite"} Dialect
 * @typedef {{
 *   dialect: Dialect,
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   migrationDirs: string[],
 *   maxFileSizeKB: number,
 *   strict: boolean,
 *   allowImmutableCheck: boolean,
 * }} MigrateGuardConfig
 */

/** @type {Set<string>} */
export const VALID_DIALECTS = new Set(["auto", "postgres", "mysql", "sqlite"]);

/** @type {MigrateGuardConfig} */
export const DEFAULT_CONFIG = {
  dialect: "auto",
  ignoreRules: [],
  ignoreFiles: [],
  migrationDirs: [],
  maxFileSizeKB: 1024,
  strict: false,
  allowImmutableCheck: true,
};

export const STARTER_CONFIG =
  JSON.stringify(
    {
      dialect: "auto",
      ignoreRules: [],
      ignoreFiles: ["**/fixtures/**", "**/seeds/**"],
      migrationDirs: [],
      maxFileSizeKB: 1024,
      strict: false,
      allowImmutableCheck: true,
    },
    null,
    2,
  ) + "\n";

/**
 * Load `.migrate-guard.json` from `cwd` or an explicit `configPath`.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: MigrateGuardConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.join(cwd, ".migrate-guard.json");

  if (!fs.existsSync(resolved)) {
    if (configPath) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return {
      config: {
        ...DEFAULT_CONFIG,
        ignoreRules: [...DEFAULT_CONFIG.ignoreRules],
        ignoreFiles: [...DEFAULT_CONFIG.ignoreFiles],
        migrationDirs: [...DEFAULT_CONFIG.migrationDirs],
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

  let dialect = DEFAULT_CONFIG.dialect;
  if (typeof parsed.dialect === "string") {
    if (!VALID_DIALECTS.has(parsed.dialect)) {
      throw new Error(
        `Invalid dialect "${parsed.dialect}" in ${resolved}. Expected one of: auto, postgres, mysql, sqlite.`,
      );
    }
    dialect = /** @type {Dialect} */ (parsed.dialect);
  }

  /** @type {MigrateGuardConfig} */
  const config = {
    dialect,
    ignoreRules: Array.isArray(parsed.ignoreRules)
      ? parsed.ignoreRules.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreRules],
    ignoreFiles: Array.isArray(parsed.ignoreFiles)
      ? parsed.ignoreFiles.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreFiles],
    migrationDirs: Array.isArray(parsed.migrationDirs)
      ? parsed.migrationDirs.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.migrationDirs],
    maxFileSizeKB:
      typeof parsed.maxFileSizeKB === "number" && parsed.maxFileSizeKB > 0
        ? parsed.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    strict: typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
    allowImmutableCheck:
      typeof parsed.allowImmutableCheck === "boolean"
        ? parsed.allowImmutableCheck
        : DEFAULT_CONFIG.allowImmutableCheck,
  };

  return { config, configFile: resolved };
}
