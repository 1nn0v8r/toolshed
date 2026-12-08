# Changelog

All notable changes to dev-context-mcp. Versions follow [Semantic Versioning](https://semver.org).

## Unreleased

### Added
- Local token usage and savings ledger (`~/.toolshed/usage.jsonl`, opt-out via `TOOLSHED_TRACK_USAGE=0`) recording `tokensSpent`, `baselineTokens`, `tokensSaved`, and latency for every tool call (#93).

## 4.1.0 - 2026-12-01

### Added
- `supply-chain` module (enabled by default) with `check_packages`, `check_install_command`, and `scan_dependencies` to catch AI-hallucinated (slopsquatted), typosquatted, brand-new, and deprecated packages across npm, PyPI, crates.io, and Go (#78).
- `npm run build:plugin` bundle script using `esbuild` with code splitting so the Claude Code plugin runs with zero `npm install` and stays under the 1 MB per-file limit (#78).

### Changed
- `db` module now loads `mysql2` lazily on first MySQL use, keeping startup fast and splitting the driver into its own plugin chunk (#78).

### Fixed
- Updated transitive and direct dependencies (`@modelcontextprotocol/sdk`, `body-parser`, `esbuild`, `fast-uri`, `hono`, `ip-address`, `proxy-addr`, `qs`, `zod`) to resolve all reported security advisories (`0 vulnerabilities`).

## 4.0.0 - 2026-11-25

### Added
- Consolidated `git-history`, `diagnostics`, `test-report`, and opt-in `db` (read-only PostgreSQL/MySQL) modules directly into `dev-context-mcp`.
- Toggleable module loading via `MCP_MODULES`, `MCP_DISABLED_MODULES`, `--modules=...`, and `--disable-modules=...` (with `db` auto-enabled when `DATABASE_URL` is set).
- Consolidated module test suites and smoke tests.

### Changed
- Bumped version to `4.0.0` to reflect the unified modular MCP architecture.
- Updated `Dockerfile` to copy `modules/` and include `git` for git-history tools.
- Relicensed from MIT to GNU AGPL-3.0-only.

## 3.1.0 - 2026-11-17

### Added
- `get_project_manifest` and `get_architecture_docs` for compact project orientation.
- Optional `repoRoot` argument on every repo-aware tool.
- Search now covers Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Swift, Vue, Svelte and shell files.
- `npm install` builds the server automatically.

### Changed
- `run_command` picks its shell per OS: `/bin/sh` on macOS/Linux, Git Bash on Windows when installed, else `cmd.exe`.
- Long command output keeps both the start and the end.
- `read_file_range` defaults to a 150-line window from `startLine`.
- JSON output is compact, and the project tree is sorted before truncating.

### Fixed
- Failed commands no longer print stderr twice.
- `find_todos` no longer drops results containing the text "No ".
- `read_file_range` no longer returns nothing when `startLine` is past 150.

## 3.0.0 - 2026-06-25

First public version: stdio and hardened HTTP transports, capability tiers, ripgrep search, web and browser tools, Docker stack with SearXNG.
