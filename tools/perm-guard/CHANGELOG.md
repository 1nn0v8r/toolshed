# Changelog

All notable changes to perm-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-04

### Added
- Auto-discovery and auditing for Claude Code, Cursor, OpenAI Codex CLI, Gemini CLI, VS Code Copilot, OpenCode, and `.mcp.json` configurations (plus `--user` home-directory scope).
- Zero-dependency JSON, JSONC (comments and trailing commas), and TOML subset parsers.
- Permission, sandbox, hook integrity, MCP auto-approval, hardcoded secret, personal path, and `.claude/settings.local.json` git-tracking checks.
- `perm-guard init` hardened baseline generator for `claude`, `cursor`, `codex`, `gemini`, and `vscode`.
- `.perm-guard.json` repository configuration, `--strict`, `--ignore-rule`, `--harness`, `--json`, and SARIF 2.1.0 (`--sarif`) output.
