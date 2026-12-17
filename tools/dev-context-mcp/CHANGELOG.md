# Changelog

All notable changes to dev-context-mcp. Versions follow [Semantic Versioning](https://semver.org).

## 4.3.0 - 2026-12-14

### Added
- `browse_page` and `screenshot` use the system's default browser on Windows, macOS and Linux. Supported: Chrome, Edge, Firefox, Brave, Vivaldi, Opera and Chromium. If the default cannot be controlled (Safari, for example), another installed browser is used and the result says so.
- Pick a browser in Toolshed UI, with `MCP_BROWSER` (a name or a full path), or per call with the `browser` option. A browser picked by name is never swapped for another.
- `web_search` is a full web search without a key, an account or Docker. It uses Exa first, and shows up to 300 characters per result. `EXA_API_KEY` uses your own Exa account, and `MCP_EXA=0` turns Exa off.
- When Exa reaches its limit or does not answer, `web_search` tries DuckDuckGo. If that shows a bot check, it searches the public APIs of Stack Overflow, MDN, GitHub, Hacker News and Wikipedia, drops results that do not match the query, and says that it was not a full web search. DuckDuckGo is then left alone for an hour.

### Changed
- `playwright-core` is now a dependency, so the browser tools work without a browser download. Pages still open hidden with an empty profile, without your logins.
- Results name the browser that was used.

### Fixed
- `web_search` gives up on a search site that does not answer within 10 seconds.

## 4.2.0 - 2026-12-13

### Added
- Local token usage and savings ledger (`~/.toolshed/usage.jsonl`, opt-out via `TOOLSHED_TRACK_USAGE=0`) recording `tokensSpent`, `baselineTokens`, `tokensSaved`, and latency for every tool call (#93).
- `run_command` options `maxChars` and `output`.
- End-to-end tests that check every tool for exact results, with and without ripgrep and in hardened HTTP mode.

### Changed
- `run_command` returns at most 8,000 characters by default (was 30,000), keeping the start, the end and error lines, and merging runs of near-identical lines. Use `maxChars` for more, or `output` to read hidden lines of one of the last 10 outputs without running the command again. Short output is unchanged.
- Savings for search, git, test and shell tools count at most 30,000 characters per call, the point where assistants cut shell output themselves. `grep` previously claimed every match in the repo.

### Fixed
- `scan_dependencies` and `check_install_command` follow commands continued with a backslash. They skipped packages on the continued lines and reported the backslash itself as a missing package.
- `blame_range` shows the commit's own date like the other git tools, not the UTC date, which could be a day out.
- Searches say when results were left out. `search_code`, `search_docs`, `search_audits`, `find_references`, `find_exports`, `find_schema`, `find_api_endpoint` and `find_todos` stopped at 8 to 15 results without a word; they now name the other matching files. `grep` reports the total, and `get_project_tree` counts files below the chosen depth.
- `find_api_endpoint` searches every supported language, not only TypeScript, and lists route files first.
- `find_schema` finds types, classes and validators declared in any source file, not only in files such as `schema.ts`.
- `find_exports` covers `.mjs`, `.cjs`, `.mts`, `.cts`, Vue and Svelte files. Code search also covers C, C++, Scala, Dart, Lua, Elixir, PowerShell, GraphQL, HTML and CSS.
- `run_select` masks secret-looking columns. They were only masked in `sample_rows`. Renamed, computed, nested, whole-row and JSON forms are covered.
- `grep` records savings without ripgrep too.
- The usage ledger now records savings for every tool that trims output (shell, scripts, git, search, typecheck, tests, tree, web), not only file reads. It counts only text the tool actually held, so `trim_diagnostics` and stripped HTML markup are not credited.
- `search_audits` now searches `.claude/audits` when ripgrep is installed. Hidden folders were skipped, so it always returned no matches.
- `find_todos` and the code search tools cap long lines at 300 characters around the match, so minified files no longer flood the output.
- `edit_file` writes `$$`, `$&`, `$1` and similar literally. They were expanded as replacement patterns, silently corrupting the file.
- `get_env_vars` no longer prints the inner lines of multi-line values such as private keys, and handles `export` and indented comments.
- `fetch_url` and the browser tools refuse private addresses written as IPv4-mapped, NAT64 or 6to4 IPv6 in hardened HTTP mode.
- `check_diagnostics` reports a failed or timed-out command with its last output instead of "clean". Its time limit is now 120 seconds (was 30).
- Commands that time out are stopped together with every process they started.
- `find_exports` returns only files that export the exact name, and `find_references` matches whole identifiers.
- `get_recent_changes` works when the repo has fewer commits than requested.
- `get_architecture_docs` rejects paths that leave the docs folders through `..`.
- `web_search` says when DuckDuckGo blocks the request instead of reporting no results.
- `read_doc` says when it cut the document short, and `run_script` rejects names that are not scripts.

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
