# Changelog

All notable changes to worktree-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-02

First release.

- Add `status`, `check`, and `collisions` commands to inventory git worktrees, surface dirty/ahead/behind/merged/age state and heavy cache directories (`node_modules`, `.next`, `dist`, `target`, `.venv`), and detect cross-worktree file and lockfile collisions.
- Add safe-by-default `clean` command (dry-run unless `--yes` is passed) that protects dirty, locked, in-progress, and unmerged worktrees while pruning missing directories and clean merged workspaces, with optional `--delete-branches` and `--save-patches` salvage.
- Add `create`, `rules`, and `init` commands, `.worktree-guard.json` configuration, and human, `--json`, and `--md` output formats.
