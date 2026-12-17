// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {"exact" | "structural"} CloneMode
 *
 * @typedef {{
 *   minLines: number,
 *   minTokens: number,
 *   threshold: number,
 *   mode: CloneMode,
 *   near: boolean | null,
 *   ignoreImports: boolean,
 *   ignoreTests: boolean,
 *   ignoreFiles: string[],
 *   ignoreRules: string[],
 *   maxFileSizeKB: number,
 *   maxClones: number | null,
 *   maxDuplicationPct: number | null,
 *   strict: boolean,
 * }} DupCheckConfig
 */

/** @type {DupCheckConfig} */
export const DEFAULT_CONFIG = {
  minLines: 6,
  minTokens: 50,
  threshold: 85,
  mode: "structural",
  near: null,
  ignoreImports: true,
  ignoreTests: false,
  ignoreFiles: [],
  ignoreRules: [],
  maxFileSizeKB: 512,
  maxClones: null,
  maxDuplicationPct: null,
  strict: false,
};

export const STARTER_CONFIG =
  JSON.stringify(
    {
      minLines: 6,
      minTokens: 50,
      threshold: 85,
      mode: "structural",
      ignoreImports: true,
      ignoreTests: false,
      ignoreFiles: ["dist/**", "build/**", "test/fixtures/**"],
      ignoreRules: [],
      maxFileSizeKB: 512,
      strict: false,
    },
    null,
    2,
  ) + "\n";

/**
 * Normalize raw config object into a validated DupCheckConfig.
 * @param {Record<string, unknown>} raw
 * @returns {DupCheckConfig}
 */
function normalizeConfig(raw) {
  return {
    minLines:
      typeof raw.minLines === "number" && Number.isInteger(raw.minLines) && raw.minLines >= 2
        ? raw.minLines
        : DEFAULT_CONFIG.minLines,
    minTokens:
      typeof raw.minTokens === "number" && Number.isInteger(raw.minTokens) && raw.minTokens >= 10
        ? raw.minTokens
        : DEFAULT_CONFIG.minTokens,
    threshold:
      typeof raw.threshold === "number" && raw.threshold >= 50 && raw.threshold <= 100
        ? raw.threshold
        : DEFAULT_CONFIG.threshold,
    mode: raw.mode === "exact" || raw.mode === "structural" ? raw.mode : DEFAULT_CONFIG.mode,
    near: typeof raw.near === "boolean" ? raw.near : DEFAULT_CONFIG.near,
    ignoreImports:
      typeof raw.ignoreImports === "boolean" ? raw.ignoreImports : DEFAULT_CONFIG.ignoreImports,
    ignoreTests:
      typeof raw.ignoreTests === "boolean" ? raw.ignoreTests : DEFAULT_CONFIG.ignoreTests,
    ignoreFiles: Array.isArray(raw.ignoreFiles)
      ? raw.ignoreFiles.filter((x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreFiles],
    ignoreRules: Array.isArray(raw.ignoreRules)
      ? raw.ignoreRules.filter((x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreRules],
    maxFileSizeKB:
      typeof raw.maxFileSizeKB === "number" && raw.maxFileSizeKB > 0
        ? raw.maxFileSizeKB
        : DEFAULT_CONFIG.maxFileSizeKB,
    maxClones:
      typeof raw.maxClones === "number" && Number.isInteger(raw.maxClones) && raw.maxClones >= 0
        ? raw.maxClones
        : DEFAULT_CONFIG.maxClones,
    maxDuplicationPct:
      typeof raw.maxDuplicationPct === "number" &&
      raw.maxDuplicationPct >= 0 &&
      raw.maxDuplicationPct <= 100
        ? raw.maxDuplicationPct
        : DEFAULT_CONFIG.maxDuplicationPct,
    strict: typeof raw.strict === "boolean" ? raw.strict : DEFAULT_CONFIG.strict,
  };
}

/**
 * Load `.dup-check.json` (or `package.json` `"dup-check"` key) from `cwd`.
 * @param {string} cwd
 * @param {string | undefined} configPath
 * @returns {{ config: DupCheckConfig, configFile: string | null }}
 */
export function loadConfig(cwd, configPath) {
  const explicit = configPath ? path.resolve(cwd, configPath) : null;
  const rcPath = path.join(cwd, ".dup-check.json");

  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`Config file not found: ${explicit}`);
    }
    const parsed = parseJsonObject(explicit);
    return { config: normalizeConfig(parsed), configFile: explicit };
  }

  if (fs.existsSync(rcPath)) {
    const parsed = parseJsonObject(rcPath);
    return { config: normalizeConfig(parsed), configFile: rcPath };
  }

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg && typeof pkg === "object" && pkg["dup-check"] && typeof pkg["dup-check"] === "object") {
        return { config: normalizeConfig(pkg["dup-check"]), configFile: pkgPath };
      }
    } catch {
      // Ignore malformed package.json during config discovery
    }
  }

  return { config: { ...DEFAULT_CONFIG }, configFile: null };
}

/**
 * Parse a JSON file and ensure top-level value is a plain object.
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
function parseJsonObject(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config in ${filePath} must be a JSON object.`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}
