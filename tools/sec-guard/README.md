# sec-guard

Zero-dependency CLI that audits JavaScript, TypeScript, and Python code for high-confidence OWASP and AI-introduced security vulnerabilities before commit or PR merge.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20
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

AI coding assistants generate working features quickly, but empirical security studies repeatedly find high rates of classic OWASP defects in AI-authored code: string-interpolated SQL queries, shell-enabled `exec`/`subprocess`, hardcoded `process.env.JWT_SECRET || "dev-secret"` fallbacks, disabled TLS verification (`rejectUnauthorized: false` / `verify=False`), `Math.random()` for reset tokens, unvalidated request URLs in `fetch`/`requests`, and wildcard CORS with credentials.

Heavy SAST platforms require cloud accounts, language runtimes, or minutes of indexing. `sec-guard` gives you a fast, zero-dependency gate that runs in milliseconds on staged files, working tree changes, or PR diffs, and emits terminal, JSON, Markdown, or SARIF 2.1.0 output.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/sec-guard
npm install
```

Run directly with Node.js:

```bash
node /abs/path/to/toolshed/tools/sec-guard/src/cli.js --help
```

Or install globally (or invoke via `toolshed sec-guard`):

```bash
npm install -g .
sec-guard --help
```

---

## Usage

```bash
# Scan the current repository (skips test directories by default)
sec-guard

# Scan specific files or folders
sec-guard scan src/ api/

# Scan only staged, modified, or branch-diff files (ideal for hooks & PRs)
sec-guard scan --staged
sec-guard scan --changed
sec-guard scan --diff main

# Include test files in repo/git scans
sec-guard scan --include-tests

# Treat warnings as blocking errors (exit 1)
sec-guard scan --strict

# Output JSON, Markdown (for PR comments), or SARIF 2.1.0 (for GitHub Code Scanning)
sec-guard scan --json
sec-guard scan --md
sec-guard scan --sarif > sec-guard.sarif

# List built-in rules and current config status
sec-guard rules
```

Sample output:

```text
sec-guard: scanned 14 source file(s) (diff main)

Findings (2):
  [ERROR] sec.sql-injection [CWE-89] (src/users.js:18:16): SQL query built with string interpolation or concatenation
          const rows = await db.query(`SELECT * FROM users WHERE email = '${email}'`);
          Fix: Use parameterized placeholders (e.g. db.query('SELECT ... WHERE id = $1', [id])).
  [ERROR] sec.hardcoded-fallback-secret [CWE-798] (src/auth.js:4:16): Hardcoded fallback literal for sensitive env var JWT_SECRET
          const secret = process.env.JWT_SECRET || "dev-fallback";
          Fix: Fail fast if process.env.JWT_SECRET is unset instead of falling back to a hardcoded literal.

Summary: 2 error(s), 0 warning(s)
Status: FAILED
```

---

## Configuration

Generate a starter `.sec-guard.json` with `sec-guard init`, or create one manually at your repository root (or pass `--config /abs/path/to/.sec-guard.json`):

```json
{
  "ignoreRules": [],
  "ignoreFiles": ["dist/**", "build/**", "fixtures/**"],
  "includeTests": false,
  "maxFileSizeKB": 1024,
  "strict": false
}
```

| Field | Type | Description | Default |
|---|---|---|---|
| `ignoreRules` | `string[]` | Rule IDs to disable | `[]` |
| `ignoreFiles` | `string[]` | Glob patterns of files/folders to skip | `[]` |
| `includeTests` | `boolean` | Scan test files during repo/git scans | `false` |
| `maxFileSizeKB` | `number` | Skip files larger than this size | `1024` |
| `strict` | `boolean` | Treat warnings as blocking errors | `false` |

### Inline suppressions

Suppress a verified safe line on the same line or the immediately preceding line:

```js
const token = Math.random().toString(36); // sec-guard-ignore sec.insecure-random

// sec-guard-ignore
const legacy = crypto.createHash("md5").update(cacheKey).digest("hex");
```

---

## Rules

| Rule ID | CWE | Severity | Languages | What it catches |
|---|---|---|---|---|
| `sec.sql-injection` | CWE-89 | `error` | JS/TS, Python | SQL queries built with template literals, f-strings, `.format()`, `%`, or `+` concatenation |
| `sec.command-injection` | CWE-78 | `error` | JS/TS, Python | `exec`/`execSync` with dynamic commands, `os.system`/`popen`, or `spawn`/`subprocess` with `shell=true`/`True` |
| `sec.hardcoded-fallback-secret` | CWE-798 | `error` | JS/TS, Python | `process.env.SECRET \|\| "..."` or `os.getenv("SECRET", "...")` fallback credentials |
| `sec.tls-verify-disabled` | CWE-295 | `error` | JS/TS, Python | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED="0"`, `verify=False`, `CERT_NONE` |
| `sec.unsafe-deserialization` | CWE-502 | `error` | JS/TS, Python | `pickle`/`marshal`/`shelve`/`yaml.load()` without `SafeLoader`, `yaml.unsafeLoad()`, `serialize.unserialize()` |
| `sec.code-eval` | CWE-94 | `error` | JS/TS, Python | Dynamic `eval()`, Python `exec()`, `new Function()`, and string-argument `setTimeout`/`setInterval` |
| `sec.permissive-cors` | CWE-942 | `error` | JS/TS, Python | Wildcard/reflected CORS origins combined with `credentials: true` / `allow_credentials=True` |
| `sec.xss-dom-sink` | CWE-79 | `warn` | JS/TS | `dangerouslySetInnerHTML`, `.innerHTML`/`.outerHTML`, `document.write`, `insertAdjacentHTML` without sanitization |
| `sec.weak-crypto` | CWE-327 | `warn` | JS/TS, Python | MD5/SHA-1 hashes (unless Python `usedforsecurity=False`) and deprecated ciphers (`createCipher`, DES, RC4, ECB) |
| `sec.insecure-random` | CWE-338 | `warn` | JS/TS, Python | `Math.random()` or Python `random.*` used for tokens, secrets, passwords, OTPs, nonces, or sessions |
| `sec.path-traversal` | CWE-22 | `warn` | JS/TS, Python | Filesystem or `sendFile` calls using request input without containment verification |
| `sec.ssrf-unvalidated-url` | CWE-918 | `warn` | JS/TS, Python | `fetch`, `axios`, `requests`, `httpx`, or `urlopen` called directly with request input |

---

## Exit codes

- `0`: Scan clean (or warnings only without `--strict`)
- `1`: Blocking findings detected (errors, or warnings with `--strict`)
- `2`: Invalid CLI usage, bad config, missing target path, or `init` target already exists

---

## Troubleshooting

- **Test fixtures triggering findings:** Test files under `test/`, `tests/`, `__tests__/`, `spec/`, or named `*.test.*` / `*_test.*` / `test_*.py` are skipped by default during repo and git scans unless `--include-tests` is passed or the file is passed explicitly as a target.
- **False positive on a non-security MD5 checksum:** In Python pass `usedforsecurity=False` (e.g. `hashlib.md5(data, usedforsecurity=False)`); in JS/TS add `// sec-guard-ignore sec.weak-crypto`.
- **`--staged` / `--diff` fails outside git:** Run inside a git repository, or pass explicit file/directory paths instead.

---

## Development

```bash
cd tools/sec-guard
npm install
npm run typecheck
npm test
```
