# Changelog

All notable changes to the unified `toolshed` package (CLI, Web UI installer, Docker stack, and consolidated MCP server).

## 1.6.0 - 2026-12-14

### Added
- **Browser** setting on the Overview: pick the browser that opens pages for your AI clients. It starts on the system default and applies to every client at once, without a restart.
- `browse_page` and `screenshot` work in a normal install. They needed a separate Playwright download.
- `web_search` searches the whole web without a key, an account or Docker, using Exa. If Exa does not answer, it tries DuckDuckGo, then Stack Overflow, MDN, GitHub, Hacker News and Wikipedia. Set `MCP_EXA=0` to never send searches to Exa.

- 13 new command line tools, each run as `toolshed <name>`:
  - Checks before you commit: `sec-guard`, `resilience-guard`, `verify-guard`, `migrate-guard`, `ci-guard`, `dup-check`, `wire-check` and `contract-check`.
  - MCP servers and AI clients: `mcp-lock`, `mcp-probe` and `perm-guard`.
  - Daily work: `log-brief` shortens build and CI logs, `worktree-guard` finds clashing git worktrees.

### Changed
- The Overview is easier to scan. **All tools** is one row per module with its status, calls and savings, and opens to list its tools by use. AI clients with a problem come first, CLI tools are grouped, and the biggest savers have bars.
- Ships `dev-context-mcp` 4.3.0. See `tools/dev-context-mcp/CHANGELOG.md`.
- Rebuilt the Claude Code plugin (1.4.0) from `dev-context-mcp` 4.3.0.

## 1.5.0 - 2026-12-13

### Changed
- New **Overview** in Toolshed UI. It shows tokens saved and spent over time, every tool with its call count, the latest calls, and what needs attention: clients running another or missing copy of `dev-context`, unreadable configs, and tools that still need a key or Playwright. The count of tools that are on now comes from the connected clients' real configs. Numbers refresh every 15 seconds.
- The usage tables say "found errors" when a diagnostics tool reports code errors, instead of marking the call as failed.
- Ships `dev-context-mcp` 4.2.0. Savings on the **Token Usage** dashboard are now recorded for every tool that trims output, not only file reads, and `run_command` trims long output by default. See `tools/dev-context-mcp/CHANGELOG.md`.
- Rebuilt the Claude Code plugin (1.3.0) from `dev-context-mcp` 4.2.0.

### Fixed
- Updating a connected client keeps its own settings. It rewrote the whole `dev-context` entry, which dropped allow lists, timeouts, keys and the chosen modules.
- The UI no longer fills in `REPO_ROOT` with the folder it was started from, which pinned clients to the wrong project.
- Security and correctness fixes in `dev-context-mcp`: `get_env_vars` and `run_select` no longer expose secret values, `fetch_url` blocks more forms of private address in hardened HTTP mode, and `edit_file` writes `$` sequences literally.

## 1.4.0 - 2026-12-08

### Added
- Real per-module MCP schema token measurement in Toolshed UI (`cli/usage.js`), replacing the static `toolCount * 95` estimate and dynamically reading the `dev-context-mcp` version from `package.json`.
- Local token usage and savings ledger (`~/.toolshed/usage.jsonl`) in `dev-context-mcp` (`tools/dev-context-mcp/src/usage.ts`) tracking `tokensSpent`, `baselineTokens`, `tokensSaved`, and latency per tool call (disable with `TOOLSHED_TRACK_USAGE=0`).
- **Token Usage** dashboard tab in Toolshed UI (`GET /api/usage?range=24h|7d|all`, `POST /api/usage/reset`) showing total calls, tokens spent, tokens saved, reduction percentage, per-tool breakdown, and recent calls.

## 1.3.3 - 2026-12-06

### Fixed
- Fixed GitHub Actions step `if:` expression for optional Azure Trusted Signing in `.github/workflows/release.yml` (check via step output instead of direct `secrets.*` reference).

## 1.3.2 - 2026-12-06

### Added
- Silent Windows GUI tray launcher (`toolshed-ui.exe`) for the `.msi` installer: launches Toolshed UI with no terminal window, reuses an already-running instance on port `4317`, and adds a system tray menu (**Open Toolshed UI** / **Exit Toolshed**).
- Multi-resolution `packaging/toolshed.ico` icon embedded in `toolshed-ui.exe`, Start Menu shortcut, system tray, and Windows Installed Apps (`ARPPRODUCTICON`).
- Conditional Windows code signing in `.github/workflows/release.yml` supporting both Azure Trusted Signing and PFX certificates (`signtool.exe`).

## 1.3.1 - 2026-12-06

### Fixed
- Windows `.msi` release packaging: extract bundled Node.js with Windows built-in `tar` instead of `Expand-Archive` to avoid PS5/PS7 module conflicts on `windows-latest` (#88).

## 1.3.0 - 2026-12-06

### Added
- Self-contained native OS installer packages built and attached to GitHub Releases (bundled Node.js 22 runtime, no prerequisites required):
  - Windows `.msi` (`toolshed-<ver>-win-x64.msi`) via WiX v5 with per-user install, `PATH` integration, and a Start Menu **Toolshed UI** shortcut.
  - macOS `.pkg` (`toolshed-<ver>-macos-arm64.pkg` and `toolshed-<ver>-macos-x64.pkg`) installing to `/usr/local/lib/toolshed` and `/usr/local/bin/toolshed`.
  - Linux `.deb` (`toolshed_<ver>_amd64.deb`) and `.rpm` (`toolshed-<ver>-1.x86_64.rpm`) installing to `/opt/toolshed`, `/usr/local/bin/toolshed`, and `/usr/share/applications/toolshed.desktop`.
  - `SHA256SUMS.txt` checksums for all release assets.
- `TOOLSHED_BUNDLED_NODE` support in `cli/clients.js` so one-click AI client configs point at the bundled Node runtime when installed via native OS packages.

### Fixed
- Prevented `toolshed-ui` inside Docker from silently writing to `/home/appuser` and falsely reporting host AI clients as Connected; container mode now displays a warning banner, disables container-local connect, and generates the HTTP MCP config snippet (#84, #85).

## 1.2.0 - 2026-12-01

### Added
- Claude Code plugin and repo-root marketplace (`.claude-plugin/marketplace.json`, `plugin/`): install with `/plugin marketplace add 1nn0v8r/toolshed` and `/plugin install toolshed@toolshed` with zero `npm install` required (#78).
- Bundled `toolshed` plugin includes the full `dev-context-mcp` v4.1.0 server (split into <1 MB ESM chunks), the `vet-dependencies` skill, and the toolshed icon (#78).
- `supply-chain` module in `dev-context-mcp` v4.1.0 (`check_packages`, `check_install_command`, `scan_dependencies`), enabled by default and wired into `toolshed ui` and `toolshed setup` (#78).

## 1.1.0 - 2026-11-28

### Added
- `flake-check` CLI (`toolshed flake-check`): static test flakiness scanner (8 rules, inline suppressions, SARIF/JSON/Markdown) and parallel stress-runner with timing stats and per-test failure tracking (#60).
- `prompt-shield` CLI (`toolshed prompt-shield`): invisible Unicode, ASCII smuggling, Trojan Source bidi, and prompt-injection scanner across AI rules, diffs, stdin, and MCP servers (#56).
- `skill-lint` CLI (`toolshed skill-lint`): Agent Skills (`SKILL.md`) spec validator, startup token budget auditor, and link/permission checker (#55).
- One-command tarball and Docker install instructions in `README.md` (#47).

### Changed
- Updated `dev-context-mcp` dependencies to resolve security advisories and grouped Dependabot updates (#49, #50).
- Synced README and guides with unified CLI, AGPL-3.0 licensing, and release workflow (#54).
- Exempted Dependabot PRs from the `changelog` PR check (#52).

## 1.0.0 - 2026-11-25

### Added
- Unified zero-dependency `toolshed` CLI (`toolshed ui`, `toolshed setup`, `toolshed status`, `toolshed mcp`, and `toolshed <tool>`).
- Geist-styled local Web UI dashboard (`toolshed ui`) with live MCP module toggles, schema token estimator, light/dark theme, inline SVG logo, and one-click AI client installer.
- Auto-configuration for 12 AI clients: Antigravity, Claude Code, Claude Desktop, OpenAI Codex CLI (TOML), Cursor, Gemini CLI, Windsurf, VS Code, Project `.mcp.json`, Cline, Roo Code, and Zed.
- Consolidated `dev-context-mcp` v4.0.0 with 6 toggleable modules (`core`, `git-history`, `diagnostics`, `test-report`, `web`, `db`).
- Root `Dockerfile` and `docker-compose.yml` running `toolshed-ui` (`4317`) and `dev-context-mcp` HTTP (`4318`).
- Automated GitHub Releases with `.tgz` tarballs and `ghcr.io` container images.

### Changed
- Licensed under GNU AGPL-3.0-only.
