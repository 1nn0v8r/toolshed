# worktree-guard

Zero-dependency CLI that audits git worktrees, detects cross-worktree file and lockfile collisions, and safely prunes stale or merged agent workspaces without losing uncommitted work.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20, `git` on `PATH`
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Configuration](#configuration)
- [Rules](#rules)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

Running multiple AI coding agents in parallel with `git worktree` prevents agents from trampling each other's working directory, but creates three daily headaches:

1. **Silent merge & lockfile collisions:** Two active worktrees edit `package.json`, `package-lock.json`, or the same core module at once, and you only discover the conflict after merging the first branch.
2. **Unsafe worktree cleanup:** Running `git worktree remove --force` destroys uncommitted edits or untracked files from stalled agents, while leaving old worktrees around keeps `node_modules` and `dist` caches piling up on disk.
3. **Ghost & stale workspaces:** Deleted directories leave behind `prunable` admin entries, merged branches stay checked out, and detached HEAD worktrees get forgotten.

`worktree-guard` solves all three with one zero-dependency CLI:

- **`worktree-guard status` / `check`** inventories every worktree, reports dirty/ahead/behind/merged/age state and cache directories, and enforces health rules in CI or pre-merge hooks.
- **`worktree-guard collisions`** builds a cross-worktree overlap matrix highlighting lockfiles, manifests, and source files touched by multiple active worktrees.
- **`worktree-guard clean`** defaults to a dry-run preview and only removes clean, merged, or prunable worktrees when `--yes` is passed, protecting dirty, locked, and unmerged workspaces (with optional `--save-patches` salvage).

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/worktree-guard
npm install
```

Run directly with Node.js:

```bash
node /abs/path/to/toolshed/tools/worktree-guard/src/cli.js --help
```

Or install globally (or run via the root `toolshed worktree-guard` command):

```bash
npm install -g .
worktree-guard --help
```

---

## Usage

### Inspect all worktrees and collisions

```bash
# Show worktree table, cross-worktree collisions, and findings
worktree-guard
worktree-guard status

# Enforce blocking gate (exits 1 on collisions, prunable entries, or warnings with --strict)
worktree-guard check --base main
worktree-guard check --strict

# Focus only on cross-worktree file & lockfile overlaps
worktree-guard collisions --md
worktree-guard collisions --json
```

Sample output:

```text
worktree-guard: /abs/path/to/repo (base: main)

Worktrees (3):
  state       branch / head              ahead/behind  dirty  age    path
  PRIMARY     main                       -             0      today  /abs/path/to/repo
  DIRTY       feat/agent-auth            +2/-0         1      today  /abs/path/to/repo-agent-auth [caches:node_modules]
  MERGED      feat/agent-docs            +0/-1         0      3d     /abs/path/to/repo-agent-docs

Collisions (1):
  [LOCKFILE] package-lock.json -> feat/agent-auth(committed), feat/agent-docs(working-tree)

Findings (3):
  [ERROR] wt.collision (feat/agent-auth): Lockfile "package-lock.json" modified in 2 active worktrees (feat/agent-auth, feat/agent-docs)
          Fix: Rebase one branch after merging the other and regenerate the lockfile instead of hand-merging.
  [WARN]  wt.dirty (feat/agent-auth): Uncommitted changes (1 modified)
          Fix: Commit, stash, or archive changes with `--save-patches` before removing this worktree.
  [WARN]  wt.merged (feat/agent-docs): Branch "feat/agent-docs" is already merged into main
          Fix: Remove cleanly with `worktree-guard clean --yes`.

Summary: 2 secondary, 1 collision(s), 1 dirty, 1 merged, 0 prunable
Status: FAILED
```

### Safely prune merged or prunable worktrees

`worktree-guard clean` runs in **dry-run mode by default** and never deletes dirty, locked, or unmerged worktrees unless explicitly requested:

```bash
# Preview what would be cleaned vs. protected
worktree-guard clean

# Apply safe removals (prunable + clean merged worktrees) and delete merged branches
worktree-guard clean --yes --delete-branches

# Also clean clean unmerged worktrees older than 21 days
worktree-guard clean --yes --include-unmerged --older-than 21

# Archive uncommitted changes as .patch files before forcing cleanup of abandoned worktrees
worktree-guard clean --yes --force --save-patches /abs/path/to/saved-patches
```

### Create a new worktree safely

```bash
# Create ../<repo>-feat-billing from main (blocks if branch already has a worktree)
worktree-guard create feat/billing

# Specify a custom base branch or target path
worktree-guard create feat/billing --base develop --path /abs/path/to/wt-billing
```

---

## Configuration

Generate a starter `.worktree-guard.json` with `worktree-guard init`, or create one manually at your repository root (or pass `--config /abs/path/to/.worktree-guard.json`):

```json
{
  "baseBranch": "main",
  "staleDays": 14,
  "ignoreRules": [],
  "ignoreFiles": ["dist/**", "coverage/**"],
  "failOnCollision": true,
  "strict": false
}
```

| Field | Type | Description | Default |
|---|---|---|---|
| `baseBranch` | `string` | Base branch/ref for diff and merge checks (`""` auto-detects `main`/`master`) | `""` |
| `staleDays` | `number` | Days without commits before flagging `wt.stale` | `14` |
| `ignoreRules` | `string[]` | Rule IDs to disable | `[]` |
| `ignoreFiles` | `string[]` | Glob patterns to exclude from collision detection | `[]` |
| `failOnCollision` | `boolean` | Treat `wt.collision` as an `error` (`false` downgrades to `warn`) | `true` |
| `strict` | `boolean` | Treat warnings as blocking errors in `check` | `false` |

---

## Rules

Run `worktree-guard rules` to inspect all built-in rules and their status:

| Rule ID | Severity | Description |
|---|---|---|
| `wt.collision` | `error` | Two or more active worktrees modify the same file or lockfile relative to base |
| `wt.prunable` | `error` | Worktree admin record points to a missing directory on disk |
| `wt.in-progress` | `warn` | Worktree has an unfinished merge, rebase, cherry-pick, revert, or bisect |
| `wt.locked` | `warn` | Worktree is locked against automatic pruning |
| `wt.detached` | `warn` | Secondary worktree is on a detached HEAD |
| `wt.dirty` | `warn` | Secondary worktree has uncommitted or untracked changes |
| `wt.merged` | `warn` | Secondary worktree branch is already merged into the base branch |
| `wt.stale` | `warn` | Secondary worktree has no commits newer than `staleDays` |

---

## Exit codes

- `0`: Healthy status, dry-run preview, or `check` passed without blocking findings
- `1`: Blocking findings in `check` or `collisions`, or git errors during `clean`
- `2`: Invalid CLI usage, config error, missing branch/directory, or non-git folder

---

## Troubleshooting

- **Base branch not detected:** Pass `--base <ref>` or set `baseBranch` in `.worktree-guard.json` if your repository uses a branch other than `main` or `master`.
- **Squash-merged worktree still flagged unmerged:** Git's `merge-base --is-ancestor` cannot prove a squash-merge commit matches a branch history; once reviewed, remove it with `worktree-guard clean --yes --include-unmerged`.
- **Clean refuses to remove the current directory:** `worktree-guard clean` intentionally skips whichever worktree your shell `cwd` is currently inside. Run from the primary repository root instead.

---

## Development

```bash
cd tools/worktree-guard
npm install
npm run typecheck
npm test
```
