# pkg-guard

Zero-dependency CLI that catches AI-hallucinated (slopsquatted) packages, typosquats, and supply-chain risks in manifests, git diffs, and install commands.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Use it inside Claude Code](#use-it-inside-claude-code)
- [Configuration](#configuration)
- [Rules](#rules)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

AI coding assistants frequently invent plausible-sounding package names or transpose letters in dependency names. Attackers exploit this via **slopsquatting** (registering commonly hallucinated package names on npm or PyPI with malicious payloads) and **typosquatting**.

`pkg-guard` catches those risks before you install or merge them:

1. **Pre-install command verification (`pkg-guard cmd`):** Audits `npm install`, `pnpm add`, `yarn add`, `npx`, `pip install`, `uv add`, `poetry add`, `cargo add`, and `go get` commands before execution. Queries npm, PyPI, and crates.io by default to flag 404 hallucinations, brand-new packages, and yanked/deprecated releases.
2. **Offline typosquat and affix detection:** Uses Damerau-Levenshtein edit distance, separator-swap detection (distinguishing PyPI PEP 503 equivalence from npm `-`/`_` swaps), scope-confusion checks, and common AI-hallucination affixes (`-js`, `-py`, `-sdk`, `-pro`, `py-`).
3. **Diff-aware CI and pre-commit scanning:** `--staged`, `--changed`, and `--diff <ref>` inspect only newly added dependencies and install commands in `package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`, Dockerfiles, shell scripts, and GitHub Actions workflows.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/pkg-guard
npm install
```

Run directly with Node.js (works the same on Windows, macOS, and Linux):

```bash
node /abs/path/to/toolshed/tools/pkg-guard/src/cli.js --help
```

Or run via the unified root `toolshed` CLI:

```bash
toolshed pkg-guard --help
```

Or install `pkg-guard` globally:

```bash
npm install -g .
pkg-guard --help
```

---

## Usage

### Verify an install command before running it

```bash
# Queries npm/PyPI/crates.io + runs offline typosquat & registry flag checks
pkg-guard cmd "npm install express-rate-limiter-pro"
pkg-guard cmd "pip install fastapi reqeusts"

# Pass flags cleanly after --
pkg-guard cmd -- npm install --save-dev lodahs

# Offline-only check (no network requests)
pkg-guard cmd --offline "npm install lodahs"
```

### Scan a repository or PR diff

```bash
# Fast offline static scan of all manifests and install scripts
pkg-guard

# Scan only newly added dependencies since main, with live registry verification
pkg-guard scan --diff main --verify

# Scan staged changes before committing
pkg-guard scan --staged --verify --strict

# Output JSON, Markdown (for PR comments), or SARIF 2.1.0 (for GitHub Code Scanning)
pkg-guard scan --diff main --md
pkg-guard scan --sarif > pkg-guard.sarif
```

### Options

| Option | What it does | Default |
|---|---|---|
| `--staged` | Scan only newly added deps in staged git diff | `false` |
| `--changed` | Scan only newly added deps in uncommitted diff | `false` |
| `--diff <ref>` | Scan only newly added deps since `<ref>` | |
| `--verify`, `--online` | Query npm, PyPI, and crates.io APIs | `false` (`scan`), `true` (`cmd`) |
| `--offline` | Skip live registry lookups | |
| `--min-age-days <n>` | Warn on packages first published fewer than `n` days ago | `30` |
| `--require-network` | Treat registry lookup errors as blocking errors | `false` |
| `--strict` | Treat warnings as blocking errors (exit code 1) | `false` |
| `--allow <pkg>` | Allowlist a package name or `prefix*` (repeatable) | `[]` |
| `--ignore-rule <id>` | Disable a rule ID (repeatable) | `[]` |
| `--config <path>` | Load an explicit config file | `.pkg-guard.json` |
| `--format <fmt>` | Output format: `text`, `json`, `md`, `sarif` | `text` |
| `--quiet`, `-q` | Print nothing unless findings block the run | `false` |

---

## Use it inside Claude Code

pkg-guard plugs into AI assistants in three ways. All of them reuse the same rules and `.pkg-guard.json`, and none needs `npm install`.

**1. Claude Code plugin (hook + MCP + skill).** From any project:

```text
/plugin marketplace add 1nn0v8r/toolshed
/plugin install pkg-guard@toolshed
```

- A `PreToolUse` hook on `Bash` (`src/hook.js`) checks every package an install command would add (`npm`/`pnpm`/`yarn`/`bun add`, `npx`, `pip`/`uv`/`poetry`/`pipx`, `cargo add`, `go get`). Errors (`pkg.not-found`, `pkg.typosquat-suspect`, insecure URLs or registries) are denied with the reason, so Claude corrects the name itself. Warnings (new, low-maturity or deprecated packages) ask first. Registry outages never block unless `requireNetwork` is set. Commands that install nothing never touch the network, shell redirects such as `2>&1` are ignored, and `npx` of a binary already in `node_modules/.bin` is skipped.
- The `pkg-guard` MCP server exposes `check_packages`, `check_install_command` and `scan_dependencies`.
- The `vet-dependencies` skill tells Claude to check names before it suggests or adds them.

The plugin is this folder: `.claude-plugin/plugin.json`, `hooks/hooks.json`, `skills/` and `.claude-plugin/icon.png`. It runs `src/hook.js` and `src/mcp.js` with `node`, so it needs no `npm install`. Validate it with `claude plugin validate tools/pkg-guard --strict`. See [PRIVACY.md](PRIVACY.md) for exactly what is sent over the network (only package names, to the public registries).

**2. Standalone MCP server (any MCP client).** Zero dependencies, stdio:

```bash
claude mcp add pkg-guard -- node /path/to/toolshed/tools/pkg-guard/src/mcp.js
```

**3. Hook only, without the plugin.** Add this to `.claude/settings.json` (project) or `~/.claude/settings.json` (user):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "node \"/abs/path/to/toolshed/tools/pkg-guard/src/hook.js\"", "timeout": 30 }]
      }
    ]
  }
}
```

**Library API.** `import { checkCommand, checkPackages, scanProject, formatReportText } from "/abs/path/to/toolshed/tools/pkg-guard/src/api.js"` returns structured reports without printing anything. pkg-guard is not published to npm, and the `pkg-guard` name on npm belongs to an unrelated package, so do not `npm install pkg-guard`; use this repo or a release tarball.

---

## Configuration

Generate a starter `.pkg-guard.json` in your repository root:

```bash
pkg-guard init
```

```json
{
  "allowPackages": ["@my-org/*", "my-internal-helper"],
  "ignoreRules": [],
  "ignoreFiles": ["test/fixtures/**"],
  "minAgeDays": 30,
  "verify": false,
  "strict": false,
  "requireNetwork": false,
  "maxFileSizeKB": 1024,
  "timeoutMs": 8000,
  "hook": {
    "warnings": "ask",
    "offline": false,
    "requireNetwork": false,
    "timeoutMs": 5000
  }
}
```

The optional `hook` section only affects the Claude Code hook: `warnings` sets what happens on warning-level findings (`ask`, `allow` or `deny`; errors always deny), `offline` skips registry lookups, `requireNetwork` denies when the registry cannot be reached, and `timeoutMs` caps each lookup (default 5000). `allowPackages`, `ignoreRules` and `minAgeDays` apply to the hook too.

### Inline suppressions

Add `pkg-guard-ignore` as a comment on the flagged line or immediately above it in `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`, or shell scripts:

```txt
# pkg-guard-ignore
custom-internal-sdk==1.0.0
```

For `package.json`, add intentional package names to `allowPackages` in `.pkg-guard.json`.

---

## Rules

| Rule ID | Severity | Description |
|---|---|---|
| `pkg.typosquat-suspect` | error | Package name closely resembles a popular package (edit distance, separator swap, or scope confusion). |
| `pkg.affix-hallucination` | warning | Package adds common AI-hallucination affixes (`-js`, `-py`, `-sdk`, `-pro`, `py-`) to a popular package. |
| `pkg.not-found` | error | Package returned HTTP 404 on the public registry (hallucinated or removed). |
| `pkg.slopsquat-new-package` | warning | Package was first published fewer than `minAgeDays` ago. |
| `pkg.slopsquat-low-maturity` | warning | Package is under 90 days old, has only 1 release, and links no repository URL. |
| `pkg.deprecated` | warning | Package or release is deprecated on npm or yanked on PyPI/crates.io. |
| `pkg.remote-tarball-or-git` | error/warning | Dependency points to an insecure `http://` or remote git/tarball URL. |
| `pkg.unpinned-specifier` | warning | Manifest dependency uses `*`, `latest`, or `x`. |
| `pkg.custom-registry` | warning/error | Manifest or command overrides the default registry or `--index-url`. |
| `pkg.lifecycle-script` | warning/error | `package.json` defines `preinstall`, `install`, or `postinstall` scripts. |
| `pkg.registry-error` | warning/error | Registry lookup timed out or returned a server error. |

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | No blocking findings (warnings allowed unless `--strict` is set). |
| `1` | One or more errors found (or warnings with `--strict`). |
| `2` | Invalid arguments, missing config/target, or git failure. |

---

## Troubleshooting

- **False positive on an intentional niche package:** Add the package name (or `@scope/*` prefix) to `allowPackages` in `.pkg-guard.json`, or pass `--allow <pkg>`.
- **Private registries or airgapped CI:** Run `scan` without `--verify` (or pass `--offline` to `cmd`) so only deterministic offline checks run. Alternatively, configure custom `registries` URLs in `.pkg-guard.json`.
- **Registry timeout in slow networks:** Increase `timeoutMs` in `.pkg-guard.json` (default `8000`).

---

## Development

```bash
cd tools/pkg-guard
npm install
npm run typecheck
npm test
npm run coverage
```
