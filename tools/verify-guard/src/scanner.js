// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { countTestCases, isTestFile, RULE_MAP, scanFileContent } from "./rules.js";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
]);

const CODE_EXTS = new Set([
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
]);

/**
 * Check if a file path is eligible for scanning.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isScannableFile(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base === "package.json" || /^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(base)) {
    return true;
  }
  const ext = path.extname(base);
  return CODE_EXTS.has(ext);
}

/**
 * Convert a glob pattern to a RegExp matching normalized forward-slash relative paths.
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegex(glob) {
  const norm = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += "\\" + ch;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}

/**
 * Check if a relative path matches any ignore glob.
 * @param {string} relPath
 * @param {RegExp[]} ignoreRegexes
 * @returns {boolean}
 */
function isIgnoredPath(relPath, ignoreRegexes) {
  const norm = relPath.replace(/\\/g, "/");
  return ignoreRegexes.some((re) => re.test(norm));
}

/**
 * Run a git command synchronously and return stdout or throw a helpful error.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Safely read a git object at `<rev>:<relPath>`, returning `null` if missing.
 * @param {string} cwd
 * @param {string} rev
 * @param {string} relPath
 * @returns {string | null}
 */
function readGitObject(cwd, rev, relPath) {
  try {
    const spec = rev ? `${rev}:${relPath}` : `:${relPath}`;
    return execFileSync("git", ["show", spec], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

/**
 * Parse `git diff -M --name-status -z` output.
 * @param {string} raw
 * @returns {Array<{ status: string, path: string, oldPath?: string }>}
 */
function parseNameStatusZ(raw) {
  const parts = raw.split("\0");
  /** @type {Array<{ status: string, path: string, oldPath?: string }>} */
  const entries = [];
  let i = 0;
  while (i < parts.length) {
    const status = parts[i];
    if (!status) {
      i++;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = parts[i + 1];
      const newPath = parts[i + 2];
      if (oldPath && newPath) {
        entries.push({ status: status[0], oldPath, path: newPath });
      }
      i += 3;
    } else {
      const filePath = parts[i + 1];
      if (filePath) {
        entries.push({ status: status[0], path: filePath });
      }
      i += 2;
    }
  }
  return entries;
}

/**
 * Parse unified diff (`-U0`) into a map of `relPath -> Array<[startLine, endLine]>`
 * for added/modified lines in the target file.
 * @param {string} diffText
 * @returns {Map<string, Array<[number, number]>>}
 */
export function parseUnifiedDiffLineRanges(diffText) {
  /** @type {Map<string, Array<[number, number]>>} */
  const map = new Map();
  let currentFile = null;

  for (const line of diffText.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else {
        currentFile = target.startsWith("b/") ? target.slice(2) : target;
        if (!map.has(currentFile)) map.set(currentFile, []);
      }
      continue;
    }

    if (currentFile && line.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) {
        map.get(currentFile)?.push([start, start + count - 1]);
      }
    }
  }

  return map;
}

/**
 * Check if a finding's line range overlaps any changed line range.
 * @param {{ line: number, endLine?: number }} finding
 * @param {Array<[number, number]> | undefined} ranges
 * @returns {boolean}
 */
function overlapsChangedLines(finding, ranges) {
  if (!ranges) return true;
  if (ranges.length === 0) return false;
  const fStart = finding.line;
  const fEnd = finding.endLine ?? finding.line;
  return ranges.some(([rStart, rEnd]) => fStart <= rEnd && fEnd >= rStart);
}

/**
 * Walk a directory recursively collecting scannable files.
 * @param {string} rootDir
 * @param {string} absTarget
 * @param {RegExp[]} ignoreRegexes
 * @param {number} maxBytes
 * @param {Set<string>} seen
 * @param {string[]} out
 */
function walkDir(rootDir, absTarget, ignoreRegexes, maxBytes, seen, out) {
  let stat;
  try {
    stat = fs.statSync(absTarget);
  } catch {
    return;
  }

  if (stat.isFile()) {
    if (stat.size > maxBytes) return;
    const rel = path.relative(rootDir, absTarget).replace(/\\/g, "/");
    if (rel.startsWith("..")) return;
    if (!isScannableFile(rel) || isIgnoredPath(rel, ignoreRegexes)) return;
    if (!seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
    return;
  }

  if (!stat.isDirectory()) return;
  const base = path.basename(absTarget);
  if (DEFAULT_IGNORE_DIRS.has(base)) return;

  const entries = fs.readdirSync(absTarget, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && DEFAULT_IGNORE_DIRS.has(entry.name)) continue;
    walkDir(rootDir, path.join(absTarget, entry.name), ignoreRegexes, maxBytes, seen, out);
  }
}

/**
 * Apply config severity overrides and `ignoreRules` filtering to raw findings.
 * @param {Array<Omit<import("./rules.js").Finding, "severity"> & { defaultSeverity: import("./rules.js").FindingSeverity }>} raw
 * @param {import("./config.js").VerifyGuardConfig} config
 * @param {Set<string>} cliIgnoreRules
 * @returns {import("./rules.js").Finding[]}
 */
function applyRuleFilters(raw, config, cliIgnoreRules) {
  /** @type {import("./rules.js").Finding[]} */
  const out = [];
  const ignored = new Set([
    ...config.ignoreRules.map((r) => r.toLowerCase()),
    ...cliIgnoreRules,
  ]);

  for (const item of raw) {
    const idLower = item.ruleId.toLowerCase();
    if (ignored.has(idLower)) continue;
    const override = config.rules[item.ruleId] ?? config.rules[idLower];
    if (override === "off") continue;
    const severity = override ?? item.defaultSeverity;
    out.push({
      ruleId: item.ruleId,
      severity,
      file: item.file,
      line: item.line,
      col: item.col,
      ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
      message: item.message,
      snippet: item.snippet,
      fix: item.fix,
    });
  }

  return out;
}

/**
 * Scan a repository or git diff for verification theater.
 * @param {{
 *   cwd: string,
 *   targets: string[],
 *   mode: "repo" | "paths" | "staged" | "changed" | "diff",
 *   diffRef?: string,
 *   config: import("./config.js").VerifyGuardConfig,
 *   ignoreRules: string[],
 * }} opts
 */
export function scanRepository(opts) {
  const { cwd, targets, mode, diffRef, config, ignoreRules } = opts;
  const ignoreRegexes = config.ignoreFiles.map(globToRegex);
  const maxBytes = config.maxFileSizeKB * 1024;
  const cliIgnoreSet = new Set(ignoreRules.map((r) => r.toLowerCase()));

  /** @type {Array<Omit<import("./rules.js").Finding, "severity"> & { defaultSeverity: import("./rules.js").FindingSeverity }>} */
  const rawFindings = [];
  let filesScanned = 0;
  let skippedGenerated = 0;

  if (mode === "repo" || mode === "paths") {
    const roots = targets.length > 0 ? targets.map((t) => path.resolve(cwd, t)) : [cwd];
    const seen = new Set();
    /** @type {string[]} */
    const files = [];
    for (const r of roots) {
      walkDir(cwd, r, ignoreRegexes, maxBytes, seen, files);
    }
    files.sort();

    for (const rel of files) {
      const abs = path.join(cwd, rel);
      let content;
      try {
        content = fs.readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\0")) continue;
      if (looksGenerated(content)) {
        skippedGenerated++;
        continue;
      }
      filesScanned++;
      rawFindings.push(...scanFileContent(rel, content));
    }
  } else {
    // Git diff mode: staged | changed | diff
    let repoRoot;
    try {
      repoRoot = runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
    } catch {
      throw new Error("Not inside a git repository. Omit --staged/--changed/--diff to scan files directly.");
    }

    let hasHead = true;
    try {
      runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      hasHead = false;
    }

    let baseRev = hasHead ? "HEAD" : "";
    /** @type {string | null} */
    let targetRev = null; // null means working tree; "" means index (staged)
    /** @type {string[]} */
    let nameStatusArgs;
    /** @type {string[]} */
    let patchArgs;

    if (mode === "staged") {
      targetRev = "";
      nameStatusArgs = ["diff", "--cached", "-M", "--name-status", "-z"];
      patchArgs = ["diff", "--cached", "-U0", "--no-color"];
    } else if (mode === "changed") {
      nameStatusArgs = hasHead
        ? ["diff", "HEAD", "-M", "--name-status", "-z"]
        : ["diff", "-M", "--name-status", "-z"];
      patchArgs = hasHead
        ? ["diff", "HEAD", "-U0", "--no-color"]
        : ["diff", "-U0", "--no-color"];
    } else {
      const ref = diffRef || "main";
      if (ref.includes("..")) {
        const parts = ref.split(/\.{2,3}/);
        baseRev = parts[0] || "HEAD";
        targetRev = parts[1] || "HEAD";
      } else {
        // Compare with where this branch left <ref>: newer commits on <ref> are not changes made here.
        try {
          baseRev = runGit(repoRoot, ["merge-base", ref, "HEAD"]).trim() || ref;
        } catch {
          baseRev = ref;
        }
      }
      const range = ref.includes("..") ? ref : baseRev;
      nameStatusArgs = ["diff", range, "-M", "--name-status", "-z"];
      patchArgs = ["diff", range, "-U0", "--no-color"];
    }

    const entries = parseNameStatusZ(runGit(repoRoot, nameStatusArgs));
    const lineRanges = parseUnifiedDiffLineRanges(
      runGit(repoRoot, ["-c", "core.quotepath=off", ...patchArgs, "--src-prefix=a/", "--dst-prefix=b/"]),
    );

    // Files git does not track yet are part of the work in --changed and --diff <ref>
    if (mode === "changed" || (mode !== "staged" && targetRev === null)) {
      const untrackedRaw = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
      for (const u of untrackedRaw.split("\0")) {
        if (!u) continue;
        if (!entries.some((e) => e.path === u)) {
          entries.push({ status: "A", path: u });
        }
      }
    }

    // Track newly added test files so moving/splitting tests isn't penalized harshly if renamed
    const addedFiles = entries.filter((e) => e.status === "A").map((e) => e.path);

    for (const entry of entries) {
      const rel = entry.path.replace(/\\/g, "/");
      if (isIgnoredPath(rel, ignoreRegexes)) continue;

      if (entry.status === "D") {
        if (isTestFile(rel)) {
          const baseName = path.basename(rel);
          const replaced = addedFiles.some((a) => path.basename(a) === baseName);
          if (!replaced) {
            rawFindings.push({
              ruleId: "verify.deleted-test-file",
              defaultSeverity: "error",
              file: rel,
              line: 1,
              col: 1,
              message: `Test file "${rel}" was deleted in this diff`,
              snippet: "(deleted test file)",
              fix: RULE_MAP.get("verify.deleted-test-file")?.fix ?? "",
            });
          }
        }
        continue;
      }

      if (!isScannableFile(rel)) continue;

      let content = null;
      if (targetRev !== null) {
        content = readGitObject(repoRoot, targetRev, rel);
      } else {
        const abs = path.join(repoRoot, rel);
        try {
          const st = fs.statSync(abs);
          if (st.isFile() && st.size <= maxBytes) {
            content = fs.readFileSync(abs, "utf8");
          }
        } catch {
          content = null;
        }
      }

      if (content === null || content.includes("\0")) continue;
      if (Buffer.byteLength(content, "utf8") > maxBytes) continue;
      if (looksGenerated(content)) {
        skippedGenerated++;
        continue;
      }

      filesScanned++;

      const oldPath = (entry.oldPath ?? rel).replace(/\\/g, "/");
      const baseContent =
        entry.status !== "A" && baseRev ? readGitObject(repoRoot, baseRev, oldPath) : null;

      // Test count drop check on modified/renamed test files
      if (baseContent !== null && isTestFile(rel)) {
        const beforeCount = countTestCases(baseContent, oldPath);
        const afterCount = countTestCases(content, rel);
        if (afterCount < beforeCount) {
          rawFindings.push({
            ruleId: "verify.test-count-drop",
            defaultSeverity: "warn",
            file: rel,
            line: 1,
            col: 1,
            message: `Test count dropped from ${beforeCount} to ${afterCount} (-${beforeCount - afterCount})`,
            snippet: `${beforeCount} -> ${afterCount} test case(s)`,
            fix: RULE_MAP.get("verify.test-count-drop")?.fix ?? "",
          });
        }
      }

      const fileFindings = scanFileContent(rel, content, { baseContent });
      const changedRanges = entry.status === "A" ? undefined : lineRanges.get(rel) ?? [];

      for (const f of fileFindings) {
        if (
          f.ruleId === "verify.tsconfig-weakened" ||
          f.ruleId === "verify.test-script-noop" ||
          entry.status === "A" ||
          overlapsChangedLines(f, changedRanges)
        ) {
          rawFindings.push(f);
        }
      }
    }
  }

  const findings = applyRuleFilters(rawFindings, config, cliIgnoreSet);
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);

  return {
    mode,
    diffRef,
    filesScanned,
    skippedGenerated,
    findings,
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
