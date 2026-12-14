// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   baseBranch: string,
 *   staleDays: number,
 *   ignoreRules: string[],
 *   ignoreFiles: string[],
 *   failOnCollision: boolean,
 *   strict: boolean,
 * }} WorktreeGuardConfig
 */

/** @type {WorktreeGuardConfig} */
export const DEFAULT_CONFIG = {
  baseBranch: "",
  staleDays: 14,
  ignoreRules: [],
  ignoreFiles: [],
  failOnCollision: true,
  strict: false,
};

export const STARTER_CONFIG =
  JSON.stringify(
    {
      baseBranch: "main",
      staleDays: 14,
      ignoreRules: [],
      ignoreFiles: ["dist/**", "coverage/**"],
      failOnCollision: true,
      strict: false,
    },
    null,
    2,
  ) + "\n";

/**
 * Load `.worktree-guard.json` from `repoRoot` (or `cwd`) or an explicit `configPath`.
 * @param {string} searchDir
 * @param {string | undefined} configPath
 * @returns {{ config: WorktreeGuardConfig, configFile: string | null }}
 */
export function loadConfig(searchDir, configPath) {
  const resolved = configPath
    ? path.resolve(searchDir, configPath)
    : path.join(searchDir, ".worktree-guard.json");

  if (!fs.existsSync(resolved)) {
    if (configPath) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return {
      config: {
        ...DEFAULT_CONFIG,
        ignoreRules: [...DEFAULT_CONFIG.ignoreRules],
        ignoreFiles: [...DEFAULT_CONFIG.ignoreFiles],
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

  /** @type {WorktreeGuardConfig} */
  const config = {
    baseBranch:
      typeof parsed.baseBranch === "string"
        ? parsed.baseBranch.trim()
        : DEFAULT_CONFIG.baseBranch,
    staleDays:
      typeof parsed.staleDays === "number" &&
      Number.isInteger(parsed.staleDays) &&
      parsed.staleDays >= 1
        ? parsed.staleDays
        : DEFAULT_CONFIG.staleDays,
    ignoreRules: Array.isArray(parsed.ignoreRules)
      ? parsed.ignoreRules.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreRules],
    ignoreFiles: Array.isArray(parsed.ignoreFiles)
      ? parsed.ignoreFiles.filter((/** @type {unknown} */ x) => typeof x === "string")
      : [...DEFAULT_CONFIG.ignoreFiles],
    failOnCollision:
      typeof parsed.failOnCollision === "boolean"
        ? parsed.failOnCollision
        : DEFAULT_CONFIG.failOnCollision,
    strict:
      typeof parsed.strict === "boolean" ? parsed.strict : DEFAULT_CONFIG.strict,
  };

  return { config, configFile: resolved };
}

/**
 * Convert a forward-slash glob pattern into a RegExp.
 * Supports `**`, `*`, and `?`.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegex(glob) {
  const normalized = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

/**
 * Check if a repo-relative path matches any glob pattern in `patterns`.
 * @param {string} relPath
 * @param {RegExp[]} compiledPatterns
 * @returns {boolean}
 */
export function isIgnoredPath(relPath, compiledPatterns) {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  for (const re of compiledPatterns) {
    if (re.test(normalized)) return true;
  }
  return false;
}
