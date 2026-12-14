# mcp-probe

Zero-dependency CLI that tests MCP servers for stdio wire pollution, protocol and JSON Schema contract bugs, and declarative smoke-test regressions.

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

Building and maintaining Model Context Protocol (MCP) servers has three silent failure modes that standard unit tests miss:

1. **Stdio wire corruption:** A single `console.log()` or third-party banner written to `stdout` breaks JSON-RPC framing and causes AI clients to silently drop or hang the server.
2. **Schema & protocol incompatibilities:** Missing `protocolVersion`, illegal replies to `notifications/initialized`, pagination `nextCursor` loops, `required[]` keys absent from `properties`, or root-level `oneOf`/`anyOf` combinators cause tool calls to fail when connected to real LLM clients.
3. **Regressions across tool calls:** Handshake and `tools/list` can succeed while actual `tools/call`, `resources/read`, or `prompts/get` handlers regress or exceed latency budgets.

`mcp-probe` verifies the live wire contract over stdio or Streamable HTTP, validates schemas, and executes ad-hoc or declarative CI smoke assertions with clean child-process teardown.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/mcp-probe
npm install
```

Run directly with Node.js (or via `toolshed mcp-probe` from the root CLI):

```bash
node /abs/path/to/toolshed/tools/mcp-probe/src/cli.js --help
```

Or install the `mcp-probe` binary globally:

```bash
npm install -g .
mcp-probe --help
```

---

## Usage

### Probe a stdio MCP server directly

```bash
# Probe protocol handshake, wire hygiene, and tool schemas
mcp-probe -- node /abs/path/to/server.js

# Probe a Python MCP server and fail on warnings (--strict)
mcp-probe --strict -- python /abs/path/to/server.py

# Invoke tools, read resources, and check assertions in one run
mcp-probe \
  --expect-tool ping \
  --call 'ping={"label":"ci"}' \
  --expect-json '{"ok":true}' \
  --max-ms 1000 \
  --probe-unknown-tool \
  -- node /abs/path/to/server.js
```

### Probe a Streamable HTTP MCP server

```bash
mcp-probe --url http://127.0.0.1:4318/mcp \
  --header "Authorization: Bearer example-token" \
  --call 'health={}' \
  --expect-text "ok"
```

### Probe servers from `.mcp.json` or a declarative suite

```bash
# Auto-discover mcp-probe.json, .mcp-probe.json, or .mcp.json in cwd
mcp-probe

# Probe one named server from .cursor/mcp.json
mcp-probe --config /abs/path/to/.cursor/mcp.json --server dev-context

# Generate a starter mcp-probe.json smoke suite
mcp-probe init

# Output JSON or GitHub-flavored Markdown (great for PR summaries)
mcp-probe --json
mcp-probe --md
```

Sample output:

```text
mcp-probe: node dist/server.js

Server: node [PASS] (stdio, handshake=42.15ms, proto=2025-06-18, server=my-mcp@1.0.0)
  Capabilities: tools=4, resources=1, prompts=0
  Wire: stdoutPollution=0, lspFraming=0, notificationReplies=0, stderrLines=0
  Smoke checks (1):
    [PASS] tool:ping (6.4ms) - {"ok":true}

Summary: 0 error(s), 0 warning(s), 0 info
Status: PASSED
```

---

## Configuration

Create `mcp-probe.json` (or `.mcp-probe.json`) in your MCP server directory using `mcp-probe init`:

```json
{
  "server": {
    "command": "node",
    "args": ["dist/server.js"],
    "env": {
      "NODE_ENV": "test"
    }
  },
  "timeoutMs": 8000,
  "maxHandshakeMs": 3000,
  "strict": false,
  "probeUnknownTool": true,
  "ignoreRules": ["schema.missing-prop-description"],
  "expectTools": ["ping", "search"],
  "checks": [
    {
      "name": "ping returns ok JSON",
      "tool": "ping",
      "args": {},
      "expectError": false,
      "expectJson": { "ok": true },
      "maxMs": 500
    },
    {
      "name": "missing input returns tool error",
      "tool": "search",
      "args": {},
      "expectError": true,
      "expectText": "query"
    }
  ]
}
```

### Key options

- `server.command` / `server.args` / `server.env` / `server.cwd`: Stdio server launch spec (`${VAR}` env placeholders are expanded).
- `server.url` / `server.headers`: Streamable HTTP endpoint spec (supports JSON and `text/event-stream` SSE responses, plus `Mcp-Session-Id` propagation).
- `checks[]`: Each check accepts one of `tool`, `resource`, or `prompt`, optional `args`, `expectError`, `expectText`, `expectRegex`, `expectJson` (deep subset match), and `maxMs`.
- `ignoreRules`: Array of rule IDs to suppress.

---

## Rules

Run `mcp-probe --rules` to list all built-in rules:

| Rule ID | Severity | What it checks |
|---|---|---|
| `wire.stdout-pollution` | error | Non-JSON-RPC output (e.g. `console.log`) written to `stdout`. |
| `wire.lsp-framing` | error | `Content-Length:` LSP headers emitted on stdio instead of NDJSON. |
| `wire.notification-reply` | error | Server replied to `notifications/initialized`. |
| `wire.stderr-output` | info | Server wrote diagnostic lines to `stderr`. |
| `proto.handshake-failed` | error | `initialize` failed or timed out. |
| `proto.missing-protocol-version` | error | `initialize` response missing `protocolVersion`. |
| `proto.missing-server-info` | warn | `initialize` response missing `serverInfo.name` or `version`. |
| `proto.capabilities-mismatch` | warn | Advertised capability failed its `*/list` call. |
| `proto.cursor-cycle` | error | Pagination `nextCursor` repeated in a loop. |
| `proto.method-not-found` | warn | Unknown JSON-RPC method did not return `-32601`. |
| `schema.duplicate-tool` | error | Duplicate tool name in `tools/list`. |
| `schema.invalid-tool-name` | warn | Tool name outside `[A-Za-z0-9_.-]{1,64}`. |
| `schema.missing-description` | warn | Tool or prompt has an empty or missing `description`. |
| `schema.invalid-input-schema` | error | Missing `inputSchema` or root `type !== "object"`. |
| `schema.missing-required-prop` | error | `required[]` references a key missing from `properties`. |
| `schema.top-level-combinator` | warn | Root `inputSchema` uses `oneOf`, `anyOf`, or `allOf`. |
| `schema.invalid-prop-type` | error | Property declares an unknown JSON Schema `type`. |
| `schema.missing-prop-description` | info | Input property has no `description`. |
| `smoke.handshake-slow` | error | Handshake exceeded `maxHandshakeMs`. |
| `smoke.missing-expected-tool` | error | Tool listed in `expectTools` was not registered. |
| `smoke.check-failed` | error | Smoke check (`--call`, `--read-resource`, `--get-prompt`, or `checks[]`) failed. |

---

## Exit codes

- `0`: Server passed all checks (and no warnings when `--strict` is set).
- `1`: One or more errors, failed smoke checks, or warnings in `--strict` mode.
- `2`: Invalid CLI usage or unreadable/malformed configuration file.

---

## Troubleshooting

- **Timeout during `initialize`:** Increase `--timeout 15000`, or run the server command directly in a terminal to verify it is not prompting interactively or crashing on startup.
- **`wire.stdout-pollution` on third-party packages:** Wrap or redirect any library logger to `stderr` before importing it, or test with `NODE_NO_WARNINGS=1` via `--env NODE_NO_WARNINGS=1`.
- **Windows `.cmd`/`.bat` launchers (`npx`, `uvx`):** `mcp-probe` resolves `PATHEXT` wrappers directly via `ComSpec` without `shell: true` so spaces in paths and JSON arguments pass cleanly.

---

## Development

```bash
cd tools/mcp-probe
npm install
npm run typecheck
npm test
```
