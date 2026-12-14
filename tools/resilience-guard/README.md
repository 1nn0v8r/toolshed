# resilience-guard

Zero-dependency CLI that audits JS/TS and Python code (and git diffs) for production resilience hazards common in AI-generated code: missing HTTP timeouts, unchecked response statuses, backoff-free retry loops, unbounded concurrency, blocking sync I/O inside async functions, per-call client leaks, disabled TLS verification, unguarded JSON parses, leaked intervals, and ReDoS patterns.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20 (and `git` for diff-aware modes)
- **License:** AGPL-3.0-only

---

## Contents

- [Install](#install)
- [Usage](#usage)
- [Configuration](#configuration)
- [Rules](#rules)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/resilience-guard
npm install
```

Run directly with Node.js:

```bash
node /abs/path/to/toolshed/tools/resilience-guard/src/cli.js --help
```

Or install globally (or run via the root `toolshed resilience-guard` command):

```bash
npm install -g .
resilience-guard --help
```

---

## Usage

### Diff-aware audit (recommended for PRs and pre-commit hooks)

```bash
# Audit staged JS/TS and Python files
resilience-guard check --staged

# Audit working tree modifications and untracked files
resilience-guard check --changed

# Audit only files changed relative to main
resilience-guard scan --diff main

# Treat warnings (e.g. unchecked-http-status, unguarded-json-parse) as blocking errors
resilience-guard scan --diff main --strict
```

### Repository and path scans

```bash
# Scan the current repository (skips test directories and *.test.* / *_test.py by default)
resilience-guard

# Scan specific directories or files
resilience-guard scan src/ api/

# Include test files in directory scans
resilience-guard scan --include-tests

# Output JSON, Markdown (PR comments), or SARIF 2.1.0 (GitHub Code Scanning)
resilience-guard scan --json
resilience-guard scan --md
resilience-guard scan --sarif > resilience-guard.sarif
```

Sample output:

```text
resilience-guard: scanned 2 file(s) (diff vs main)

Findings (2):
  [ERROR] resilience.missing-http-timeout (src/client.js:4:15): `fetch()` called without `signal` timeout (e.g. `AbortSignal.timeout(ms)`)
          const res = await fetch(endpoint);
          Fix: Pass `signal: AbortSignal.timeout(ms)` for fetch, `timeout: ms` for axios/http.request, or `timeout=seconds` for Python requests/urlopen.
  [WARN]  resilience.unchecked-http-status (src/client.js:5:16): `res.json()` called without checking `res.ok` or `res.status`
          return await res.json();
          Fix: Check `if (!res.ok) throw new Error(...)` (JS/TS) or `resp.raise_for_status()` (Python) before reading the response body.

Summary: 1 error(s), 1 warning(s)
Status: FAILED
```

---

## Configuration

Generate a starter `.resilience-guard.json`:

```bash
resilience-guard init
```

Example `.resilience-guard.json` (or pass `--config /abs/path/to/.resilience-guard.json`):

```json
{
  "rules": {
    "resilience.unguarded-json-parse": "warn",
    "resilience.unbounded-concurrency": "error"
  },
  "ignoreRules": [],
  "ignoreFiles": [
    "scripts/**",
    "vendor/**"
  ],
  "includeTests": false,
  "maxFileSizeKB": 1024,
  "strict": false
}
```

| Field | Type | Description | Default |
|---|---|---|---|
| `rules` | `Record<string, "error" \| "warn" \| "off">` | Per-rule severity overrides | `{}` |
| `ignoreRules` | `string[]` | Rule IDs to disable | `[]` |
| `ignoreFiles` | `string[]` | Glob patterns of files to skip | `[]` |
| `includeTests` | `boolean` | Include test files in directory scans | `false` |
| `maxFileSizeKB` | `number` | Skip files larger than this size | `1024` |
| `strict` | `boolean` | Treat warnings as blocking errors | `false` |

### Inline suppressions (reason required)

To suppress an intentional exception, add a comment on the same line or the immediately preceding line with a rule ID and a short explanation after `:`:

```js
// resilience-guard-ignore resilience.sync-io-in-async: startup-only config load before server binds
const cfg = fs.readFileSync(configPath, "utf8");
```

```python
# resilience-guard-ignore resilience.tls-verification-disabled: local self-signed dev fixture
requests.get(local_url, timeout=5, verify=False)
```

Bare `resilience-guard-ignore` comments without a reason are ignored so rules cannot be silently bypassed.

---

## Rules

Run `resilience-guard rules` to inspect all 10 built-in rules and their effective severities:

| Rule ID | Default | Category | Detects |
|---|---|---|---|
| `resilience.missing-http-timeout` | Error | Network & Timeouts | `fetch`, `axios`, `http.request`, `requests.*`, `urlopen` missing timeout/AbortSignal, or `timeout: 0`/`None` |
| `resilience.unchecked-http-status` | Warn | Network & Timeouts | Reading `.json()` / `.text()` from HTTP responses without checking `res.ok`, `res.status`, or `raise_for_status()` |
| `resilience.retry-without-backoff` | Error | Retry & Backoff | Retry loops performing I/O without sleep/backoff delay or unbounded `while (true)` / `while True` loops |
| `resilience.unbounded-concurrency` | Warn | Concurrency & Event Loop | `Promise.all(items.map(...))` or `asyncio.gather(*[...])` without a concurrency limiter or batching |
| `resilience.sync-io-in-async` | Error | Concurrency & Event Loop | Blocking sync APIs (`readFileSync`, `execSync`, `time.sleep`, `requests.*`, `subprocess.run`) inside `async` functions |
| `resilience.client-in-function` | Error | Resource Lifecycle | DB/cache clients (`Pool`, `PrismaClient`, `Redis`, `MongoClient`, `psycopg2.connect`) created per call without cleanup |
| `resilience.tls-verification-disabled` | Error | Transport Security | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED="0"`, `verify=False`, `_create_unverified_context` |
| `resilience.unguarded-json-parse` | Warn | Input & Parsing | `JSON.parse()` or `json.loads()` on dynamic input outside a `try` block |
| `resilience.untracked-interval` | Warn | Resource Lifecycle | Bare `setInterval(...)` whose handle is discarded without `.unref()` |
| `resilience.redos-pattern` | Error | Input & Parsing | Regex nested quantifiers like `(a+)+`. An unescaped dynamic `new RegExp(var)` is a warning |

---

## Exit codes

- `0`: Scan clean (or warnings only without `--strict`)
- `1`: Blocking findings detected
- `2`: Invalid CLI usage, config error, missing path, or `init` target already exists

---

## Troubleshooting

- **Wrapper helper flagged for missing timeout:** If you wrap `fetch` or `axios` with a shared helper, pass an options identifier (`fetch(url, opts)`) or spread (`{ ...baseOpts, method: "POST" }`) rather than an inline object literal without `signal`, or add an inline suppression with reason.
- **Singleton factory flagged by `resilience.client-in-function`:** Functions named with factory prefixes (`create*`, `init*`, `connect*`, `get*`, `make*`, `build*`, `setup*`, `open*`) are exempted automatically.
- **Test fixtures flagged when passed directly:** Explicit file paths passed on the CLI are always scanned; pass `--ignore-rule` or configure `ignoreFiles` in `.resilience-guard.json` if needed.

---

## Development

```bash
cd tools/resilience-guard
npm install
npm run typecheck
npm test
```
