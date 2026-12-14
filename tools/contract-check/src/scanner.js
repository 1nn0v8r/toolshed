// @ts-check
import fs from "node:fs";
import path from "node:path";

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  "coverage",
  ".cache",
]);

const CODE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".go",
]);

const SPEC_FILENAMES = new Set([
  "openapi.json",
  "openapi.yaml",
  "openapi.yml",
  "swagger.json",
  "swagger.yaml",
  "swagger.yml",
]);

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB cap per source/spec file

/**
 * Convert a basic glob pattern to a RegExp matching POSIX relative paths.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegex(glob) {
  const norm = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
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
    } else if ("\\.^$+()[]{}|".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

/**
 * Check if a relative POSIX path matches any glob pattern.
 * @param {string} relPath
 * @param {RegExp[]} patterns
 * @returns {boolean}
 */
export function matchesAnyGlob(relPath, patterns) {
  const norm = relPath.replace(/\\/g, "/");
  return patterns.some((re) => re.test(norm));
}

/**
 * Read simple ignore patterns from `.gitignore` at rootDir.
 * @param {string} rootDir
 * @returns {RegExp[]}
 */
function loadGitignorePatterns(rootDir) {
  const giPath = path.join(rootDir, ".gitignore");
  if (!fs.existsSync(giPath)) return [];
  const lines = fs.readFileSync(giPath, "utf8").split(/\r?\n/);
  /** @type {RegExp[]} */
  const patterns = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const cleaned = line.replace(/^\//, "").replace(/\/$/, "");
    if (!cleaned) continue;
    if (cleaned.includes("/")) {
      patterns.push(globToRegex(cleaned));
      patterns.push(globToRegex(`${cleaned}/**`));
    } else {
      patterns.push(globToRegex(`**/${cleaned}`));
      patterns.push(globToRegex(`**/${cleaned}/**`));
    }
  }
  return patterns;
}

/**
 * @typedef {Object} ScannedFiles
 * @property {string[]} codeFiles   Relative POSIX paths of code/UI files
 * @property {string[]} specFiles   Relative POSIX paths of OpenAPI/Swagger files
 */

/**
 * Walk `rootDir` collecting source files and OpenAPI/Swagger specs.
 * @param {string} rootDir
 * @param {string[]} ignoreGlobs
 * @param {string[]} explicitSpecs
 * @returns {ScannedFiles}
 */
export function scanProjectFiles(rootDir, ignoreGlobs = [], explicitSpecs = []) {
  const ignorePatterns = [
    ...loadGitignorePatterns(rootDir),
    ...ignoreGlobs.map(globToRegex),
  ];

  /** @type {string[]} */
  const codeFiles = [];
  /** @type {string[]} */
  const specFiles = [];
  const seenSpecs = new Set();

  for (const spec of explicitSpecs) {
    const abs = path.resolve(rootDir, spec);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      seenSpecs.add(rel);
      specFiles.push(rel);
    }
  }

  /**
   * @param {string} absDir
   * @param {string} relDir
   */
  function walk(absDir, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        if (matchesAnyGlob(rel, ignorePatterns)) continue;
        walk(path.join(absDir, entry.name), rel);
        continue;
      }

      if (!entry.isFile()) continue;
      if (matchesAnyGlob(rel, ignorePatterns)) continue;

      const lower = entry.name.toLowerCase();
      const absFile = path.join(absDir, entry.name);
      let stat;
      try {
        stat = fs.statSync(absFile);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;

      if (SPEC_FILENAMES.has(lower) || /(?:^|\/)(?:openapi|swagger)[^/]*\.(?:json|ya?ml)$/i.test(rel)) {
        if (!seenSpecs.has(rel)) {
          seenSpecs.add(rel);
          specFiles.push(rel);
        }
        continue;
      }

      const ext = path.extname(lower);
      if (CODE_EXTENSIONS.has(ext) && !looksGenerated(fs.readFileSync(absFile, "utf8"))) {
        codeFiles.push(rel);
      }
    }
  }

  walk(rootDir, "");
  return { codeFiles, specFiles };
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
