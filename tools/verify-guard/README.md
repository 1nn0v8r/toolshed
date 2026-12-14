# verify-guard

Zero-dependency CLI that catches verification theater in AI-assisted diffs and repositories: deleted or skipped tests, empty catch blocks, type/lint suppressions, vacuous assertions, and weakened configs.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20 (and `git` for diff-aware modes)
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Configuration](#configuration)
- [Rules](#rules)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

Autonomous coding agents optimize for making checks pass quickly. Without an external guardrail, agents sometimes greenwash a failing run by:

- Deleting stubborn test files, dropping test cases, or adding `.skip` / `xit` / `@pytest.mark.skip` / `t.Skip` / `#[ignore]`.
- Adding `// @ts-ignore`, `// @ts-nocheck`, `as any`, `/* eslint-disable */`, or bare `# type: ignore` to silence compiler and linter errors.
- Swallowing failures inside empty `catch (e) {}` or `except: pass` blocks.
- Writing assertion-free or tautological tests like `expect(true).toBe(true)`.
- Weakening `tsconfig.json` (`strict: false`) or replacing `package.json` test scripts with `exit 0` or `--passWithNoTests`.

`verify-guard` inspects either a full repository or only the changes introduced in a git diff (`--staged`, `--changed`, `--diff <ref>`), so legacy code does not block new PRs.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/verify-guard
npm install
```

Run directly with Node.js:

```bash
node /abs/path/to/toolshed/tools/verify-guard/src/cli.js --help
```

Or install globally (or run via the root `toolshed verify-guard` command):

```bash
npm install -g .
verify-guard --help
```

---

## Usage

### Diff-aware audit (recommended for PRs and pre-commit hooks)

```bash
# Audit staged changes (compares index vs HEAD)
verify-guard check --staged

# Audit working tree modifications and untracked files
verify-guard check --changed

# Audit only changes introduced relative to main (ignores untouched legacy code)
verify-guard scan --diff main

# Treat warnings (e.g. as any, no-assertions, test-count-drop) as errors
verify-guard scan --diff main --strict
```

### Repository and path scans

```bash
# Scan the entire repository
verify-guard

# Scan specific directories or files
verify-guard scan src/ test/

# Output JSON, Markdown (PR comments), or SARIF 2.1.0 (GitHub Code Scanning)
verify-guard scan --diff main --json
verify-guard scan --diff main --md
verify-guard scan --sarif > verify-guard.sarif
```

Sample output:

```text
verify-guard: scanned 4 file(s) (diff vs main)

Findings (3):
  [ERROR] verify.deleted-test-file (test/legacy.test.js:1:1): Test file "test/legacy.test.js" was deleted in this diff
          (deleted test file)
          Fix: Restore the test file or document why the tested behavior was intentionally removed.
  [WARN]  verify.test-count-drop (test/math.test.js:1:1): Test count dropped from 2 to 1 (-1)
          2 -> 1 test case(s)
          Fix: Ensure removed test cases were consolidated intentionally rather than deleted to force a green run.
  [ERROR] verify.empty-catch (src/app.ts:4:22): Empty catch block silently swallows errors
          export function f() { try { return 1; } catch {} }
          Fix: Handle, log, or rethrow the error explicitly instead of swallowing it.

Summary: 2 error(s), 1 warning(s)
Status: FAILED
```

---

## Configuration

Generate a starter `.verify-guard.json`:

```bash
verify-guard init
```

Example `.verify-guard.json`:

```json
{
  "rules": {
    "verify.any-escape": "warn",
    "verify.no-assertions": "warn",
    "verify.test-count-drop": "error"
  },
  "ignoreRules": [],
  "ignoreFiles": [
    "test/fixtures/**"
  ],
  "maxFileSizeKB": 1024,
  "strict": false
}
```

### Inline suppressions (reason required)

To intentionally allow an exception (for example, a best-effort cleanup `catch`), add a comment on the same line or the line above with a rule ID and a short reason:

```js
try {
  fs.rmSync(tempFile);
} catch {} // verify-guard-ignore verify.empty-catch: best-effort temp cleanup
```

Bare `verify-guard-ignore` comments without an explanation are ignored so agents cannot silently bypass checks.

---

## Rules

Run `verify-guard rules` to inspect all built-in rules and their effective severities:

| Rule ID | Default | Category | Detects |
|---|---|---|---|
| `verify.deleted-test-file` | Error | Test Erosion | Test file deleted in git diff without replacement |
| `verify.test-count-drop` | Warn | Test Erosion | Modified test file defines fewer test cases than base |
| `verify.skipped-test` | Error | Test Erosion | `.skip`, `xit`, `xtest`, `test.fixme`, `@pytest.mark.skip`, `t.Skip`, `#[ignore]` |
| `verify.empty-test` | Error | Test Erosion | Test block with an empty body or only `pass` / comments |
| `verify.no-assertions` | Warn | Test Quality | Test block executes code without any assertion call |
| `verify.tautological-assert` | Error | Test Quality | Always-true literal assertions (`expect(true).toBe(true)`, `assert True`) |
| `verify.ts-ignore` | Error | Suppressions | `@ts-ignore`, `@ts-nocheck`, or unexplained `@ts-expect-error` |
| `verify.any-escape` | Warn | Suppressions | TypeScript `as any`, `: any`, or `<any>` |
| `verify.lint-disable` | Warn | Suppressions | Blanket `eslint-disable`, bare `# type: ignore`, bare `# noqa`, bare `//nolint`, `#[allow(warnings)]` |
| `verify.empty-catch` | Error | Error Handling | Empty `catch {}`, `.catch(() => {})`, `except: pass`, `if err != nil {}`. A JS/TS catch that holds only a comment is a warning |
| `verify.tsconfig-weakened` | Error | Config Weakening | `strict: false`, `noImplicitAny: false`, or `skipLibCheck: true` flipped in diff |
| `verify.test-script-noop` | Error | Config Weakening | `package.json` verification script set to `echo`/`exit 0`/`true` or `--passWithNoTests` |

---

## Exit codes

- `0`: No blocking errors (and no warnings when `--strict` is enabled).
- `1`: One or more error findings (or warning findings with `--strict`).
- `2`: Invalid CLI flags, missing config, or git invocation error.

---

## Troubleshooting

- **"Not inside a git repository"**: `--staged`, `--changed`, and `--diff` require a git repository. Run `verify-guard` without those flags to scan files directly.
- **Noisy warnings on legacy files**: Use `verify-guard scan --diff main` or `verify-guard check --staged` to report only newly added or modified lines.
- **Valid helper-based test flagged by `verify.no-assertions`**: Name verification helpers starting with `assert`, `verify`, or `check` (for example `assertValidPayload(res)`), or configure `"verify.no-assertions": "off"` in `.verify-guard.json`.

---

## Development

```bash
cd /abs/path/to/toolshed/tools/verify-guard
npm install
npm run typecheck
npm test
```
