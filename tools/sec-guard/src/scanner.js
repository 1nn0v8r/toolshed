// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scanTextForSecurity } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 * @typedef {import("./rules.js").Language} Language
 * @typedef {import("./config.js").SecGuardConfig} SecGuardConfig
 */

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".turbo",
]);

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const PY_EXTENSIONS = new Set([".py"]);
const TEST_DIR_NAMES = new Set(["test", "tests", "__tests__", "spec", "specs"]);

/**
 * Normalize path separators to forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosixPath(p) {
  return p.split(path.sep).join("/");
}

/**
 * Detect supported language for a file path, or null if unsupported/generated.
 * @param {string} filePath
 * @returns {Language | null}
 */
export function detectLanguage(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".min.js") || lower.endsWith(".min.mjs") || lower.endsWith(".d.ts")) {
    return null;
  }
  const ext = path.posix.extname(toPosixPath(lower));
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (PY_EXTENSIONS.has(ext)) return "py";
  return null;
}

/**
 * Check whether a relative POSIX path looks like a test file.
 * @param {string} relPosix
 * @returns {boolean}
 */
export function isTestFile(relPosix) {
  const base = path.posix.basename(relPosix);
  if (
    /\.(?:test|spec)\.[^.]+$/i.test(base) ||
    /_test\.[^.]+$/i.test(base) ||
    /^test_.*\.py$/i.test(base)
  ) {
    return true;
  }
  const parts = relPosix.split("/");
  return parts.slice(0, -1).some((part) => TEST_DIR_NAMES.has(part.toLowerCase()));
}

/**
 * Convert a simple glob pattern to a RegExp.
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegex(glob) {
  const normalized = toPosixPath(glob).replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out);
}

/**
 * @param {string} relPosix
 * @param {string[]} patterns
 * @returns {boolean}
 */
function isIgnoredByGlob(relPosix, patterns) {
  for (const pat of patterns) {
    if (globToRegex(pat).test(relPosix)) return true;
  }
  return false;
}

/**
 * Run a git command and return NUL-delimited file entries.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string[]}
 */
function gitNullList(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.error) throw new Error(`Failed to run git: ${res.error.message}`);
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || "").trim() || `git ${args[0]} failed`;
    throw new Error(msg);
  }
  return (res.stdout || "").split("\0").filter(Boolean);
}

/**
 * Resolve git repository top-level directory for `cwd`.
 * @param {string} cwd
 * @returns {string}
 */
function getGitRoot(cwd) {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (res.error || res.status !== 0) {
    throw new Error("Not inside a git repository (required for --staged, --changed, or --diff).");
  }
  return path.resolve(res.stdout.trim());
}

/**
 * Commit to compare with for `--diff <ref>`: where this branch left <ref>, so newer commits on <ref>
 * are not reported as changes. Uncommitted work is compared too.
 * @param {string} cwd
 * @param {string} ref
 * @returns {string}
 */
function diffBase(cwd, ref) {
  if (ref.includes("..")) return ref;
  const res = spawnSync("git", ["merge-base", ref, "HEAD"], { cwd, encoding: "utf8" });
  return (res.status === 0 && res.stdout.trim()) || ref;
}

/**
 * Recursively walk source files under `dir`.
 * @param {string} rootDir
 * @param {string} dir
 * @param {string[]} ignoreGlobs
 * @param {boolean} includeTests
 * @param {string[]} out
 */
function walkSourceFiles(rootDir, dir, ignoreGlobs, includeTests, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relDir = toPosixPath(path.relative(rootDir, abs));
      if (isIgnoredByGlob(relDir, ignoreGlobs) || isIgnoredByGlob(`${relDir}/`, ignoreGlobs)) {
        continue;
      }
      walkSourceFiles(rootDir, abs, ignoreGlobs, includeTests, out);
    } else if (entry.isFile()) {
      if (!detectLanguage(entry.name)) continue;
      const relPosix = toPosixPath(path.relative(rootDir, abs));
      if (!includeTests && isTestFile(relPosix)) continue;
      if (isIgnoredByGlob(relPosix, ignoreGlobs)) continue;
      out.push(abs);
    }
  }
}

/**
 * Scan repository or explicit targets for security vulnerabilities.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   staged?: boolean,
 *   changed?: boolean,
 *   diffRef?: string,
 *   includeTests?: boolean,
 *   config: SecGuardConfig,
 *   extraIgnoreRules?: string[],
 * }} opts
 * @returns {{
 *   findings: Finding[],
 *   scannedFiles: number,
 *   skippedGenerated: number,
 *   skippedLarge: string[],
 *   modeLabel: string,
 * }}
 */
export function scanRepository(opts) {
  const { cwd, targets, staged, changed, diffRef, config, extraIgnoreRules = [] } = opts;
  const includeTests = opts.includeTests ?? config.includeTests;
  const ignoreRules = new Set([...config.ignoreRules, ...extraIgnoreRules]);
  const maxBytes = config.maxFileSizeKB * 1024;

  /** @type {string[]} */
  const candidateAbs = [];
  let baseDir = cwd;
  let modeLabel = "repo scan";

  if (staged || changed || diffRef) {
    const gitRoot = getGitRoot(cwd);
    baseDir = gitRoot;
    /** @type {Set<string>} */
    const relSet = new Set();

    if (staged) {
      modeLabel = "staged";
      for (const f of gitNullList(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])) {
        relSet.add(f);
      }
    } else if (changed) {
      modeLabel = "changed";
      for (const f of gitNullList(gitRoot, ["diff", "--name-only", "--diff-filter=ACMR", "-z"])) {
        relSet.add(f);
      }
      for (const f of gitNullList(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])) {
        relSet.add(f);
      }
      for (const f of gitNullList(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z"])) {
        relSet.add(f);
      }
    } else if (diffRef) {
      modeLabel = `diff ${diffRef}`;
      for (const f of gitNullList(gitRoot, ["diff", "--name-only", "--diff-filter=ACMR", "-z", diffBase(gitRoot, diffRef)])) {
        relSet.add(f);
      }
      if (!diffRef.includes("..")) {
        for (const f of gitNullList(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z"])) {
          relSet.add(f);
        }
      }
    }

    for (const rel of [...relSet].sort()) {
      const abs = path.resolve(gitRoot, rel);
      const relPosix = toPosixPath(path.relative(gitRoot, abs));
      if (!detectLanguage(relPosix)) continue;
      if (!includeTests && isTestFile(relPosix)) continue;
      if (isIgnoredByGlob(relPosix, config.ignoreFiles)) continue;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        candidateAbs.push(abs);
      }
    }
  } else if (targets.length > 0) {
    modeLabel = "targeted scan";
    for (const t of targets) {
      const abs = path.resolve(cwd, t);
      if (!fs.existsSync(abs)) {
        throw new Error(`Target path does not exist: ${t}`);
      }
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        walkSourceFiles(cwd, abs, config.ignoreFiles, includeTests, candidateAbs);
      } else if (stat.isFile()) {
        if (detectLanguage(abs)) candidateAbs.push(abs);
      }
    }
  } else {
    walkSourceFiles(cwd, cwd, config.ignoreFiles, includeTests, candidateAbs);
  }

  const uniqueFiles = [...new Set(candidateAbs)];
  /** @type {Finding[]} */
  const findings = [];
  /** @type {string[]} */
  const skippedLarge = [];
  let scannedFiles = 0;
  let skippedGenerated = 0;

  for (const abs of uniqueFiles) {
    const relPosix = toPosixPath(path.relative(baseDir, abs));
    const language = detectLanguage(abs);
    if (!language) continue;
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > maxBytes) {
      skippedLarge.push(relPosix);
      continue;
    }
    const text = fs.readFileSync(abs, "utf8");
    if (looksGenerated(text)) {
      skippedGenerated += 1;
      continue;
    }
    scannedFiles += 1;
    findings.push(...scanTextForSecurity(text, { file: relPosix, language, ignoreRules }));
  }

  findings.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column
  );

  return { findings, scannedFiles, skippedLarge, skippedGenerated, modeLabel };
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
