# dev-context plugin for Claude Code (toolshed)

Unified, token-efficient MCP server for Claude Code. Bundles all 7 modules of `dev-context-mcp` with zero `npm install` required:

- **core**: repo orientation (`get_project_manifest`, `get_architecture_docs`), ripgrep search, ranged file reads, targeted edits, git status, scripts, and shell.
- **git-history**: file history, grouped blame, line origin, commit search, churn, and contributors.
- **diagnostics**: deduplicated typechecker and linter output (`tsc`, `eslint`, `ruff`, `pyright`, `cargo`).
- **test-report**: auto-detected test runner output trimmed to failing tests only.
- **web**: URL fetch, web search, and optional browsing/screenshots in your own browser (needs `playwright-core`).
- **supply-chain**: `check_packages`, `check_install_command`, and `scan_dependencies` to catch AI-hallucinated (slopsquatted), typosquatted, brand-new, and deprecated packages across npm, PyPI, crates.io, and Go.
- **db** (opt-in): read-only PostgreSQL and MySQL schema inspection and guarded `SELECT` queries (auto-enabled when `DATABASE_URL` is set).

Also includes the `vet-dependencies` skill, which prompts Claude to check package names before suggesting or installing them.

## Install

```text
/plugin marketplace add 1nn0v8r/toolshed
/plugin install dev-context@toolshed
```

To enable the plugin for everyone working in a repository, add the marketplace and plugin to `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "toolshed": {
      "source": {
        "source": "github",
        "repo": "1nn0v8r/toolshed"
      }
    }
  },
  "enabledPlugins": {
    "dev-context@toolshed": true
  }
}
```

## Requirements

- Node.js 20 or newer on `PATH`.

## Configuration

Control which modules load via environment variables:

- `MCP_MODULES`: comma-separated allowlist (for example `core,supply-chain`).
- `MCP_DISABLED_MODULES`: comma-separated denylist (for example `web`).
- `DATABASE_URL`: read-only PostgreSQL or MySQL connection string to auto-enable the `db` module.

## License

GNU AGPL-3.0-only. See the [toolshed repository](https://github.com/1nn0v8r/toolshed).
