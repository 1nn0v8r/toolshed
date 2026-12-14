// @ts-check
import fs from "node:fs";
import path from "node:path";
import { globToRegex, isIgnoredPath, loadConfig } from "./config.js";
import {
  captureWorktreePatch,
  detectBaseRef,
  execGit,
  getAheadBehind,
  getCommittedChangedFiles,
  getLastCommitInfo,
  getRepoWorktrees,
  inspectWorkingTree,
  isAncestor,
  normalizeFsPath,
  runGitOrThrow,
} from "./git.js";

/**
 * @typedef {{
 *   id: string,
 *   severity: "error" | "warn",
 *   description: string,
 * }} RuleDef
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: "error" | "warn",
 *   worktreePath: string,
 *   branch: string | null,
 *   message: string,
 *   fix: string,
 * }} Finding
 *
 * @typedef {{
 *   path: string,
 *   branch: string | null,
 *   isPrimary: boolean,
 *   source: "committed" | "working-tree" | "both",
 * }} CollisionParticipant
 *
 * @typedef {{
 *   file: string,
 *   isLockfile: boolean,
 *   isManifest: boolean,
 *   worktrees: CollisionParticipant[],
 * }} FileCollision
 *
 * @typedef {{
 *   path: string,
 *   isPrimary: boolean,
 *   isCurrent: boolean,
 *   bare: boolean,
 *   exists: boolean,
 *   branch: string | null,
 *   headSha: string | null,
 *   shortSha: string | null,
 *   detached: boolean,
 *   locked: boolean,
 *   lockReason: string | null,
 *   prunable: boolean,
 *   prunableReason: string | null,
 *   dirty: boolean,
 *   staged: number,
 *   modified: number,
 *   untracked: number,
 *   conflicted: number,
 *   inProgress: string[],
 *   ahead: number,
 *   behind: number,
 *   isMerged: boolean,
 *   lastCommitTs: number | null,
 *   lastCommitAgeDays: number | null,
 *   lastCommitSubject: string | null,
 *   changedFiles: string[],
 *   artifacts: string[],
 *   statusTag: "primary" | "prunable" | "conflicted" | "dirty" | "merged" | "stale" | "clean",
 * }} WorktreeReport
 *
 * @typedef {{
 *   schemaVersion: 1,
 *   repoRoot: string,
 *   currentRoot: string,
 *   configFile: string | null,
 *   baseRef: string | null,
 *   staleDays: number,
 *   strict: boolean,
 *   worktrees: WorktreeReport[],
 *   collisions: FileCollision[],
 *   findings: Finding[],
 *   summary: {
 *     totalWorktrees: number,
 *     secondaryWorktrees: number,
 *     dirtyCount: number,
 *     mergedCount: number,
 *     staleCount: number,
 *     prunableCount: number,
 *     lockedCount: number,
 *     collisionCount: number,
 *     lockfileCollisionCount: number,
 *     errors: number,
 *     warnings: number,
 *   },
 *   status: "OK" | "WARN" | "FAILED",
 * }} InspectionReport
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "wt.collision",
    severity: "error",
    description: "Two or more active worktrees modify the same file or lockfile relative to base.",
  },
  {
    id: "wt.prunable",
    severity: "error",
    description: "Worktree admin record points to a missing directory on disk.",
  },
  {
    id: "wt.in-progress",
    severity: "warn",
    description: "Worktree has an unfinished merge, rebase, cherry-pick, revert, or bisect.",
  },
  {
    id: "wt.locked",
    severity: "warn",
    description: "Worktree is locked against automatic pruning.",
  },
  {
    id: "wt.detached",
    severity: "warn",
    description: "Secondary worktree is on a detached HEAD.",
  },
  {
    id: "wt.dirty",
    severity: "warn",
    description: "Secondary worktree has uncommitted or untracked changes.",
  },
  {
    id: "wt.merged",
    severity: "warn",
    description: "Secondary worktree branch is already merged into the base branch.",
  },
  {
    id: "wt.stale",
    severity: "warn",
    description: "Secondary worktree has no commits newer than the configured staleDays threshold.",
  },
];

const ARTIFACT_DIRS = [
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "__pycache__",
  ".turbo",
  ".parcel-cache",
  "coverage",
];

const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "go.sum",
  "gemfile.lock",
  "composer.lock",
  "shrinkwrap.yaml",
  "npm-shrinkwrap.json",
]);

const MANIFEST_BASENAMES = new Set([
  "package.json",
  "cargo.toml",
  "pyproject.toml",
  "go.mod",
  "gemfile",
  "composer.json",
  "requirements.txt",
]);

/**
 * @param {string} relPath
 * @returns {{ isLockfile: boolean, isManifest: boolean }}
 */
function classifyHotspot(relPath) {
  const base = path.posix.basename(relPath.replaceAll("\\", "/")).toLowerCase();
  return {
    isLockfile: LOCKFILE_BASENAMES.has(base),
    isManifest: MANIFEST_BASENAMES.has(base),
  };
}

/**
 * @param {string} wtPath
 * @returns {string[]}
 */
function detectArtifactDirs(wtPath) {
  /** @type {string[]} */
  const found = [];
  for (const name of ARTIFACT_DIRS) {
    if (fs.existsSync(path.join(wtPath, name))) {
      found.push(name);
    }
  }
  return found;
}

/**
 * Inspect all git worktrees, detect cross-worktree collisions, and evaluate health rules.
 * @param {string} cwd
 * @param {{
 *   baseRef?: string,
 *   configPath?: string,
 *   staleDays?: number,
 *   strict?: boolean,
 *   ignoreRules?: string[],
 *   ignoreFiles?: string[],
 *   failOnCollision?: boolean,
 *   nowMs?: number,
 * }} [options]
 * @returns {InspectionReport}
 */
export function inspectWorktrees(cwd, options = {}) {
  const { primaryRoot, currentRoot, worktrees: rawWorktrees } = getRepoWorktrees(cwd);
  const { config, configFile } = loadConfig(primaryRoot, options.configPath);

  const staleDays = options.staleDays ?? config.staleDays;
  const strict = options.strict ?? config.strict;
  const failOnCollision = options.failOnCollision ?? config.failOnCollision;
  const ignoredRules = new Set([...config.ignoreRules, ...(options.ignoreRules ?? [])]);
  const ignorePatterns = [...config.ignoreFiles, ...(options.ignoreFiles ?? [])].map(globToRegex);
  const preferredBase = options.baseRef || config.baseBranch || undefined;
  const baseRef = detectBaseRef(primaryRoot, rawWorktrees, preferredBase);
  const nowMs = options.nowMs ?? Date.now();

  const currentNorm = normalizeFsPath(currentRoot);

  /** @type {WorktreeReport[]} */
  const worktrees = [];

  /** @type {Map<string, Map<string, CollisionParticipant>>} */
  const fileMap = new Map();

  for (let idx = 0; idx < rawWorktrees.length; idx++) {
    const raw = rawWorktrees[idx];
    const isPrimary = idx === 0;
    const isCurrent = normalizeFsPath(raw.path) === currentNorm;
    const exists = !raw.prunable && fs.existsSync(raw.path);
    const shortSha = raw.headSha ? raw.headSha.slice(0, 7) : null;

    if (raw.bare) {
      worktrees.push({
        path: raw.path,
        isPrimary,
        isCurrent,
        bare: true,
        exists,
        branch: raw.branch,
        headSha: raw.headSha,
        shortSha,
        detached: raw.detached,
        locked: raw.locked,
        lockReason: raw.lockReason,
        prunable: raw.prunable,
        prunableReason: raw.prunableReason,
        dirty: false,
        staged: 0,
        modified: 0,
        untracked: 0,
        conflicted: 0,
        inProgress: [],
        ahead: 0,
        behind: 0,
        isMerged: false,
        lastCommitTs: null,
        lastCommitAgeDays: null,
        lastCommitSubject: null,
        changedFiles: [],
        artifacts: [],
        statusTag: "primary",
      });
      continue;
    }

    if (!exists) {
      worktrees.push({
        path: raw.path,
        isPrimary,
        isCurrent,
        bare: false,
        exists: false,
        branch: raw.branch,
        headSha: raw.headSha,
        shortSha,
        detached: raw.detached,
        locked: raw.locked,
        lockReason: raw.lockReason,
        prunable: true,
        prunableReason: raw.prunableReason || "gitdir file points to missing directory",
        dirty: false,
        staged: 0,
        modified: 0,
        untracked: 0,
        conflicted: 0,
        inProgress: [],
        ahead: 0,
        behind: 0,
        isMerged: false,
        lastCommitTs: null,
        lastCommitAgeDays: null,
        lastCommitSubject: null,
        changedFiles: [],
        artifacts: [],
        statusTag: "prunable",
      });
      continue;
    }

    const wtState = inspectWorkingTree(raw.path);
    const dirty =
      wtState.staged > 0 ||
      wtState.modified > 0 ||
      wtState.untracked > 0 ||
      wtState.conflicted > 0;

    let ahead = 0;
    let behind = 0;
    let isMerged = false;
    if (baseRef && raw.headSha) {
      if (raw.branch === baseRef) {
        isMerged = false;
      } else {
        const counts = getAheadBehind(primaryRoot, baseRef, raw.headSha);
        ahead = counts.ahead;
        behind = counts.behind;
        if (!isPrimary) {
          isMerged = isAncestor(primaryRoot, raw.headSha, baseRef);
        }
      }
    }

    const commitInfo = raw.headSha
      ? getLastCommitInfo(primaryRoot, raw.headSha, nowMs)
      : { timestampSec: null, ageDays: null, subject: null };

    const committedFiles =
      !isPrimary && baseRef && raw.headSha && raw.branch !== baseRef
        ? getCommittedChangedFiles(primaryRoot, baseRef, raw.headSha)
        : [];

    const committedSet = new Set(
      committedFiles.filter((f) => !isIgnoredPath(f, ignorePatterns)),
    );
    const dirtySet = new Set(
      wtState.dirtyFiles.filter((f) => !isIgnoredPath(f, ignorePatterns)),
    );
    const combinedFiles = [...new Set([...committedSet, ...dirtySet])].sort();

    for (const file of combinedFiles) {
      const inCommitted = committedSet.has(file);
      const inDirty = dirtySet.has(file);
      /** @type {"committed" | "working-tree" | "both"} */
      const source =
        inCommitted && inDirty ? "both" : inCommitted ? "committed" : "working-tree";
      let participants = fileMap.get(file);
      if (!participants) {
        participants = new Map();
        fileMap.set(file, participants);
      }
      participants.set(raw.path, {
        path: raw.path,
        branch: raw.branch,
        isPrimary,
        source,
      });
    }

    const artifacts = isPrimary ? [] : detectArtifactDirs(raw.path);

    /** @type {WorktreeReport["statusTag"]} */
    let statusTag = "clean";
    if (isPrimary) {
      statusTag = "primary";
    } else if (wtState.conflicted > 0 || wtState.inProgress.length > 0) {
      statusTag = "conflicted";
    } else if (dirty) {
      statusTag = "dirty";
    } else if (isMerged) {
      statusTag = "merged";
    } else if (commitInfo.ageDays !== null && commitInfo.ageDays >= staleDays) {
      statusTag = "stale";
    }

    worktrees.push({
      path: raw.path,
      isPrimary,
      isCurrent,
      bare: false,
      exists: true,
      branch: raw.branch,
      headSha: raw.headSha,
      shortSha,
      detached: raw.detached,
      locked: raw.locked,
      lockReason: raw.lockReason,
      prunable: raw.prunable,
      prunableReason: raw.prunableReason,
      dirty,
      staged: wtState.staged,
      modified: wtState.modified,
      untracked: wtState.untracked,
      conflicted: wtState.conflicted,
      inProgress: wtState.inProgress,
      ahead,
      behind,
      isMerged,
      lastCommitTs: commitInfo.timestampSec,
      lastCommitAgeDays: commitInfo.ageDays,
      lastCommitSubject: commitInfo.subject,
      changedFiles: combinedFiles,
      artifacts,
      statusTag,
    });
  }

  /** @type {FileCollision[]} */
  const collisions = [];
  for (const [file, participantsMap] of fileMap.entries()) {
    if (participantsMap.size < 2) continue;
    const hotspot = classifyHotspot(file);
    collisions.push({
      file,
      isLockfile: hotspot.isLockfile,
      isManifest: hotspot.isManifest,
      worktrees: [...participantsMap.values()],
    });
  }

  collisions.sort((a, b) => {
    const rankA = a.isLockfile ? 2 : a.isManifest ? 1 : 0;
    const rankB = b.isLockfile ? 2 : b.isManifest ? 1 : 0;
    if (rankB !== rankA) return rankB - rankA;
    if (b.worktrees.length !== a.worktrees.length) {
      return b.worktrees.length - a.worktrees.length;
    }
    return a.file.localeCompare(b.file);
  });

  /** @type {Finding[]} */
  const findings = [];

  if (!ignoredRules.has("wt.collision")) {
    for (const c of collisions) {
      const labels = c.worktrees
        .map((w) => w.branch || path.basename(w.path))
        .join(", ");
      const kindTag = c.isLockfile ? "Lockfile" : c.isManifest ? "Manifest" : "File";
      findings.push({
        ruleId: "wt.collision",
        severity: failOnCollision ? "error" : "warn",
        worktreePath: c.worktrees[0].path,
        branch: c.worktrees[0].branch,
        message: `${kindTag} "${c.file}" modified in ${c.worktrees.length} active worktrees (${labels})`,
        fix: c.isLockfile
          ? "Rebase one branch after merging the other and regenerate the lockfile instead of hand-merging."
          : "Coordinate or rebase these worktrees before merging to avoid merge conflicts.",
      });
    }
  }

  for (const wt of worktrees) {
    if (wt.bare) continue;
    if (wt.prunable && !ignoredRules.has("wt.prunable")) {
      findings.push({
        ruleId: "wt.prunable",
        severity: "error",
        worktreePath: wt.path,
        branch: wt.branch,
        message: `Missing worktree directory (${wt.prunableReason || "prunable"})`,
        fix: "Run `worktree-guard clean --yes` or `git worktree prune` to clean stale admin metadata.",
      });
      continue;
    }

    if (wt.inProgress.length > 0 && !ignoredRules.has("wt.in-progress")) {
      findings.push({
        ruleId: "wt.in-progress",
        severity: "warn",
        worktreePath: wt.path,
        branch: wt.branch,
        message: `Unfinished ${wt.inProgress.join("/")} in progress`,
        fix: "Finish or abort the in-progress git operation before merging or cleaning.",
      });
    }

    if (wt.isPrimary) continue;

    if (wt.locked && !ignoredRules.has("wt.locked")) {
      findings.push({
        ruleId: "wt.locked",
        severity: "warn",
        worktreePath: wt.path,
        branch: wt.branch,
        message: wt.lockReason ? `Worktree is locked (${wt.lockReason})` : "Worktree is locked",
        fix: "Unlock with `git worktree unlock <path>` once safe to prune.",
      });
    }

    if (wt.detached && !ignoredRules.has("wt.detached")) {
      findings.push({
        ruleId: "wt.detached",
        severity: "warn",
        worktreePath: wt.path,
        branch: null,
        message: `Secondary worktree is in detached HEAD state (${wt.shortSha || "unknown"})`,
        fix: "Create a branch with `git switch -c <branch>` if keeping work, or prune if disposable.",
      });
    }

    if (wt.dirty && !ignoredRules.has("wt.dirty")) {
      const parts = [];
      if (wt.staged) parts.push(`${wt.staged} staged`);
      if (wt.modified) parts.push(`${wt.modified} modified`);
      if (wt.untracked) parts.push(`${wt.untracked} untracked`);
      if (wt.conflicted) parts.push(`${wt.conflicted} conflicted`);
      findings.push({
        ruleId: "wt.dirty",
        severity: "warn",
        worktreePath: wt.path,
        branch: wt.branch,
        message: `Uncommitted changes (${parts.join(", ")})`,
        fix: "Commit, stash, or archive changes with `--save-patches` before removing this worktree.",
      });
    }

    if (wt.isMerged && !ignoredRules.has("wt.merged")) {
      findings.push({
        ruleId: "wt.merged",
        severity: "warn",
        worktreePath: wt.path,
        branch: wt.branch,
        message: `Branch "${wt.branch || wt.shortSha}" is already merged into ${baseRef}`,
        fix: "Remove cleanly with `worktree-guard clean --yes`.",
      });
    }

    if (
      wt.lastCommitAgeDays !== null &&
      wt.lastCommitAgeDays >= staleDays &&
      !ignoredRules.has("wt.stale")
    ) {
      findings.push({
        ruleId: "wt.stale",
        severity: "warn",
        worktreePath: wt.path,
        branch: wt.branch,
        message: `No new commits in ${wt.lastCommitAgeDays} day(s) (threshold ${staleDays}d)`,
        fix: "Review and merge, rebase, or prune this stale worktree.",
      });
    }
  }

  const secondary = worktrees.filter((w) => !w.isPrimary && !w.bare);
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;

  const status =
    errors > 0 || (strict && warnings > 0)
      ? "FAILED"
      : warnings > 0
        ? "WARN"
        : "OK";

  return {
    schemaVersion: 1,
    repoRoot: primaryRoot,
    currentRoot,
    configFile,
    baseRef,
    staleDays,
    strict,
    worktrees,
    collisions,
    findings,
    summary: {
      totalWorktrees: worktrees.length,
      secondaryWorktrees: secondary.length,
      dirtyCount: secondary.filter((w) => w.dirty).length,
      mergedCount: secondary.filter((w) => w.isMerged).length,
      staleCount: secondary.filter(
        (w) => w.lastCommitAgeDays !== null && w.lastCommitAgeDays >= staleDays,
      ).length,
      prunableCount: worktrees.filter((w) => w.prunable).length,
      lockedCount: secondary.filter((w) => w.locked).length,
      collisionCount: collisions.length,
      lockfileCollisionCount: collisions.filter((c) => c.isLockfile).length,
      errors,
      warnings,
    },
    status,
  };
}

/**
 * @typedef {{
 *   action: "prune" | "remove" | "skip",
 *   path: string,
 *   branch: string | null,
 *   reasons: string[],
 *   patchSavedTo: string | null,
 *   branchDeleted: boolean,
 * }} CleanDecision
 *
 * @typedef {{
 *   repoRoot: string,
 *   baseRef: string | null,
 *   applied: boolean,
 *   decisions: CleanDecision[],
 *   removedCount: number,
 *   prunedCount: number,
 *   skippedCount: number,
 *   errors: string[],
 * }} CleanPlan
 */

/**
 * Safely plan or execute cleanup of stale/merged/prunable secondary worktrees.
 * Never removes dirty, locked, or unmerged worktrees unless explicitly opted in.
 * @param {string} cwd
 * @param {{
 *   baseRef?: string,
 *   configPath?: string,
 *   yes?: boolean,
 *   force?: boolean,
 *   includeUnmerged?: boolean,
 *   olderThanDays?: number,
 *   deleteBranches?: boolean,
 *   savePatchesDir?: string,
 *   nowMs?: number,
 * }} [options]
 * @returns {CleanPlan}
 */
export function cleanWorktrees(cwd, options = {}) {
  const report = inspectWorktrees(cwd, {
    baseRef: options.baseRef,
    configPath: options.configPath,
    nowMs: options.nowMs,
  });

  const yes = Boolean(options.yes);
  const force = Boolean(options.force);
  const includeUnmerged = Boolean(options.includeUnmerged);
  const olderThan = options.olderThanDays;
  const deleteBranches = Boolean(options.deleteBranches);
  const savePatchesDir = options.savePatchesDir
    ? path.resolve(cwd, options.savePatchesDir)
    : null;

  /** @type {CleanDecision[]} */
  const decisions = [];
  /** @type {string[]} */
  const errors = [];

  let hasPrunable = false;

  for (const wt of report.worktrees) {
    if (wt.isPrimary || wt.bare) continue;

    if (wt.prunable) {
      hasPrunable = true;
      decisions.push({
        action: "prune",
        path: wt.path,
        branch: wt.branch,
        reasons: ["directory missing on disk"],
        patchSavedTo: null,
        branchDeleted: false,
      });
      continue;
    }

    /** @type {string[]} */
    const blockReasons = [];

    if (wt.isCurrent) {
      blockReasons.push("currently inside this worktree");
    }
    if (wt.locked && !force) {
      blockReasons.push(wt.lockReason ? `locked (${wt.lockReason})` : "locked");
    }
    if (wt.inProgress.length > 0 && !force) {
      blockReasons.push(`unfinished ${wt.inProgress.join("/")} in progress`);
    }
    if (wt.dirty && !force) {
      const parts = [];
      if (wt.staged) parts.push(`${wt.staged} staged`);
      if (wt.modified) parts.push(`${wt.modified} modified`);
      if (wt.untracked) parts.push(`${wt.untracked} untracked`);
      if (wt.conflicted) parts.push(`${wt.conflicted} conflicted`);
      blockReasons.push(`uncommitted changes (${parts.join(", ")})`);
    }
    if (!wt.isMerged && !includeUnmerged && !force) {
      blockReasons.push(
        wt.ahead > 0
          ? `unmerged (${wt.ahead} commit(s) ahead of ${report.baseRef || "base"})`
          : `not merged into ${report.baseRef || "base"}`,
      );
    }
    if (
      olderThan !== undefined &&
      (wt.lastCommitAgeDays === null || wt.lastCommitAgeDays < olderThan)
    ) {
      blockReasons.push(
        `age ${wt.lastCommitAgeDays ?? 0}d is below --older-than ${olderThan}d`,
      );
    }

    if (blockReasons.length > 0) {
      decisions.push({
        action: "skip",
        path: wt.path,
        branch: wt.branch,
        reasons: blockReasons,
        patchSavedTo: null,
        branchDeleted: false,
      });
      continue;
    }

    /** @type {string[]} */
    const removeReasons = [];
    if (wt.isMerged) removeReasons.push(`merged into ${report.baseRef || "base"}`);
    else if (includeUnmerged) removeReasons.push("clean (--include-unmerged)");
    if (force && wt.dirty) removeReasons.push("forced cleanup (--force)");
    if (olderThan !== undefined) {
      removeReasons.push(`age ${wt.lastCommitAgeDays}d >= ${olderThan}d`);
    }
    if (removeReasons.length === 0) removeReasons.push("eligible for cleanup");

    decisions.push({
      action: "remove",
      path: wt.path,
      branch: wt.branch,
      reasons: removeReasons,
      patchSavedTo: null,
      branchDeleted: false,
    });
  }

  let removedCount = 0;
  let prunedCount = 0;

  if (yes) {
    if (hasPrunable) {
      const pruneRes = execGit(report.repoRoot, ["worktree", "prune"]);
      if (!pruneRes.ok) {
        errors.push(`git worktree prune failed: ${pruneRes.stderr.trim()}`);
      } else {
        prunedCount = decisions.filter((d) => d.action === "prune").length;
      }
    }

    for (const d of decisions) {
      if (d.action !== "remove") continue;

      if (savePatchesDir) {
        const wt = report.worktrees.find((w) => w.path === d.path);
        if (wt && wt.dirty) {
          const patch = captureWorktreePatch(d.path);
          if (patch.trim()) {
            fs.mkdirSync(savePatchesDir, { recursive: true });
            const slug = (d.branch || path.basename(d.path))
              .replace(/[^a-zA-Z0-9._-]+/g, "-")
              .replace(/^-+|-+$/g, "");
            const patchPath = path.join(
              savePatchesDir,
              `${slug || "worktree"}-${wt.shortSha || "head"}.patch`,
            );
            fs.writeFileSync(patchPath, patch, "utf8");
            d.patchSavedTo = patchPath;
          }
        }
      }

      const rmArgs = ["worktree", "remove"];
      if (force) rmArgs.push("--force");
      rmArgs.push(d.path);

      const rmRes = execGit(report.repoRoot, rmArgs);
      if (!rmRes.ok) {
        errors.push(`Failed to remove ${d.path}: ${rmRes.stderr.trim()}`);
        continue;
      }
      removedCount++;

      if (deleteBranches && d.branch) {
        const branchArgs = ["branch", force ? "-D" : "-d", d.branch];
        const brRes = execGit(report.repoRoot, branchArgs);
        if (brRes.ok) {
          d.branchDeleted = true;
        } else {
          errors.push(`Removed worktree, but could not delete branch "${d.branch}": ${brRes.stderr.trim()}`);
        }
      }
    }
  }

  return {
    repoRoot: report.repoRoot,
    baseRef: report.baseRef,
    applied: yes,
    decisions,
    removedCount,
    prunedCount,
    skippedCount: decisions.filter((d) => d.action === "skip").length,
    errors,
  };
}

/**
 * Create a new worktree safely without colliding with existing branches or directories.
 * @param {string} cwd
 * @param {string} branch
 * @param {{ baseRef?: string, targetPath?: string }} [options]
 * @returns {{ repoRoot: string, worktreePath: string, branch: string, createdBranch: boolean, baseRef: string | null }}
 */
export function createWorktree(cwd, branch, options = {}) {
  const cleanBranch = branch.trim();
  if (!cleanBranch || cleanBranch.startsWith("-") || /\s/.test(cleanBranch)) {
    throw new Error(`Invalid branch name "${branch}".`);
  }

  const { primaryRoot, worktrees } = getRepoWorktrees(cwd);
  const existing = worktrees.find((w) => w.branch === cleanBranch);
  if (existing) {
    throw new Error(
      `Branch "${cleanBranch}" already has an active worktree at: ${existing.path}`,
    );
  }

  const slug = cleanBranch
    .replaceAll("/", "-")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const defaultPath = path.join(
    path.dirname(primaryRoot),
    `${path.basename(primaryRoot)}-${slug || "wt"}`,
  );
  const worktreePath = options.targetPath
    ? path.resolve(cwd, options.targetPath)
    : defaultPath;

  if (fs.existsSync(worktreePath)) {
    throw new Error(`Target worktree directory already exists: ${worktreePath}`);
  }

  const branchRefExists = execGit(primaryRoot, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${cleanBranch}`,
  ]).ok;

  if (branchRefExists) {
    runGitOrThrow(primaryRoot, ["worktree", "add", worktreePath, cleanBranch]);
    return {
      repoRoot: primaryRoot,
      worktreePath,
      branch: cleanBranch,
      createdBranch: false,
      baseRef: null,
    };
  }

  const baseRef = detectBaseRef(primaryRoot, worktrees, options.baseRef);
  if (!baseRef) {
    throw new Error("Cannot determine base ref for new worktree branch.");
  }

  runGitOrThrow(primaryRoot, [
    "worktree",
    "add",
    "-b",
    cleanBranch,
    worktreePath,
    baseRef,
  ]);

  return {
    repoRoot: primaryRoot,
    worktreePath,
    branch: cleanBranch,
    createdBranch: true,
    baseRef,
  };
}
