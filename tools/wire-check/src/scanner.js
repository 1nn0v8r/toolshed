// @ts-check
import fs from "node:fs";
import path from "node:path";
import { matchesAnyGlob } from "./config.js";

export const CODE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
]);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "out",
  "target",
  ".venv",
  "venv",
  "__pycache__",
]);

/**
 * @typedef {object} PackageManifest
 * @property {string} dir Rel POSIX dir ("" for root, "tools/foo" for subpackage)
 * @property {string} file Rel POSIX path to package.json
 * @property {Record<string, unknown>} data Parsed package.json object
 *
 * @typedef {object} TsConfigInfo
 * @property {string} dir Rel POSIX dir
 * @property {string} file Rel POSIX path to tsconfig/jsconfig
 * @property {string | undefined} baseUrl Rel POSIX dir for baseUrl
 * @property {string | undefined} outDir Rel POSIX dir for outDir
 * @property {string | undefined} rootDir Rel POSIX dir for rootDir
 * @property {Record<string, string[]>} paths Map of alias -> target patterns
 *
 * @typedef {object} ScannedProject
 * @property {string} rootDir
 * @property {string[]} codeFiles All JS/TS source files (POSIX rel paths)
 * @property {Set<string>} allFiles All non-ignored files in the project (POSIX rel paths)
 * @property {PackageManifest[]} packages
 * @property {TsConfigInfo[]} tsConfigs
 * @property {string[]} workflowFiles
 * @property {string[]} mcpConfigFiles
 */

/**
 * Normalize a path to POSIX forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosix(p) {
  return p.replace(/\\/g, "/");
}

/**
 * Join two POSIX relative paths cleanly.
 * @param {string} baseDir
 * @param {string} rel
 * @returns {string}
 */
export function joinPosix(baseDir, rel) {
  const joined = baseDir ? path.posix.join(baseDir, rel) : path.posix.normalize(rel);
  return joined.replace(/^\.\//, "");
}

/**
 * Strip JSONC comments and trailing commas so tsconfig/jsconfig parses cleanly.
 * @param {string} raw
 * @returns {string}
 */
function stripJsonComments(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
    } else {
      out += ch;
    }
  }

  // Remove trailing commas outside strings
  return out.replace(/,\s*([}\]])/g, "$1");
}

/**
 * Parse .gitignore lines into simple glob patterns for scanner skipping.
 * @param {string} rootDir
 * @returns {string[]}
 */
function readGitignorePatterns(rootDir) {
  const gitignorePath = path.join(rootDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) return [];
  const patterns = [];
  try {
    const lines = fs.readFileSync(gitignorePath, "utf8").split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      let p = line.replace(/^\.\//, "");
      if (p.endsWith("/")) {
        const clean = p.slice(0, -1).replace(/^\//, "");
        patterns.push(`${clean}/**`, `**/${clean}/**`);
      } else if (p.startsWith("/")) {
        const clean = p.slice(1);
        patterns.push(clean, `${clean}/**`);
      } else if (!p.includes("/")) {
        patterns.push(p, `**/${p}`, `**/${p}/**`);
      } else {
        patterns.push(p, `${p}/**`);
      }
    }
  } catch {
    return [];
  }
  return patterns;
}

/**
 * Parse a tsconfig.json or jsconfig.json file if valid.
 * @param {string} absPath
 * @param {string} relPath
 * @returns {TsConfigInfo | null}
 */
function readTsConfig(absPath, relPath) {
  try {
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = JSON.parse(stripJsonComments(raw));
    if (!parsed || typeof parsed !== "object") return null;
    const compiler =
      parsed.compilerOptions && typeof parsed.compilerOptions === "object"
        ? parsed.compilerOptions
        : {};
    const dir = path.posix.dirname(relPath) === "." ? "" : path.posix.dirname(relPath);

    let baseUrl;
    if (typeof compiler.baseUrl === "string" && compiler.baseUrl.trim()) {
      baseUrl = joinPosix(dir, compiler.baseUrl.trim()).replace(/\/$/, "");
    }
    let outDir;
    if (typeof compiler.outDir === "string" && compiler.outDir.trim()) {
      outDir = joinPosix(dir, compiler.outDir.trim()).replace(/\/$/, "");
    }
    let rootDirCfg;
    if (typeof compiler.rootDir === "string" && compiler.rootDir.trim()) {
      rootDirCfg = joinPosix(dir, compiler.rootDir.trim()).replace(/\/$/, "");
    }

    /** @type {Record<string, string[]>} */
    const paths = {};
    if (compiler.paths && typeof compiler.paths === "object") {
      for (const [k, v] of Object.entries(compiler.paths)) {
        if (Array.isArray(v)) {
          paths[k] = v.map((item) => String(item));
        }
      }
    }

    return {
      dir,
      file: relPath,
      baseUrl,
      outDir,
      rootDir: rootDirCfg,
      paths,
    };
  } catch {
    return null;
  }
}

/**
 * Walk a repository to discover code files, package manifests, tsconfigs, and CI workflows.
 * @param {string} rootDir
 * @param {string[]} [extraIgnore]
 * @returns {ScannedProject}
 */
export function scanProject(rootDir, extraIgnore = []) {
  const ignorePatterns = [...readGitignorePatterns(rootDir), ...extraIgnore];
  /** @type {string[]} */
  const codeFiles = [];
  /** @type {Set<string>} */
  const allFiles = new Set();
  /** @type {PackageManifest[]} */
  const packages = [];
  /** @type {TsConfigInfo[]} */
  const tsConfigs = [];
  /** @type {string[]} */
  const workflowFiles = [];
  /** @type {string[]} */
  const mcpConfigFiles = [];

  /**
   * Recursive directory walk.
   * @param {string} absDir
   * @param {string} relDir
   */
  function walk(absDir, relDir) {
    /** @type {fs.Dirent[]} */
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const name = entry.name;
      const relPath = relDir ? `${relDir}/${name}` : name;
      const absPath = path.join(absDir, name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        if (matchesAnyGlob(`${relPath}/`, ignorePatterns) || matchesAnyGlob(relPath, ignorePatterns)) {
          continue;
        }
        walk(absPath, relPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (matchesAnyGlob(relPath, ignorePatterns)) continue;

      allFiles.add(relPath);

      if (name === "package.json") {
        try {
          const data = JSON.parse(fs.readFileSync(absPath, "utf8"));
          if (data && typeof data === "object") {
            packages.push({
              dir: relDir,
              file: relPath,
              data: /** @type {Record<string, unknown>} */ (data),
            });
          }
        } catch {
          // Skip malformed package.json
        }
        continue;
      }

      if (name === "tsconfig.json" || name === "jsconfig.json") {
        const cfg = readTsConfig(absPath, relPath);
        if (cfg) tsConfigs.push(cfg);
        continue;
      }

      if (
        (relPath.startsWith(".github/workflows/") || relPath.startsWith(".github/actions/")) &&
        (name.endsWith(".yml") || name.endsWith(".yaml"))
      ) {
        workflowFiles.push(relPath);
        continue;
      }

      if (name === ".mcp.json" || name === "mcp.json") {
        mcpConfigFiles.push(relPath);
        continue;
      }

      const ext = path.posix.extname(name).toLowerCase();
      if (CODE_EXTENSIONS.has(ext) && !looksGenerated(fs.readFileSync(absPath, "utf8"))) {
        codeFiles.push(relPath);
      }
    }
  }

  walk(rootDir, "");

  return {
    rootDir,
    codeFiles,
    allFiles,
    packages,
    tsConfigs,
    workflowFiles,
    mcpConfigFiles,
  };
}

/**
 * True for bundled or minified output: most of the text sits in very long lines of code.
 * A source file that only embeds one long data string does not count.
 * @param {string} text
 * @returns {boolean}
 */
function looksGenerated(text) {
  if (text.length < 2000) return false;
  let packed = 0;
  for (const line of text.split("\n")) {
    if (line.length > 1000 && (line.match(/[;{}]/g) ?? []).length >= 20) packed += line.length;
  }
  return packed > text.length / 2;
}
