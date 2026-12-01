# Changelog

All notable changes to pkg-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.2.1 - 2026-12-01

### Changed
- Plugin hook now declares `node` as its command with the script path in `args`, instead of a shell command string, so it starts the same way on Windows, macOS and Linux.
- The hook can only deny or ask; it never approves a tool call. When it has nothing to say it prints nothing and Claude Code's normal permission flow applies.
- Plugin MCP server config no longer passes `CLAUDE_PROJECT_DIR`; the server uses its working directory, which Claude Code sets to the project.
- Plugin icon moved to `.claude-plugin/icon.png`, where the Claude plugin directory expects it.

## 0.2.0 - 2026-12-01

### Added
- Library API (`src/api.js`, also the package entry point): `checkCommand`, `checkPackages`, `scanProject`, `extractInstallTargets` and `formatReportText` return structured reports without printing.
- Zero-dependency MCP server (`pkg-guard-mcp`, `src/mcp.js`) with `check_packages`, `check_install_command` and `scan_dependencies`, plus shared tool definitions in `src/mcp-tools.js`.
- Claude Code `PreToolUse` hook (`pkg-guard-hook`, `src/hook.js`) that denies install commands adding hallucinated (404), typosquatted or insecure-URL packages and asks before brand-new, low-maturity or deprecated ones. Tuned with the new `hook` section of `.pkg-guard.json`.
- Claude Code plugin manifest in this folder (`.claude-plugin/plugin.json`, `hooks/hooks.json`, `skills/vet-dependencies`, `assets/icon.png`), so the folder installs as the `pkg-guard` plugin with the hook, the MCP server and a skill.

### Documentation
- Add `PRIVACY.md`: only package names are sent, to the public registries, and only for registry lookups; no telemetry.

### Fixed
- Install command parsing no longer reads shell redirects (`2>&1`, `> out.log`, `&>`, `1>&2`) or a trailing `&` as package names.

## 0.1.0 - 2026-12-01

First release.

- Add multi-ecosystem dependency extractor supporting `package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`, git diffs (`--diff`, `--staged`, `--changed`), and shell install commands (`cmd`).
- Add offline typosquatting and AI-hallucination affix detector against curated top npm, PyPI, and crates.io packages using Damerau-Levenshtein distance, separator swaps, and common affix patterns.
- Add static supply-chain rules for unpinned wildcard/`latest` specifiers, insecure/remote tarball or git URLs, custom registry overrides, `package.json` install lifecycle scripts, and risky exec patterns.
- Add zero-dependency live registry verification (`--verify` on `scan`, default on `cmd`) against npm, PyPI, and crates.io to detect non-existent (404) hallucinated packages, newly registered slopsquatting candidates, low-maturity packages, and deprecated/yanked releases.
- Support `.pkg-guard.json` configuration (`init`), inline `pkg-guard-ignore` suppressions, and human, `--json`, `--md`, and `--sarif` (SARIF 2.1.0) outputs.
