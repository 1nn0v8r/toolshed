// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   maxTokens: number,
 *   contextLines: number,
 *   includeWarnings: boolean,
 *   foldVendor: boolean,
 *   redact: boolean,
 *   stripTimestamps: boolean,
 *   quietPass: boolean,
 *   ignorePatterns: string[],
 * }} LogBriefConfig
 */

/** @type {LogBriefConfig} */
export const DEFAULT_CONFIG = {
  maxTokens: 1500,
  contextLines: 3,
  includeWarnings: true,
  foldVendor: true,
  redact: true,
  stripTimestamps: true,
  quietPass: false,
  ignorePatterns: [],
};

/**
 * Load optional .log-brief.json or "log-brief" key from package.json.
 * @param {string} cwd
 * @returns {LogBriefConfig}
 */
export function loadConfig(cwd) {
  /** @type {Partial<LogBriefConfig>} */
  let loaded = {};

  const rcPath = path.join(cwd, ".log-brief.json");
  if (fs.existsSync(rcPath)) {
    const parsed = JSON.parse(fs.readFileSync(rcPath, "utf8"));
    if (parsed && typeof parsed === "object") loaded = parsed;
  } else {
    const pkgPath = path.join(cwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg && typeof pkg["log-brief"] === "object" && pkg["log-brief"] !== null) {
          loaded = pkg["log-brief"];
        }
      } catch {
        // Ignore malformed package.json when looking for optional config.
      }
    }
  }

  return {
    maxTokens: typeof loaded.maxTokens === "number" && loaded.maxTokens >= 0 ? loaded.maxTokens : DEFAULT_CONFIG.maxTokens,
    contextLines: typeof loaded.contextLines === "number" && loaded.contextLines >= 0 ? loaded.contextLines : DEFAULT_CONFIG.contextLines,
    includeWarnings: typeof loaded.includeWarnings === "boolean" ? loaded.includeWarnings : DEFAULT_CONFIG.includeWarnings,
    foldVendor: typeof loaded.foldVendor === "boolean" ? loaded.foldVendor : DEFAULT_CONFIG.foldVendor,
    redact: typeof loaded.redact === "boolean" ? loaded.redact : DEFAULT_CONFIG.redact,
    stripTimestamps: typeof loaded.stripTimestamps === "boolean" ? loaded.stripTimestamps : DEFAULT_CONFIG.stripTimestamps,
    quietPass: typeof loaded.quietPass === "boolean" ? loaded.quietPass : DEFAULT_CONFIG.quietPass,
    ignorePatterns: Array.isArray(loaded.ignorePatterns)
      ? loaded.ignorePatterns.filter((x) => typeof x === "string")
      : DEFAULT_CONFIG.ignorePatterns,
  };
}
