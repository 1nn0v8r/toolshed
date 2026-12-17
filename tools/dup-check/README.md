# dup-check

Zero-dependency CLI that detects duplicated code blocks, copy-pasted functions, and AI micro-reinventions across repositories and git diffs.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20 (git is optional, used for `.gitignore` and diff scoping)
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Rules](#rules)
- [Configuration](#configuration)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

AI coding assistants make writing new code effortless, which quietly drives up code duplication: instead of searching for an existing helper in your repository, agents frequently re-implement `retryWithBackoff`, `walkDir`, `parseArgs`, or validation routines inline. Over time this creates two compounding problems:

1. **Silent divergence bugs:** Fixing an edge case in one copy leaves duplicated copies broken.
2. **Context bloat:** Repeated implementations inflate token counts whenever files are packed into an AI prompt.

`dup-check` uses a fast, zero-dependency rolling-hash tokenizer and symbol extractor to catch exact clones, renamed/parameterized clones, and near-clone functions across JS/TS, Python, Go, Rust, Java, C#, Ruby, PHP, C/C++, Kotlin, Swift, and shell scripts. When run with `--staged`, `--changed`, or `--base main`, it indexes your whole repository and flags only clones introduced by your current change.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/dup-check
npm install
```

Run directly with Node.js on any OS:

```bash
node /abs/path/to/toolshed/tools/dup-check/src/cli.js --help
```

Or install globally (or run via `toolshed dup-check` from the root package):

```bash
npm install -g .
dup-check --help
```

---

## Usage

```bash
# Scan the repository and print duplication metrics + hotspots
dup-check

# Fail CI (exit 1) if any clone is found
dup-check check

# Check whether your staged changes or PR branch duplicated an existing repo helper
dup-check check --staged
dup-check check --base main

# Scan specific folders with custom thresholds
dup-check scan src/ packages/ --min-lines 8 --min-tokens 60

# Enable near-clone function detection across the full repo
dup-check scan --near --threshold 85

# Gate CI on duplication percentage or clone count
dup-check scan --max-duplication 5 --max-clones 3

# Output JSON, Markdown (for PR comments), or SARIF 2.1.0 (for GitHub Code Scanning)
dup-check scan --json
dup-check scan --md
dup-check scan --sarif > dup-check.sarif

# Create a starter .dup-check.json
dup-check init
```

Sample output:

```text
dup-check: scanned 18 file(s), 1940 lines (~12400 tokens) [diff vs main]

Clones (1):
  [WARN]  DUP002 (12 lines, 64 tokens, ~118 ctx tokens, 100% structural, 78% exact)
          A: src/handlers/import.js:42-53 (runWithRetries)
          B: src/utils/retry.js:10-21 (retryWithBackoff)
          > while (attempt < limit) { | try { | return fn(attempt);
          Fix: Reuse retryWithBackoff in src/utils/retry.js or extract a shared helper module.

Summary: 1 clone(s) (0 error, 1 warn) | Duplication: 24/1940 lines (1.24%) | Wasted context: ~118 tokens
Status: OK
```

---

## Rules

| Rule ID | Kind | Description |
|---|---|---|
| `DUP001` | Exact clone | Identical token sequence modulo comments and whitespace. |
| `DUP002` | Structural clone | Identical control flow and syntax with renamed identifiers or changed literals. |
| `DUP003` | Near-clone function | Two functions share high normalized 4-gram similarity (`--threshold`, default 85%). Enabled automatically in `--staged`, `--changed`, and `--base` modes, or explicitly with `--near`. |

Suppressions:

- Place `dup-check-ignore-file` in the top 15 lines of a file to skip the entire file.
- Place `dup-check-ignore` on a line (or `dup-check-ignore-next-line` on the line above) to break clone matching across intentional boilerplate.

---

## Configuration

Create `.dup-check.json` (via `dup-check init`) or add a `"dup-check"` key to `package.json`:

```json
{
  "minLines": 6,
  "minTokens": 50,
  "threshold": 85,
  "mode": "structural",
  "ignoreImports": true,
  "ignoreTests": false,
  "ignoreFiles": [
    "dist/**",
    "build/**",
    "test/fixtures/**"
  ],
  "ignoreRules": [],
  "maxFileSizeKB": 512,
  "strict": false
}
```

| Option | Description | Default |
|---|---|---|
| `minLines` | Minimum non-empty span lines for a clone | `6` |
| `minTokens` | Minimum matched tokens for a clone | `50` |
| `threshold` | Minimum 4-gram Jaccard % for `DUP003` near-clone functions | `85` |
| `mode` | `"structural"` (catches renamed identifiers/literals) or `"exact"` | `"structural"` |
| `near` | Force-enable/disable `DUP003` (`null` = auto-on in diff modes) | `null` |
| `ignoreImports` | Exclude top-level `import`/`require`/`use` lines | `true` |
| `ignoreTests` | Exclude test directories and `*.test.*`/`*.spec.*` files | `false` |
| `ignoreFiles` | Glob patterns of files to skip | `[]` |
| `ignoreRules` | Rule IDs to disable (`DUP001`, `DUP002`, `DUP003`) | `[]` |
| `maxFileSizeKB` | Skip files larger than this size in KB | `512` |
| `maxClones` | Fail when clone count exceeds this number | `null` |
| `maxDuplicationPct` | Fail when repo duplication % exceeds this number | `null` |
| `strict` | Treat warning-severity clones as blocking errors | `false` |

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Scan completed within configured thresholds (no blocking clones). |
| `1` | Blocking clones found (`error` severity, `--strict`, `--fail-on-dup`/`check`, or threshold exceeded). |
| `2` | Invalid CLI arguments, missing/invalid config, or git diff error. |

---

## Troubleshooting

- **Git diff flags fail with "not a git repository":** `--staged`, `--changed`, and `--base` invoke `git`. Run without diff flags when scanning a plain directory.
- **Too many small matches:** Increase `--min-lines` (e.g. `8`) or `--min-tokens` (e.g. `70`), or switch to `--mode exact` to only flag verbatim copy-paste.
- **Test setup blocks trigger noise:** Pass `--ignore-tests` or add `"test/**"` to `ignoreFiles` in `.dup-check.json`.

---

## Development

```bash
npm run typecheck
npm test
npm run coverage
```
