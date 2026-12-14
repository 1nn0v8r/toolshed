# log-brief

Zero-dependency CLI that distills sprawling build, CI, and crash logs into token-compact failure briefs with folded stack traces, deduplicated errors, and automatic secret redaction for developers and AI coding assistants.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js 20 or newer
- **License:** AGPL-3.0-only

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/log-brief
npm install
```

Optional global command:

```bash
npm install -g .
```

Or run directly without installing:

```bash
node /abs/path/to/toolshed/tools/log-brief/src/cli.js --help
```

Or via the unified `toolshed` CLI:

```bash
toolshed log-brief --help
```

---

## Usage

Inspect a saved log file, pipe command output via stdin, or wrap any build/test command directly:

```bash
# Summarize a CI or build log file
log-brief build.log

# Pipe stdout + stderr from any failing command
docker build . 2>&1 | log-brief --stdin

# Wrap a command directly (preserves command exit code)
log-brief -- npm run build

# Quiet 1-line summary when wrapped command passes, full brief when it fails
log-brief --quiet-pass -- npm test

# Generate Markdown ready to paste into an AI chat or GitHub issue
log-brief ci-run.log --format md --max-tokens 1200

# Structured JSON for scripts and CI automation, exiting 1 if errors exist
log-brief ci-run.log --format json --fail-on-error
```

### Sample output

```text
log-brief (ci-run.log)
Status: FAIL (exit 1) | section: app@1.0.0 typecheck | redacted: 1 secret(s)
Input: 2480 lines (~18400 tokens) | traces: 1 | unique errors: 2 | unique warnings: 1

Stack traces:
L410-L426 [app@1.0.0 typecheck] (x2):
TypeError: Cannot read properties of undefined (reading 'id')
    at getUser (/app/src/auth.js:42:11)
    ... [4 internal/vendor frames collapsed]
    at async handleRequest (/app/src/server.js:18:3)

Unique errors:
- [FATAL] L2480: ##[error]Process completed with exit code 1
- [ERROR] L195-L312 [app@1.0.0 typecheck] (x25): src/handler.ts(1,5): error TS2322: Type 'number' is not assignable to type 'string'

Saved: 2480 -> 15 lines (~18400 -> ~168 tokens, 99.1% smaller)
```

### Options

| Flag | Description |
|---|---|
| `--file <path>` | Read log from file (`-` for stdin) |
| `--stdin` | Read log from standard input |
| `--format <type>` | Output format: `text` (default), `md`, or `json` |
| `--max-tokens <n>` | Hard token budget for the brief (default: `1500`, `0` = summary only) |
| `--context <n>` | Non-noise context lines around primary failure (default: `3`) |
| `--no-warnings` | Exclude warning clusters |
| `--full-stacks` | Keep all vendor and runtime stack frames without collapsing |
| `--no-redact` | Disable automatic secret/token redaction |
| `--keep-timestamps` | Keep leading CI/logger timestamp prefixes |
| `--quiet-pass` | Emit a 1-line pass summary when a wrapped `-- <cmd>` exits `0` |
| `--fail-on-error` | Exit with code `1` if errors or failures are found in file/stdin |
| `--ignore <regex>` | Ignore matching lines (repeatable) |
| `-h, --help` | Show CLI help |
| `-v, --version` | Show version |

### Exit codes

- `0`: Success (or wrapped command exited `0`)
- Non-zero wrapped code: Preserves the wrapped `-- <command>` exit status
- `1`: `--fail-on-error` triggered on file/stdin input
- `2`: Usage, missing file, or invalid option error

---

## Configuration

Optional configuration can live in `.log-brief.json` at your working directory or under the `"log-brief"` key in `package.json`:

```json
{
  "maxTokens": 1500,
  "contextLines": 3,
  "includeWarnings": true,
  "foldVendor": true,
  "redact": true,
  "stripTimestamps": true,
  "quietPass": false,
  "ignorePatterns": [
    "^npm warn deprecated"
  ]
}
```

CLI flags always override config file defaults.

---

## Troubleshooting

- **"No input provided" when running interactively:** Pass a file path (`log-brief build.log`), pipe data (`cmd 2>&1 | log-brief --stdin`), or wrap a command after `--` (`log-brief -- npm test`).
- **Command with `&&` or shell pipes after `--`:** Wrap shell expressions explicitly (`log-brief -- sh -c "npm run build && npm test"` on macOS/Linux, or `log-brief -- cmd /c "npm run build && npm test"` on Windows).
- **Need unredacted values locally:** Secret redaction is enabled by default so logs are safe to paste into AI chats. Pass `--no-redact` if you intentionally need raw token prefixes for local debugging.

---

## Development

```bash
cd tools/log-brief
npm install
npm run typecheck
npm test
```
