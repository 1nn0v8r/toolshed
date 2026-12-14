# wire-check

Zero-dependency static auditor that catches broken internal imports, missing named exports, orphan files, test-only unwired modules, unused exports, and diff blast radius across JS/TS repositories.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js 20 or newer (`git` optional, required for `diff` mode)
- **License:** AGPL-3.0-only

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/wire-check
npm install
```

Optional global command:

```bash
npm install -g .
```

Or run directly without installing globally:

```bash
node /abs/path/to/toolshed/tools/wire-check/src/cli.js --help
```

---

## Usage

```bash
# Scan the full repository module graph
wire-check

# Scan a specific project directory with strict exit codes
wire-check scan /abs/path/to/project --strict

# Scope findings to your branch or working tree and print blast radius
wire-check diff --base main
wire-check diff --staged --format md

# Inspect forward dependencies, reverse callers, entrypoints, and tests for a file
wire-check impact src/core.js

# Emit JSON for CI scripts or AI agent loops
wire-check diff --base main --json
```

### Options

| Flag | Description | Default |
|---|---|---|
| `[scan\|diff\|impact]` | Subcommand mode | `scan` |
| `--path <dir>` | Project directory to analyze | `.` |
| `--base <ref>` | Base git ref for `diff` mode | Auto (`main`, `master`, or `HEAD~1`) |
| `--staged` | Scope `diff` mode to staged git changes | `false` |
| `--format <text\|md\|json>` | Output format | `text` |
| `--json` | Shortcut for `--format json` | `false` |
| `--md` | Shortcut for `--format md` | `false` |
| `--ignore <glob>` | Ignore matching relative paths (repeatable) | `[]` |
| `--entry <glob>` | Mark matching files as production entrypoints (repeatable) | `[]` |
| `--test <glob>` | Mark matching files as test roots (repeatable) | `[]` |
| `--ignore-export <pat>` | Skip `unused-export` for `file` or `file:symbol` (repeatable) | `[]` |
| `--ignore-rule <rule>` | Suppress a rule ID (repeatable) | `[]` |
| `--fail-on <rules>` | Comma-separated rule IDs that exit `1`, or `all` / `none` | `broken-import,missing-export,broken-entrypoint` |
| `--strict` | Fail on all rules (`--fail-on all`) | `false` |
| `--no-cycles` | Skip runtime circular import detection | `false` |
| `--no-unused-exports` | Skip unused export detection | `false` |
| `-h, --help` | Show CLI help | |
| `-v, --version` | Show version | |

### Rules

| Rule | Severity | What it catches |
|---|---|---|
| `broken-import` | `error` | Relative, `#subpath`, `tsconfig` alias, or workspace import whose target file does not exist. |
| `missing-export` | `error` | Named or default import referencing a symbol not exported by the target (resolves `export *` chains and sibling `.d.ts` files). |
| `broken-entrypoint` | `error` | `package.json` `main`, `module`, `types`, `bin`, or `exports` pointing to a missing file. |
| `test-only-module` | `warn` | Non-entrypoint source module imported by tests, but never wired into any production entrypoint. |
| `orphan-file` | `warn` | Source file unreachable from both production entrypoints and tests. |
| `unused-export` | `warn` | Exported symbol in an internal module that is never imported anywhere in the project. |
| `circular-import` | `warn` | Runtime import cycle between modules (ignores TypeScript `import type` cycles). |

### Exit codes

- `0`: Clean, or no `--fail-on` rules triggered.
- `1`: One or more `--fail-on` rules triggered.
- `2`: Invalid CLI arguments, missing directory, invalid `.wirecheckrc.json`, or git error.

---

## Configuration

Add `.wirecheckrc.json` at the repository root or a `"wire-check"` block inside `package.json`:

```json
{
  "ignore": ["fixtures/**", "**/*.generated.ts"],
  "entryPoints": ["src/workers/*.js"],
  "testPatterns": ["e2e/**/*.ts"],
  "ignoreExports": ["src/public-helpers.js:legacyHelper"],
  "ignoreRules": ["circular-import"],
  "failOn": ["broken-import", "missing-export", "broken-entrypoint", "test-only-module"],
  "checkCycles": true,
  "includeUnusedExports": true
}
```

CLI flags override configuration file values when both are supplied.

---

## Troubleshooting

- **Framework pages or worker scripts flagged as `orphan-file`:** Add their glob to `"entryPoints"` in `.wirecheckrc.json` or pass `--entry "src/workers/*.js"`.
- **Intentional public helper flagged as `unused-export`:** Add `"path/to/file.js:symbolName"` to `"ignoreExports"`, or declare the file in `package.json` `"exports"`.
- **Adopting `wire-check` on a large existing repo:** Start with `wire-check diff --base main --strict` in CI so pre-existing legacy warnings do not block PRs while every new wiring regression is caught immediately.

---

## Development

```bash
cd tools/wire-check
npm install
npm run typecheck
npm test
```
