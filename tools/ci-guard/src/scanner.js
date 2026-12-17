// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scanWorkflowText } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 * @typedef {import("./config.js").CiGuardConfig} CiGuardConfig
 */

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".venv", "venv"]);

/**
 * Normalize path separators to forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosixPath(p) {
  return p.split(path.sep).join("/");
}

/**
 * Check whether a relative POSIX path is a GitHub Actions workflow or composite action YAML.
 * @param {string} relPosix
 * @returns {boolean}
 */
export function isWorkflowOrActionFile(relPosix) {
  const norm = relPosix.replace(/^\.\//, "");
  return (
    /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(norm) ||
    /^\.github\/actions\/(?:.+\/)?action\.ya?ml$/i.test(norm)
  );
}

/**
 * Check whether a file has a YAML extension.
 * @param {string} filePath
 * @returns {boolean}
 */
function isYamlExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".yml" || ext === ".yaml";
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
 * Test if `relPosix` matches any glob in `patterns`.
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
 * Recursively collect YAML files under `dir`.
 * @param {string} rootDir
 * @param {string} dir
 * @param {string[]} ignoreGlobs
 * @param {string[]} out
 */
function walkYamlFiles(rootDir, dir, ignoreGlobs, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = toPosixPath(path.relative(rootDir, abs));

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || isIgnoredByGlob(rel, ignoreGlobs)) {
        continue;
      }
      walkYamlFiles(rootDir, abs, ignoreGlobs, out);
      continue;
    }

    if (!entry.isFile() || !isYamlExt(entry.name)) continue;
    if (isIgnoredByGlob(rel, ignoreGlobs)) continue;
    out.push(abs);
  }
}

/**
 * Run a git command and return lines of stdout.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string[]}
 */
function runGitLines(cwd, args) {
  const res = spawnSync("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8" });
  if (res.error) {
    throw new Error(`Failed to run git: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || "").trim() || `git exited with ${res.status}`;
    throw new Error(msg);
  }
  return (res.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Resolve git repository root for `cwd` (or null if not in a git repo).
 * @param {string} cwd
 * @returns {string | null}
 */
function getGitRoot(cwd) {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (res.status !== 0) return null;
  return res.stdout.trim() || null;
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
 * Collect workflow/action files to scan based on CLI mode and targets.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   staged: boolean,
 *   changed: boolean,
 *   diffRef: string | undefined,
 *   config: CiGuardConfig,
 * }} opts
 * @returns {{ files: string[], modeLabel: string }}
 */
export function resolveTargetFiles(opts) {
  const { cwd, targets, staged, changed, diffRef, config } = opts;

  if (staged || changed || diffRef) {
    const gitRoot = getGitRoot(cwd) ?? cwd;
    /** @type {Set<string>} */
    const relSet = new Set();
    let modeLabel = "git diff";

    if (staged) {
      modeLabel = "staged files";
      for (const f of runGitLines(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"])) {
        relSet.add(toPosixPath(f));
      }
    } else if (diffRef) {
      modeLabel = `diff ${diffRef}`;
      for (const f of runGitLines(gitRoot, [
        "diff",
        "--name-only",
        "--diff-filter=ACMR",
        diffBase(gitRoot, diffRef),
      ])) {
        relSet.add(toPosixPath(f));
      }
      if (!diffRef.includes("..")) {
        for (const f of runGitLines(gitRoot, ["ls-files", "--others", "--exclude-standard"])) {
          relSet.add(toPosixPath(f));
        }
      }
    } else {
      modeLabel = "changed files";
      for (const f of runGitLines(gitRoot, ["diff", "--name-only", "--diff-filter=ACMR"])) {
        relSet.add(toPosixPath(f));
      }
      for (const f of runGitLines(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"])) {
        relSet.add(toPosixPath(f));
      }
      for (const f of runGitLines(gitRoot, ["ls-files", "--others", "--exclude-standard"])) {
        relSet.add(toPosixPath(f));
      }
    }

    const files = [...relSet]
      .filter((rel) => isWorkflowOrActionFile(rel) && !isIgnoredByGlob(rel, config.ignoreFiles))
      .map((rel) => path.resolve(gitRoot, rel))
      .filter((abs) => fs.existsSync(abs))
      .sort();

    return { files, modeLabel };
  }

  if (targets.length > 0) {
    /** @type {string[]} */
    const collected = [];
    for (const t of targets) {
      const abs = path.resolve(cwd, t);
      if (!fs.existsSync(abs)) {
        throw new Error(`Path not found: ${t}`);
      }
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        walkYamlFiles(cwd, abs, config.ignoreFiles, collected);
      } else if (stat.isFile()) {
        const rel = toPosixPath(path.relative(cwd, abs));
        if (!isIgnoredByGlob(rel, config.ignoreFiles)) {
          collected.push(abs);
        }
      }
    }
    return { files: [...new Set(collected)].sort(), modeLabel: "targeted scan" };
  }

  // Default repository scan: .github/workflows and .github/actions
  /** @type {string[]} */
  const found = [];
  const workflowsDir = path.join(cwd, ".github", "workflows");
  if (fs.existsSync(workflowsDir)) {
    walkYamlFiles(cwd, workflowsDir, config.ignoreFiles, found);
  }
  const actionsDir = path.join(cwd, ".github", "actions");
  if (fs.existsSync(actionsDir)) {
    /** @type {string[]} */
    const actionYamls = [];
    walkYamlFiles(cwd, actionsDir, config.ignoreFiles, actionYamls);
    for (const abs of actionYamls) {
      if (/^action\.ya?ml$/i.test(path.basename(abs))) {
        found.push(abs);
      }
    }
  }

  return { files: [...new Set(found)].sort(), modeLabel: "repo scan" };
}

/**
 * Scan resolved workflow and composite action files.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   staged: boolean,
 *   changed: boolean,
 *   diffRef: string | undefined,
 *   config: CiGuardConfig,
 * }} opts
 * @returns {{
 *   scannedFiles: number,
 *   skippedLarge: string[],
 *   findings: Finding[],
 *   modeLabel: string,
 * }}
 */
export function scanRepository(opts) {
  const { files, modeLabel } = resolveTargetFiles(opts);
  const maxBytes = opts.config.maxFileSizeKB * 1024;
  /** @type {string[]} */
  const skippedLarge = [];
  /** @type {Finding[]} */
  const findings = [];
  let scannedFiles = 0;

  for (const abs of files) {
    const rel = toPosixPath(path.relative(opts.cwd, abs)) || path.basename(abs);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > maxBytes) {
      skippedLarge.push(rel);
      continue;
    }

    const content = fs.readFileSync(abs, "utf8");
    scannedFiles += 1;
    findings.push(...scanWorkflowText(rel, content, opts.config));
  }

  findings.sort((a, b) => {
    const fc = a.file.localeCompare(b.file);
    if (fc !== 0) return fc;
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return { scannedFiles, skippedLarge, findings, modeLabel };
}
