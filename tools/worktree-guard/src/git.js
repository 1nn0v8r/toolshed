// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * @typedef {{
 *   path: string,
 *   headSha: string | null,
 *   branch: string | null,
 *   bare: boolean,
 *   detached: boolean,
 *   locked: boolean,
 *   lockReason: string | null,
 *   prunable: boolean,
 *   prunableReason: string | null,
 * }} RawWorktree
 *
 * @typedef {{
 *   staged: number,
 *   modified: number,
 *   untracked: number,
 *   conflicted: number,
 *   dirtyFiles: string[],
 *   inProgress: string[],
 * }} WorkingTreeState
 */

/**
 * Execute a git subcommand without invoking a shell.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ ok: boolean, status: number, stdout: string, stderr: string }}
 */
export function execGit(cwd, args) {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to execute git: ${res.error.message}`);
  }
  const status = res.status ?? 1;
  return {
    ok: status === 0,
    status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

/**
 * Execute a git subcommand and throw on non-zero exit.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
export function runGitOrThrow(cwd, args) {
  const res = execGit(cwd, args);
  if (!res.ok) {
    const msg = res.stderr.trim() || res.stdout.trim() || `git ${args[0]} failed (${res.status})`;
    throw new Error(msg);
  }
  return res.stdout;
}

/**
 * Normalize paths for cross-platform equality checks.
 * @param {string} targetPath
 * @returns {string}
 */
export function normalizeFsPath(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 * @param {string} raw
 * @returns {RawWorktree[]}
 */
export function parseWorktreePorcelain(raw) {
  const normalized = raw.replace(/\r\n/g, "\n");
  const blocks = normalized
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  /** @type {RawWorktree[]} */
  const entries = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    /** @type {RawWorktree} */
    const entry = {
      path: "",
      headSha: null,
      branch: null,
      bare: false,
      detached: false,
      locked: false,
      lockReason: null,
      prunable: false,
      prunableReason: null,
    };

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        entry.path = path.resolve(line.slice("worktree ".length));
      } else if (line.startsWith("HEAD ")) {
        const sha = line.slice("HEAD ".length).trim();
        entry.headSha = sha && !/^0+$/.test(sha) ? sha : null;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        entry.branch = ref.startsWith("refs/heads/")
          ? ref.slice("refs/heads/".length)
          : ref;
      } else if (line === "bare") {
        entry.bare = true;
      } else if (line === "detached") {
        entry.detached = true;
      } else if (line === "locked") {
        entry.locked = true;
      } else if (line.startsWith("locked ")) {
        entry.locked = true;
        entry.lockReason = line.slice("locked ".length).trim() || null;
      } else if (line === "prunable") {
        entry.prunable = true;
      } else if (line.startsWith("prunable ")) {
        entry.prunable = true;
        entry.prunableReason = line.slice("prunable ".length).trim() || null;
      }
    }

    if (entry.path) {
      entries.push(entry);
    }
  }

  return entries;
}

/**
 * Resolve the primary repository root (first worktree) and verify `cwd` is inside a git repo.
 * @param {string} cwd
 * @returns {{ primaryRoot: string, currentRoot: string, worktrees: RawWorktree[] }}
 */
export function getRepoWorktrees(cwd) {
  const topRes = execGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok) {
    // Could be a bare repo; check --is-inside-work-tree / --git-common-dir
    const commonRes = execGit(cwd, ["rev-parse", "--git-common-dir"]);
    if (!commonRes.ok) {
      throw new Error(`Not inside a git repository: ${cwd}`);
    }
  }

  const listRaw = runGitOrThrow(cwd, ["worktree", "list", "--porcelain"]);
  const worktrees = parseWorktreePorcelain(listRaw);
  if (worktrees.length === 0) {
    throw new Error(`No git worktrees found for: ${cwd}`);
  }

  const currentRoot = topRes.ok
    ? path.resolve(topRes.stdout.trim())
    : worktrees[0].path;

  return {
    primaryRoot: worktrees[0].path,
    currentRoot,
    worktrees,
  };
}

/**
 * Verify whether a git ref resolves to a commit.
 * @param {string} cwd
 * @param {string} ref
 * @returns {boolean}
 */
export function refExists(cwd, ref) {
  const res = execGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return res.ok;
}

/**
 * Auto-detect the base branch/ref for comparisons and merge checks.
 * @param {string} repoRoot
 * @param {RawWorktree[]} worktrees
 * @param {string | undefined} preferred
 * @returns {string | null}
 */
export function detectBaseRef(repoRoot, worktrees, preferred) {
  if (preferred) {
    if (!refExists(repoRoot, preferred)) {
      throw new Error(`Base ref "${preferred}" not found in repository.`);
    }
    return preferred;
  }

  const primary = worktrees.find((w) => !w.bare);
  /** @type {string[]} */
  const candidates = [];

  if (primary?.branch && (primary.branch === "main" || primary.branch === "master")) {
    candidates.push(primary.branch);
  }
  candidates.push("main", "master", "origin/main", "origin/master");

  const originHead = execGit(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead.ok && originHead.stdout.trim()) {
    const full = originHead.stdout.trim();
    const short = full.startsWith("origin/") ? full.slice("origin/".length) : full;
    candidates.push(short, full);
  }

  if (primary?.branch) {
    candidates.push(primary.branch);
  }
  candidates.push("HEAD");

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (refExists(repoRoot, candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Inspect working-tree dirty counts, changed files, and in-progress operations.
 * @param {string} wtPath
 * @returns {WorkingTreeState}
 */
export function inspectWorkingTree(wtPath) {
  const statusRes = execGit(wtPath, ["status", "--porcelain=v1", "-u"]);
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  let conflicted = 0;
  /** @type {Set<string>} */
  const dirtyFiles = new Set();

  if (statusRes.ok) {
    const lines = statusRes.stdout.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
    for (const line of lines) {
      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      let filePart = line.slice(3);
      if (filePart.includes(" -> ")) {
        const parts = filePart.split(" -> ");
        filePart = parts[parts.length - 1];
      }
      const cleanFile = filePart.replaceAll("\\", "/").replace(/^"|"$/g, "");
      if (cleanFile) dirtyFiles.add(cleanFile);

      if (x === "?" && y === "?") {
        untracked++;
      } else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
        conflicted++;
      } else {
        if (x !== " " && x !== "?") staged++;
        if (y !== " " && y !== "?") modified++;
      }
    }
  }

  /** @type {string[]} */
  const inProgress = [];
  /** @type {Array<[string, string]>} */
  const markers = [
    ["MERGE_HEAD", "merge"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
  ];

  for (const [gitFile, label] of markers) {
    const pRes = execGit(wtPath, ["rev-parse", "--git-path", gitFile]);
    if (pRes.ok && pRes.stdout.trim()) {
      const resolved = path.resolve(wtPath, pRes.stdout.trim());
      if (fs.existsSync(resolved) && !inProgress.includes(label)) {
        inProgress.push(label);
      }
    }
  }

  return {
    staged,
    modified,
    untracked,
    conflicted,
    dirtyFiles: [...dirtyFiles].sort(),
    inProgress,
  };
}

/**
 * Count commits behind and ahead of `baseRef`.
 * @param {string} repoRoot
 * @param {string} baseRef
 * @param {string} targetRef
 * @returns {{ behind: number, ahead: number }}
 */
export function getAheadBehind(repoRoot, baseRef, targetRef) {
  const res = execGit(repoRoot, [
    "rev-list",
    "--left-right",
    "--count",
    `${baseRef}...${targetRef}`,
  ]);
  if (!res.ok) return { behind: 0, ahead: 0 };
  const parts = res.stdout.trim().split(/\s+/);
  const behind = Number(parts[0]) || 0;
  const ahead = Number(parts[1]) || 0;
  return { behind, ahead };
}

/**
 * Check if `ancestorRef` is an ancestor of `descendantRef`.
 * @param {string} repoRoot
 * @param {string} ancestorRef
 * @param {string} descendantRef
 * @returns {boolean}
 */
export function isAncestor(repoRoot, ancestorRef, descendantRef) {
  const res = execGit(repoRoot, ["merge-base", "--is-ancestor", ancestorRef, descendantRef]);
  return res.ok;
}

/**
 * Read last commit timestamp (unix seconds) and subject for a ref.
 * @param {string} repoRoot
 * @param {string} ref
 * @param {number} [nowMs]
 * @returns {{ timestampSec: number | null, ageDays: number | null, subject: string | null }}
 */
export function getLastCommitInfo(repoRoot, ref, nowMs = Date.now()) {
  const res = execGit(repoRoot, ["log", "-1", "--format=%ct%n%s", ref]);
  if (!res.ok || !res.stdout.trim()) {
    return { timestampSec: null, ageDays: null, subject: null };
  }
  const lines = res.stdout.replace(/\r\n/g, "\n").split("\n");
  const ts = Number(lines[0]);
  const subject = (lines[1] || "").trim() || null;
  if (!Number.isFinite(ts) || ts <= 0) {
    return { timestampSec: null, ageDays: null, subject };
  }
  const ageDays = Math.max(0, Math.floor((nowMs - ts * 1000) / 86_400_000));
  return { timestampSec: ts, ageDays, subject };
}

/**
 * List files changed on `headRef` relative to its merge-base with `baseRef`.
 * @param {string} repoRoot
 * @param {string} baseRef
 * @param {string} headRef
 * @returns {string[]}
 */
export function getCommittedChangedFiles(repoRoot, baseRef, headRef) {
  const mbRes = execGit(repoRoot, ["merge-base", baseRef, headRef]);
  if (!mbRes.ok || !mbRes.stdout.trim()) {
    return [];
  }
  const mergeBase = mbRes.stdout.trim();
  const diffRes = execGit(repoRoot, ["diff", "--name-only", `${mergeBase}..${headRef}`]);
  if (!diffRes.ok) return [];
  return diffRes.stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((s) => s.trim().replaceAll("\\", "/"))
    .filter(Boolean);
}

/**
 * Capture a salvage patch (staged + unstaged diff + untracked paths note) for a dirty worktree.
 * @param {string} wtPath
 * @returns {string}
 */
export function captureWorktreePatch(wtPath) {
  const diffHead = execGit(wtPath, ["diff", "HEAD"]);
  const untrackedRes = execGit(wtPath, ["ls-files", "--others", "--exclude-standard"]);
  const parts = [];
  if (diffHead.ok && diffHead.stdout.trim()) {
    parts.push(diffHead.stdout);
  }
  const untracked = untrackedRes.ok
    ? untrackedRes.stdout.replace(/\r\n/g, "\n").split("\n").filter(Boolean)
    : [];
  if (untracked.length > 0) {
    parts.push(
      `# Untracked files present at cleanup time (${untracked.length}):\n` +
        untracked.map((f) => `#   ${f}`).join("\n") +
        "\n",
    );
  }
  return parts.join("\n");
}
