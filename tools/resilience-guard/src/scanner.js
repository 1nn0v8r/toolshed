// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { analyzeJs, analyzePy, detectLanguage } from "./rules.js";

const DEFAULT_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "target",
  ".turbo",
]);

const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|e2e)\/|(?:^|\/)test_[^/]+\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$/i;

/**
 * Normalize a path to forward slashes relative to `cwd`.
 * @param {string} cwd
 * @param {string} absPath
 * @returns {string}
 */
function toRelPosix(cwd, absPath) {
  const rel = path.relative(cwd, absPath);
  return (rel || path.basename(absPath)).split(path.sep).join("/");
}

/**
 * Compile a simple glob pattern (supporting `**`, `*`, `?`) into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  const norm = pattern.split("\\").join("/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === "*") {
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
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  // resilience-guard-ignore resilience.redos-pattern: globToRegExp escapes all regex metacharacters above
  return new RegExp(re);
}

/**
 * Run a git command and return NUL-delimited file paths relative to repo root.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string[]}
 */
function gitFileList(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.error) {
    throw new Error(`Failed to run git: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || "").trim() || `git exited with status ${res.status}`;
    throw new Error(msg);
  }
  return res.stdout
    .split("\0")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Find the git repository root for `cwd`, or return `cwd`.
 * @param {string} cwd
 * @returns {string}
 */
function resolveGitRoot(cwd) {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
  });
  if (res.status === 0 && res.stdout.trim()) {
    return path.resolve(res.stdout.trim());
  }
  return cwd;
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
 * Recursively walk a directory collecting supported source files.
 * @param {string} dir
 * @param {string[]} out
 */
function walkDir(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
      walkDir(full, out);
    } else if (entry.isFile()) {
      if (detectLanguage(path.extname(entry.name))) {
        out.push(full);
      }
    }
  }
}

/**
 * Parse reason-required inline suppressions:
 * `resilience-guard-ignore rule.a,rule.b: short explanation`
 * @param {string[]} lines
 * @returns {Map<number, Set<string>>} map of 1-based line -> suppressed rule IDs
 */
export function parseInlineSuppressions(lines) {
  /** @type {Map<number, Set<string>>} */
  const map = new Map();
  const re = /(?:\/\/|#)\s*resilience-guard-ignore\s+([a-z0-9.,_-\s]+?)\s*:\s*(.+)$/i;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx];
    const m = re.exec(raw);
    if (!m) continue;
    const reason = m[2].trim();
    if (reason.length < 3) continue;
    const ids = m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) continue;

    // Suppress on the same line, or on the next line if the comment is standalone
    const codeBeforeComment = raw.slice(0, m.index).trim();
    const targetLines = codeBeforeComment.length > 0 ? [lineNo] : [lineNo, lineNo + 1];
    for (const target of targetLines) {
      let set = map.get(target);
      if (!set) {
        set = new Set();
        map.set(target, set);
      }
      for (const id of ids) set.add(id);
    }
  }
  return map;
}

/**
 * Scan repository or target paths for resilience hazards.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   staged: boolean,
 *   changed: boolean,
 *   diffRef: string | undefined,
 *   config: import("./config.js").DEFAULT_CONFIG,
 * }} opts
 * @returns {{
 *   findings: import("./rules.js").Finding[],
 *   scannedFiles: number,
 *   skippedGenerated: number,
 *   skippedLarge: number,
 *   modeLabel: string,
 * }}
 */
export function scanRepository(opts) {
  const { cwd, targets, staged, changed, diffRef, config } = opts;
  /** @type {RegExp[]} */
  const ignoreMatchers = config.ignoreFiles.map(globToRegExp);
  const ignoredRuleSet = new Set(config.ignoreRules);

  /** @type {Set<string>} */
  const explicitFileSet = new Set();
  /** @type {string[]} */
  let candidateAbsPaths = [];
  let modeLabel = "repo scan";

  if (staged || changed || diffRef) {
    const gitRoot = resolveGitRoot(cwd);
    /** @type {string[]} */
    const rels = [];
    if (staged) {
      modeLabel = "staged diff";
      rels.push(...gitFileList(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]));
    } else if (changed) {
      modeLabel = "working tree changes";
      rels.push(...gitFileList(gitRoot, ["diff", "--name-only", "--diff-filter=ACMR", "-z"]));
      rels.push(...gitFileList(gitRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]));
      rels.push(...gitFileList(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z"]));
    } else if (diffRef) {
      modeLabel = `diff vs ${diffRef}`;
      rels.push(...gitFileList(gitRoot, ["diff", "--name-only", "--diff-filter=ACMR", "-z", diffBase(gitRoot, diffRef)]));
      if (!diffRef.includes("..")) {
        rels.push(...gitFileList(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z"]));
      }
    }
    const seen = new Set();
    for (const rel of rels) {
      const abs = path.resolve(gitRoot, rel);
      if (!seen.has(abs) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        if (detectLanguage(path.extname(abs))) {
          seen.add(abs);
          candidateAbsPaths.push(abs);
        }
      }
    }
  } else if (targets.length > 0) {
    modeLabel = "targeted scan";
    for (const target of targets) {
      const abs = path.isAbsolute(target) ? target : path.resolve(cwd, target);
      if (!fs.existsSync(abs)) {
        throw new Error(`Path not found: ${target}`);
      }
      const stat = fs.statSync(abs);
      if (stat.isFile()) {
        explicitFileSet.add(abs);
        if (detectLanguage(path.extname(abs))) {
          candidateAbsPaths.push(abs);
        }
      } else if (stat.isDirectory()) {
        walkDir(abs, candidateAbsPaths);
      }
    }
  } else {
    walkDir(cwd, candidateAbsPaths);
  }

  /** @type {import("./rules.js").Finding[]} */
  const findings = [];
  let scannedFiles = 0;
  let skippedLarge = 0;
  let skippedGenerated = 0;
  const maxBytes = config.maxFileSizeKB * 1024;

  const uniquePaths = [...new Set(candidateAbsPaths)].sort();
  for (const absPath of uniquePaths) {
    const relPosix = toRelPosix(cwd, absPath);
    if (ignoreMatchers.some(/** @param {RegExp} re */ (re) => re.test(relPosix))) continue;
    if (!config.includeTests && !explicitFileSet.has(absPath) && TEST_PATH_RE.test(relPosix)) {
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (stat.size > maxBytes) {
      skippedLarge++;
      continue;
    }

    const lang = detectLanguage(path.extname(absPath));
    if (!lang) continue;

    const source = fs.readFileSync(absPath, "utf8");
    if (looksGenerated(source)) {
      skippedGenerated++;
      continue;
    }
    scannedFiles++;

    const rawFindings =
      lang === "js" ? analyzeJs(source, relPosix) : analyzePy(source, relPosix);
    if (rawFindings.length === 0) continue;

    const suppressions = parseInlineSuppressions(source.split(/\r?\n/));

    for (const f of rawFindings) {
      if (ignoredRuleSet.has(f.ruleId)) continue;
      const override = config.rules[f.ruleId];
      if (override === "off") continue;
      if (override === "error" || override === "warn") {
        f.severity = override;
      }
      const lineSuppressed = suppressions.get(f.line);
      if (lineSuppressed && (lineSuppressed.has(f.ruleId) || lineSuppressed.has("*"))) {
        continue;
      }
      findings.push(f);
    }
  }

  findings.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    if (a.col !== b.col) return a.col - b.col;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return {
    findings,
    scannedFiles,
    skippedLarge,
    skippedGenerated,
    modeLabel,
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
