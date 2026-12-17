// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseWorktreePorcelain } from "../src/git.js";
import { cleanWorktrees, inspectWorktrees } from "../src/inspector.js";
import { run } from "../src/main.js";

/**
 * Run git synchronously in a test fixture repo.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

/**
 * Create an isolated temporary git repo with an initial commit on `main`.
 * @returns {{ root: string, repo: string, cleanup: () => void }}
 */
function createTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-guard-test-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test Bot"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Test Repo\n", "utf8");
  fs.writeFileSync(path.join(repo, "package.json"), '{"name":"demo"}\n', "utf8");
  fs.writeFileSync(path.join(repo, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 1;\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial commit"]);

  return {
    root,
    repo,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Invoke CLI `run()` capturing stdout/stderr.
 * @param {string[]} argv
 * @param {string} cwd
 */
async function execCli(argv, cwd) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    cwd,
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe("parseWorktreePorcelain", () => {
  it("parses paths with spaces, locked reasons, prunable, and detached entries", () => {
    const sample = [
      "worktree /tmp/my repo",
      "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "branch refs/heads/main",
      "",
      "worktree /tmp/my repo-agent-1",
      "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "branch refs/heads/feat/auth",
      "locked active agent session",
      "",
      "worktree /tmp/my repo-gone",
      "HEAD cccccccccccccccccccccccccccccccccccccccc",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");

    const parsed = parseWorktreePorcelain(sample);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].branch, "main");
    assert.equal(parsed[1].locked, true);
    assert.equal(parsed[1].lockReason, "active agent session");
    assert.equal(parsed[1].branch, "feat/auth");
    assert.equal(parsed[2].detached, true);
    assert.equal(parsed[2].prunable, true);
    assert.match(parsed[2].prunableReason || "", /non-existent/);
  });
});

describe("worktree-guard inspection & collisions", () => {
  it("reports healthy single-worktree repo as OK", async () => {
    const { repo, cleanup } = createTempRepo();
    try {
      const res = await execCli(["check", "--json"], repo);
      assert.equal(res.code, 0);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, "OK");
      assert.equal(report.baseRef, "main");
      assert.equal(report.worktrees.length, 1);
      assert.equal(report.collisions.length, 0);
    } finally {
      cleanup();
    }
  });

  it("detects cross-worktree source and lockfile collisions and heavy caches", async () => {
    const { root, repo, cleanup } = createTempRepo();
    try {
      const wt1 = path.join(root, "wt-agent-a");
      const wt2 = path.join(root, "wt-agent-b");
      git(repo, ["worktree", "add", "-b", "feat/agent-a", wt1, "main"]);
      git(repo, ["worktree", "add", "-b", "feat/agent-b", wt2, "main"]);

      // Agent A commits changes to src/app.js and package-lock.json
      fs.writeFileSync(path.join(wt1, "src", "app.js"), "export const v = 2;\n", "utf8");
      fs.writeFileSync(path.join(wt1, "package-lock.json"), '{"lockfileVersion":3,"a":1}\n', "utf8");
      git(wt1, ["add", "."]);
      git(wt1, ["commit", "-m", "agent a updates"]);

      // Agent B commits package-lock.json and leaves uncommitted edit in src/app.js + node_modules cache
      fs.writeFileSync(path.join(wt2, "package-lock.json"), '{"lockfileVersion":3,"b":2}\n', "utf8");
      git(wt2, ["add", "package-lock.json"]);
      git(wt2, ["commit", "-m", "agent b lockfile"]);
      fs.writeFileSync(path.join(wt2, "src", "app.js"), "export const v = 3;\n", "utf8");
      fs.mkdirSync(path.join(wt2, "node_modules"), { recursive: true });

      const checkRes = await execCli(["check", "--json"], repo);
      assert.equal(checkRes.code, 1);
      const report = JSON.parse(checkRes.stdout);
      assert.equal(report.status, "FAILED");
      assert.equal(report.summary.collisionCount, 2);
      assert.equal(report.summary.lockfileCollisionCount, 1);

      // Lockfile collision must be sorted first
      assert.equal(report.collisions[0].file, "package-lock.json");
      assert.equal(report.collisions[0].isLockfile, true);
      assert.equal(report.collisions[1].file, "src/app.js");

      const agentB = report.worktrees.find((/** @type {any} */ w) => w.branch === "feat/agent-b");
      assert.ok(agentB.artifacts.includes("node_modules"));
      assert.equal(agentB.dirty, true);

      // Ignoring files removes them from collision check
      const ignoredRes = await execCli(
        ["collisions", "--ignore", "package-lock.json", "--ignore", "src/**", "--json"],
        repo,
      );
      assert.equal(ignoredRes.code, 0);
      const ignoredReport = JSON.parse(ignoredRes.stdout);
      assert.equal(ignoredReport.collisions.length, 0);
    } finally {
      cleanup();
    }
  });

  it("flags prunable, locked, detached, merged, and stale worktrees", () => {
    const { root, repo, cleanup } = createTempRepo();
    try {
      const wtMerged = path.join(root, "wt-merged");
      const wtLocked = path.join(root, "wt-locked");
      const wtGone = path.join(root, "wt-gone");

      git(repo, ["worktree", "add", "-b", "feat/merged", wtMerged, "main"]);
      fs.writeFileSync(path.join(wtMerged, "README.md"), "# Merged\n", "utf8");
      git(wtMerged, ["add", "README.md"]);
      git(wtMerged, ["commit", "-m", "merged work"]);
      git(repo, ["merge", "--no-ff", "feat/merged", "-m", "merge feat/merged"]);

      git(repo, ["worktree", "add", "--detach", wtLocked, "main"]);
      git(repo, ["worktree", "lock", "--reason", "keeping around", wtLocked]);

      git(repo, ["worktree", "add", "-b", "feat/gone", wtGone, "main"]);
      fs.rmSync(wtGone, { recursive: true, force: true });

      // Simulate 30 days in the future for stale detection
      const futureMs = Date.now() + 30 * 86_400_000;
      const report = inspectWorktrees(repo, { staleDays: 14, nowMs: futureMs });

      const ruleIds = new Set(report.findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has("wt.merged"));
      assert.ok(ruleIds.has("wt.locked"));
      assert.ok(ruleIds.has("wt.detached"));
      assert.ok(ruleIds.has("wt.prunable"));
      assert.ok(ruleIds.has("wt.stale"));
      assert.equal(report.status, "FAILED");
    } finally {
      cleanup();
    }
  });
});

describe("worktree-guard clean & create", () => {
  it("defaults clean to dry-run and protects dirty, locked, and unmerged worktrees", async () => {
    const { root, repo, cleanup } = createTempRepo();
    try {
      const wtMerged = path.join(root, "wt-merged");
      const wtDirtyMerged = path.join(root, "wt-dirty");
      const wtUnmerged = path.join(root, "wt-unmerged");
      const wtGone = path.join(root, "wt-gone");

      git(repo, ["worktree", "add", "-b", "feat/merged", wtMerged, "main"]);
      fs.writeFileSync(path.join(wtMerged, "m.txt"), "ok\n", "utf8");
      git(wtMerged, ["add", "m.txt"]);
      git(wtMerged, ["commit", "-m", "m"]);
      git(repo, ["merge", "--no-ff", "feat/merged", "-m", "merge feat/merged"]);

      git(repo, ["worktree", "add", "-b", "feat/dirty", wtDirtyMerged, "main"]);
      fs.writeFileSync(path.join(wtDirtyMerged, "unsaved.txt"), "wip\n", "utf8");

      git(repo, ["worktree", "add", "-b", "feat/unmerged", wtUnmerged, "main"]);
      fs.writeFileSync(path.join(wtUnmerged, "u.txt"), "ahead\n", "utf8");
      git(wtUnmerged, ["add", "u.txt"]);
      git(wtUnmerged, ["commit", "-m", "ahead"]);

      git(repo, ["worktree", "add", "-b", "feat/gone", wtGone, "main"]);
      fs.rmSync(wtGone, { recursive: true, force: true });

      // Dry-run does not delete wtMerged
      const dry = await execCli(["clean"], repo);
      assert.equal(dry.code, 0);
      assert.match(dry.stdout, /DRY-RUN/);
      assert.ok(fs.existsSync(wtMerged));

      // Real run removes ONLY wtMerged and prunes wtGone, protecting dirty & unmerged
      const applied = await execCli(["clean", "--yes", "--delete-branches", "--json"], repo);
      assert.equal(applied.code, 0);
      const plan = JSON.parse(applied.stdout);
      assert.equal(plan.applied, true);
      assert.equal(plan.removedCount, 1);
      assert.equal(plan.prunedCount, 1);
      assert.equal(plan.skippedCount, 2);
      assert.equal(fs.existsSync(wtMerged), false);
      assert.equal(fs.existsSync(wtDirtyMerged), true);
      assert.equal(fs.existsSync(wtUnmerged), true);

      // Merged branch should be deleted
      const branches = git(repo, ["branch"]);
      assert.ok(!branches.includes("feat/merged"));

      // Forced clean with --save-patches archives uncommitted diff before removing dirty worktree
      const patchDir = path.join(root, "patches");
      fs.writeFileSync(path.join(wtDirtyMerged, "README.md"), "# Salvage me\n", "utf8");
      const forced = cleanWorktrees(repo, {
        yes: true,
        force: true,
        savePatchesDir: patchDir,
      });
      assert.equal(forced.errors.length, 0);
      assert.equal(fs.existsSync(wtDirtyMerged), false);
      const patches = fs.readdirSync(patchDir);
      assert.equal(patches.length, 1);
      const patchBody = fs.readFileSync(path.join(patchDir, patches[0]), "utf8");
      assert.match(patchBody, /Salvage me/);
      assert.match(patchBody, /unsaved\.txt/);
    } finally {
      cleanup();
    }
  });

  it("creates new worktrees safely and blocks duplicate branch checkouts", async () => {
    const { root, repo, cleanup } = createTempRepo();
    try {
      const target = path.join(root, "custom-wt");
      const created = await execCli(["create", "feat/new-one", "--path", target, "--json"], repo);
      assert.equal(created.code, 0);
      const info = JSON.parse(created.stdout);
      assert.equal(info.branch, "feat/new-one");
      assert.equal(info.createdBranch, true);
      assert.ok(fs.existsSync(target));

      // Duplicate create on same branch fails cleanly with exit 2
      const dup = await execCli(["create", "feat/new-one"], repo);
      assert.equal(dup.code, 2);
      assert.match(dup.stderr, /already has an active worktree/);
    } finally {
      cleanup();
    }
  });

  it("supports init, rules, markdown output, help, version, and non-git errors", async () => {
    const { root, repo, cleanup } = createTempRepo();
    try {
      const initRes = await execCli(["init"], repo);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(repo, ".worktree-guard.json")));

      const initAgain = await execCli(["init"], repo);
      assert.equal(initAgain.code, 2);

      const rulesRes = await execCli(["rules"], repo);
      assert.equal(rulesRes.code, 0);
      assert.match(rulesRes.stdout, /wt\.collision/);

      const mdRes = await execCli(["status", "--md"], repo);
      assert.equal(mdRes.code, 0);
      assert.match(mdRes.stdout, /## worktree-guard report/);

      const helpRes = await execCli(["--help"], repo);
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.stdout, /worktree-guard/);

      const verRes = await execCli(["--version"], repo);
      assert.equal(verRes.code, 0);
      assert.match(verRes.stdout, /^0\.1\.0/);

      const nonGit = path.join(root, "not-a-repo");
      fs.mkdirSync(nonGit, { recursive: true });
      const errRes = await execCli(["status"], nonGit);
      assert.equal(errRes.code, 2);
      assert.match(errRes.stderr, /Not inside a git repository/);
    } finally {
      cleanup();
    }
  });
});
