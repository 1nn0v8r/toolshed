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
  ".venv",
  "venv",
  "target",
  "__pycache__",
  ".next",
  ".nuxt",
]);

/**
 * Convert a basic glob pattern (`**`, `*`, `?`) into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  const norm = pattern.replace(/\\/g, "/");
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
    } else if ("/.+^${}()|[]\\".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

/**
 * Return true if `relPath` matches any `ignoreFiles` glob.
 * @param {string} relPath
 * @param {string[]} ignoreFiles
 * @returns {boolean}
 */
export function isIgnoredFile(relPath, ignoreFiles) {
  const norm = relPath.replace(/\\/g, "/");
  for (const pat of ignoreFiles) {
    if (globToRegExp(pat).test(norm)) return true;
  }
  return false;
}

/**
 * Return true if `relPath` is a dependency manifest or script/CI file that can hold install commands.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isTargetFile(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const base = path.posix.basename(norm).toLowerCase();
  if (
    base === "package.json" ||
    base === "pyproject.toml" ||
    base === "cargo.toml" ||
    base === "go.mod" ||
    /^(?:requirements|constraints).*\.(?:txt|in)$/i.test(base)
  ) {
    return true;
  }
  if (/^dockerfile(?:\..+)?$/i.test(base) || base.endsWith(".sh")) {
    return true;
  }
  if (/^\.github\/workflows\/.+\.ya?ml$/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Run a git command in `cwd`. Returns null if git fails or not a repo.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string | null}
 */
export function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  return res.stdout ?? "";
}

/**
 * Walk `dir` recursively collecting target files relative to `cwd`.
 * @param {string} cwd
 * @param {string} dir
 * @param {string[]} out
 */
function walkDir(cwd, dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDir(cwd, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(cwd, full).replace(/\\/g, "/");
      if (isTargetFile(rel)) out.push(rel);
    }
  }
}

/**
 * Collect target files to scan given explicit paths or repo root.
 * @param {string} cwd
 * @param {string[]} targets
 * @param {string[]} ignoreFiles
 * @returns {{ files: string[], modeLabel: string }}
 */
export function collectTargetFiles(cwd, targets, ignoreFiles) {
  /** @type {Set<string>} */
  const collected = new Set();
  let modeLabel = "fs";

  if (targets.length === 0) {
    const gitOut = runGit(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
    if (gitOut !== null) {
      modeLabel = "git";
      for (const line of gitOut.split(/\r?\n/)) {
        const rel = line.trim().replace(/\\/g, "/");
        if (rel && isTargetFile(rel)) collected.add(rel);
      }
    } else {
      /** @type {string[]} */
      const list = [];
      walkDir(cwd, cwd, list);
      for (const f of list) collected.add(f);
    }
  } else {
    for (const t of targets) {
      const abs = path.resolve(cwd, t);
      if (!fs.existsSync(abs)) {
        throw new Error(`Target path not found: ${t}`);
      }
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        /** @type {string[]} */
        const list = [];
        walkDir(cwd, abs, list);
        for (const f of list) collected.add(f);
      } else {
        collected.add(path.relative(cwd, abs).replace(/\\/g, "/"));
      }
    }
  }

  const files = [...collected].filter((f) => !isIgnoredFile(f, ignoreFiles)).sort();
  return { files, modeLabel };
}

/**
 * Retrieve git unified diff text (`-U0`) for `--staged`, `--changed`, or `--diff <ref>`.
 * @param {string} cwd
 * @param {{ staged?: boolean, changed?: boolean, diffRef?: string }} opts
 * @returns {{ diffText: string, modeLabel: string }}
 */
export function getGitDiff(cwd, opts) {
  if (opts.staged) {
    const out = runGit(cwd, ["diff", "--cached", "-U0", "--no-color"]);
    if (out === null) throw new Error("Failed to read staged git diff (is this a git repository?).");
    return { diffText: out, modeLabel: "staged diff" };
  }
  if (opts.diffRef) {
    const out = runGit(cwd, ["diff", opts.diffRef, "-U0", "--no-color"]);
    if (out === null) throw new Error(`Failed to read git diff against "${opts.diffRef}".`);
    return { diffText: out, modeLabel: `diff ${opts.diffRef}` };
  }
  const out = runGit(cwd, ["diff", "HEAD", "-U0", "--no-color"]);
  if (out === null) throw new Error("Failed to read working tree git diff.");
  return { diffText: out, modeLabel: "changed diff" };
}
