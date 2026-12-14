# Changelog

All notable changes to mcp-probe. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-03

First release.

- Add stdio and Streamable HTTP (`--url`, JSON + SSE + `Mcp-Session-Id`) MCP transport probe with clean child-process teardown and timeout protection.
- Add wire hygiene diagnostics detecting `stdout` pollution (`wire.stdout-pollution`), LSP `Content-Length` framing (`wire.lsp-framing`), and illegal notification replies (`wire.notification-reply`).
- Add MCP protocol and recursive JSON Schema validator covering `initialize`, pagination `nextCursor` cycle detection, `-32601` unknown-method checks, duplicate tools, `required[]` consistency, and root combinator client-compatibility warnings.
- Add ad-hoc smoke checks (`--call`, `--read-resource`, `--get-prompt`) and declarative `mcp-probe.json` suites (`init`, `expectTools`, `expectText`, `expectRegex`, `expectJson`, `expectError`, `maxMs`) with text, `--json`, and `--md` output formats.
