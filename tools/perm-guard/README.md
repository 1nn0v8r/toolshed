# perm-guard

A zero-dependency CLI that audits AI coding agent permissions, sandboxes, hooks, and MCP auto-approvals across Claude Code, Cursor, OpenAI Codex CLI, Gemini CLI, VS Code Copilot, and OpenCode.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js 20 or newer (zero runtime dependencies)
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Options](#options)
- [Configuration](#configuration)
- [What it checks](#what-it-checks)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

Teams check AI agent configuration files (`.claude/settings.json`, `.cursor/cli.json`, `.cursor/hooks.json`, `.codex/config.toml`, `.gemini/settings.json`, `.vscode/settings.json`, `opencode.json`, `.mcp.json`) directly into repositories. Over time, dangerous defaults slip in:

- **Wildcard shell approvals and disabled sandboxes** (`Bash(*)`, `bypassPermissions`, `danger-full-access`, `autoAccept: true`, `chat.tools.autoApprove: true`) let a single prompt injection execute arbitrary commands.
- **Auto-approved project MCP servers** (`enableAllProjectMcpServers: true`, `autoApprove: ["*"]`) silently execute repository `.mcp.json` servers without user confirmation.
- **Missing secret deny rules** leave `.env`, `*.pem`, `*.key`, and SSH/AWS credentials readable even when shell commands are restricted.
- **Broken or fail-open hooks** point at missing scripts, run remote `curl | bash` pipes, or omit `failClosed: true`.
- **Committed local overrides and hardcoded tokens** leak `.claude/settings.local.json`, personal home paths, or plaintext API keys.

`perm-guard` catches all of these deterministically in your terminal and in CI.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/perm-guard
npm install
```

Run it directly with Node.js (zero runtime dependencies; `npm install` only installs TypeScript for `npm run typecheck`):

```bash
node /abs/path/to/toolshed/tools/perm-guard/src/cli.js --help
```

Or install globally:

```bash
npm install -g .
perm-guard --help
```

Or via the unified `toolshed` CLI:

```bash
toolshed perm-guard --strict
```

---

## Usage

```bash
# Auto-discover and audit all AI agent configs in the current repository
perm-guard

# Also audit user-level configs in your home directory (~/.claude, ~/.cursor, ~/.codex, ~/.gemini)
perm-guard --user

# Enforce strict mode in CI (treat warnings as errors)
perm-guard --strict

# Audit only specific harnesses or explicit files
perm-guard --harness claude,mcp
perm-guard /abs/path/to/.claude/settings.json

# Generate a hardened baseline config (prints to stdout; add --write to create file)
perm-guard init --harness claude
perm-guard init --harness claude --write

# Machine-readable JSON or SARIF 2.1.0 for GitHub Code Scanning
perm-guard --json
perm-guard --sarif > perm-guard.sarif
```

Sample output:

```text
perm-guard: audited 2 config file(s)

Configs:
  status  err  warn  info  harness    scope    file
  FAIL      2     1     0  claude     project  .claude/settings.json
  PASS      0     0     0  mcp        project  .mcp.json

Findings (3):
  [ERROR] claude.wildcard-allow (.claude/settings.json -> permissions.allow): Overly permissive allow rule "Bash(*)" (unrestricted Bash/wildcard execution)
          Fix: Scope allow rules to specific safe commands (e.g. Bash(npm test)) or workspace paths.
  [ERROR] mcp.auto-approve-project-servers (.claude/settings.json -> enableAllProjectMcpServers): enableAllProjectMcpServers is true, auto-executing every server in .mcp.json without prompt
          Fix: Set enableAllProjectMcpServers to false and explicitly list reviewed servers in enabledMcpjsonServers.
  [WARN]  perm.missing-secret-deny (.claude/settings.json -> permissions.deny): Permissive rules configured without deny rules protecting .env files
          Fix: Add "Read(.env)", "Read(.env.*)", "Read(**/*.pem)", "Read(**/*.key)" to permissions.deny.

Summary: 2 errors, 1 warnings, 0 info
Status: FAIL
```

---

## Options

| Option | Description | Default |
|---|---|---|
| `[paths...]` | Config files or directories to audit | Current directory |
| `init` | Generate a hardened baseline config (`claude`, `cursor`, `codex`, `gemini`, `vscode`) | |
| `--user` | Also scan user-level configs in `$HOME` | `false` |
| `--harness <list>` | Comma-separated harness filter (`claude,cursor,codex,gemini,vscode,opencode,mcp`) | All |
| `--ignore-rule <id>` | Suppress a rule ID (repeatable) | `[]` |
| `--config <file>` | Explicit path to `.perm-guard.json` | Auto-discovered |
| `--strict` | Treat warnings as errors (exit 1) | `false` |
| `--verbose` | Show `[INFO]` findings in text output | `false` |
| `--json` | Output full JSON report | `false` |
| `--sarif` | Output SARIF 2.1.0 JSON report | `false` |
| `--write` | Write generated template during `init` | `false` |
| `--force` | Overwrite existing file during `init --write` | `false` |
| `-h`, `--help` | Show help | |
| `-v`, `--version` | Show version | |

---

## Configuration

Create `.perm-guard.json` in your repository root to share team defaults:

```json
{
  "strict": true,
  "includeUser": false,
  "harnesses": ["claude", "cursor", "codex", "gemini", "vscode", "opencode", "mcp"],
  "ignoreRules": ["hook.missing-timeout"]
}
```

---

## What it checks

| Harness | Discovered files | Key checks |
|---|---|---|
| **Claude Code** | `.claude/settings.json`, `.claude/settings.local.json`, `~/.claude/settings.json` | `bypassPermissions`, wildcard `Bash(*)`/`Write(*)`, disabled/excluded sandbox, `enableAllProjectMcpServers`, missing `.env`/key deny rules, `additionalDirectories` escape, tracked `settings.local.json`, hook script integrity |
| **Cursor** | `.cursor/cli.json`, `.cursor/hooks.json`, `.cursor/mcp.json`, `~/.cursor/*` | `Shell(*)`/`Write(**)` allow rules, missing `.env` deny rules, fail-open `beforeShellExecution`/`preToolUse` hooks (`failClosed !== true`), missing hook scripts |
| **Codex CLI** | `.codex/config.toml`, `~/.codex/config.toml` | `sandbox_mode = "danger-full-access"`, `approval_policy = "never"`, `network_access = true`, unfiltered `shell_environment_policy` |
| **Gemini CLI** | `.gemini/settings.json`, `~/.gemini/settings.json` | `tools.autoAccept`, disabled `tools.sandbox`, `disableYoloMode: false`, unscoped `run_shell_command`, trusted MCP servers |
| **VS Code / Copilot** | `.vscode/settings.json`, `.vscode/mcp.json` | `chat.tools.autoApprove`, `chat.tools.global.autoApprove`, `github.copilot.chat.agent.autoApprove`, wildcard `chat.tools.terminal.autoApprove` |
| **OpenCode** | `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json` | Top-level `"allow"` permissions, wildcard `permission.*` or `permission.bash` |
| **MCP & Shared** | `.mcp.json` and all parsed configs | `autoApprove`/`alwaysAllow`/`trust`, non-localhost `http://` endpoints, unpinned `npx -y`/`bunx`/`uvx`, hardcoded secrets, personal home paths in project configs, syntax errors |

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Pass (no errors, and no warnings when `--strict` is set) |
| `1` | Audit failed (errors found, or warnings with `--strict`) |
| `2` | Invalid CLI usage or malformed `.perm-guard.json` |

---

## Troubleshooting

- **No config files found:** `perm-guard` skips missing files cleanly. Pass `--user` to inspect home-directory configs (`~/.claude/settings.json`, `~/.codex/config.toml`, etc.), or run `perm-guard init --harness claude --write` to create a hardened project baseline.
- **Explicit file path failed to classify:** Make sure the file uses a standard name (`settings.json`, `cli.json`, `hooks.json`, `config.toml`, `opencode.json`, `.mcp.json`) or pass the parent project directory instead.
- **VS Code comments fail to parse elsewhere:** `perm-guard` enables JSONC comment and trailing-comma parsing automatically for `.vscode/settings.json`, `.vscode/mcp.json`, `opencode.json`, and `opencode.jsonc`.

---

## Development

```bash
cd tools/perm-guard
npm install
npm run typecheck
npm test
```
