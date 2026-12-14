// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "vendor",
  ".gradle",
]);

const SUPPORTED_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".kt",
  ".swift",
]);

/**
 * Convert OS path separators to forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosix(p) {
  return p.split(path.sep).join("/");
}

/**
 * Check if a file extension is supported for duplication analysis.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isSupportedSourceFile(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".min.js") || lower.endsWith(".min.css")) {
    return false;
  }
  const ext = path.posix.extname(lower);
  return SUPPORTED_EXTS.has(ext);
}

/**
 * Heuristic check for test files across JS/TS/Python/Go/Rust/Java/Ruby.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isTestFile(relPath) {
  const p = toPosix(relPath).toLowerCase();
  if (/(^|\/)(test|tests|__tests__|spec|specs)\//.test(p)) return true;
  const base = path.posix.basename(p);
  if (/\.(test|spec)\.[a-z0-9]+$/.test(base)) return true;
  if (/_test\.(go|py|rs|rb|js|ts)$/.test(base)) return true;
  if (/^test_.*\.py$/.test(base)) return true;
  return false;
}

/**
 * Compile a simple glob pattern to a RegExp (zero dependencies).
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegex(pattern) {
  let norm = toPosix(pattern).replace(/^\.\//, "");
  if (norm.endsWith("/")) norm += "**";
  let rx = "";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        rx += "(?:.*/)?";
        i += 3;
      } else {
        rx += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      rx += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      rx += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      rx += "\\" + ch;
      i += 1;
    } else {
      rx += ch;
      i += 1;
    }
  }
  return new RegExp("^" + rx + "$");
}

/**
 * Check whether a relative POSIX path matches any configured ignore glob.
 * @param {string} relPath
 * @param {RegExp[]} compiledGlobs
 * @returns {boolean}
 */
export function isIgnoredPath(relPath, compiledGlobs) {
  const norm = toPosix(relPath);
  for (const rx of compiledGlobs) {
    if (rx.test(norm)) return true;
  }
  return false;
}

/**
 * Run a git command synchronously inside `cwd`.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ ok: boolean, stdout: string, stderr: string }}
 */
export function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

/**
 * Check if `cwd` is inside a git working tree.
 * @param {string} cwd
 * @returns {boolean}
 */
export function isGitRepo(cwd) {
  return runGit(cwd, ["rev-parse", "--is-inside-work-tree"]).ok;
}

/**
 * Recursively walk `dir` skipping common build/dependency directories.
 * @param {string} root
 * @param {string} current
 * @param {string[]} acc
 */
function walkDir(root, current, acc) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDir(root, full, acc);
    } else if (entry.isFile()) {
      acc.push(toPosix(path.relative(root, full)));
    }
  }
}

/**
 * List candidate source files in `cwd` (respecting `.gitignore` when inside git).
 * @param {string} cwd
 * @param {{
 *   targets?: string[],
 *   ignoreFiles?: string[],
 *   ignoreTests?: boolean,
 *   maxFileSizeKB?: number,
 * }} opts
 * @returns {{ files: string[], skippedLarge: string[] }}
 */
export function collectSourceFiles(cwd, opts = {}) {
  const compiledGlobs = (opts.ignoreFiles ?? []).map(globToRegex);
  const maxBytes = (opts.maxFileSizeKB ?? 512) * 1024;
  const targets = (opts.targets ?? []).map((t) => path.resolve(cwd, t));

  /** @type {string[]} */
  let rawPaths = [];

  if (isGitRepo(cwd)) {
    const ls = runGit(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (ls.ok) {
      rawPaths = ls.stdout.split("\0").filter(Boolean);
    }
  }

  if (rawPaths.length === 0) {
    walkDir(cwd, cwd, rawPaths);
  }

  // Deduplicate and sort deterministically.
  const unique = Array.from(new Set(rawPaths.map(toPosix))).sort();
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const skippedLarge = [];

  for (const rel of unique) {
    if (!isSupportedSourceFile(rel)) continue;
    if (opts.ignoreTests && isTestFile(rel)) continue;
    if (isIgnoredPath(rel, compiledGlobs)) continue;

    const abs = path.resolve(cwd, rel);
    if (targets.length > 0) {
      const matchesTarget = targets.some((t) => {
        if (abs === t) return true;
        const prefix = t.endsWith(path.sep) ? t : t + path.sep;
        return abs.startsWith(prefix);
      });
      if (!matchesTarget) continue;
    }

    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > maxBytes) {
      skippedLarge.push(rel);
      continue;
    }
    files.push(rel);
  }

  return { files, skippedLarge };
}

/**
 * Parse unified diff `-U0` hunk line ranges per file.
 * Returns map of POSIX relPath -> array of [startLine, endLine] inclusive (or null for whole-file).
 * @param {string} diffOutput
 * @returns {Map<string, Array<[number, number]>>}
 */
export function parseDiffHunks(diffOutput) {
  /** @type {Map<string, Array<[number, number]>>} */
  const map = new Map();
  let currentFile = null;

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = toPosix(line.slice(6).trim());
      if (!map.has(currentFile)) map.set(currentFile, []);
    } else if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
    } else if (currentFile && line.startsWith("@@ ")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        if (count > 0) {
          const ranges = map.get(currentFile);
          if (ranges) ranges.push([start, start + count - 1]);
        }
      }
    }
  }
  return map;
}

/** Paths relative to the scanned folder, with fixed prefixes whatever the user's git config says. */
const DIFF_ARGS = [
  "-c", "core.quotepath=off", "diff", "--relative", "-U0", "--diff-filter=ACMR", "--src-prefix=a/", "--dst-prefix=b/",
];

/**
 * Add files git does not track yet; every line in them is new.
 * @param {string} cwd
 * @param {Map<string, Array<[number, number]> | null>} fileRanges
 */
function addUntracked(cwd, fileRanges) {
  const untracked = runGit(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (!untracked.ok) return;
  for (const raw of untracked.stdout.split("\0").filter(Boolean)) {
    const f = toPosix(raw);
    if (!fileRanges.has(f)) fileRanges.set(f, null);
  }
}

/**
 * Resolve changed files and changed line ranges for `--staged`, `--changed`, or `--base <ref>`.
 * @param {string} cwd
 * @param {{ staged?: boolean, changed?: boolean, base?: string | null }} opts
 * @returns {{ active: boolean, modeLabel: string, fileRanges: Map<string, Array<[number, number]> | null> }}
 */
export function getDiffFocus(cwd, opts) {
  /** @type {Map<string, Array<[number, number]> | null>} */
  const fileRanges = new Map();

  if (!opts.staged && !opts.changed && !opts.base) {
    return { active: false, modeLabel: "repo scan", fileRanges };
  }

  if (!isGitRepo(cwd)) {
    throw new Error("Git diff flags (--staged, --changed, --base) require a git repository.");
  }

  if (opts.staged) {
    const diff = runGit(cwd, [...DIFF_ARGS, "--cached"]);
    if (!diff.ok) throw new Error(`git diff --cached failed: ${diff.stderr}`);
    for (const [f, ranges] of parseDiffHunks(diff.stdout)) {
      fileRanges.set(f, ranges.length > 0 ? ranges : null);
    }
    return { active: true, modeLabel: "staged diff", fileRanges };
  }

  if (opts.base) {
    // Compare with where this branch left <ref>, uncommitted work included.
    const ranged = opts.base.includes("..");
    const mergeBase = ranged ? "" : runGit(cwd, ["merge-base", opts.base, "HEAD"]).stdout.trim();
    const diff = runGit(cwd, [...DIFF_ARGS, mergeBase || opts.base]);
    if (!diff.ok) {
      throw new Error(`git diff against '${opts.base}' failed: ${diff.stderr.trim()}`);
    }
    for (const [f, ranges] of parseDiffHunks(diff.stdout)) {
      fileRanges.set(f, ranges.length > 0 ? ranges : null);
    }
    if (!ranged) addUntracked(cwd, fileRanges);
    return { active: true, modeLabel: `diff vs ${opts.base}`, fileRanges };
  }

  // --changed: unstaged + staged + untracked
  const diff = runGit(cwd, [...DIFF_ARGS, "HEAD"]);
  if (diff.ok) {
    for (const [f, ranges] of parseDiffHunks(diff.stdout)) {
      fileRanges.set(f, ranges.length > 0 ? ranges : null);
    }
  }
  addUntracked(cwd, fileRanges);
  return { active: true, modeLabel: "working tree changes", fileRanges };
}
