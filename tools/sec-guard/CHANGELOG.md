# Changelog

All notable changes to sec-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-14

First release.

- Static security scanner for JavaScript, TypeScript, and Python (`scan` and default command).
- 12 high-confidence rules covering SQL injection, command injection, hardcoded env fallbacks, disabled TLS verification, unsafe deserialization, dynamic code eval, DOM XSS sinks, weak crypto, insecure randomness for secrets, path traversal, SSRF, and permissive CORS with credentials.
- Git-aware scanning via `--staged`, `--changed`, and `--diff <ref>`, plus `.sec-guard.json` config and inline `sec-guard-ignore` suppressions.
- Human, JSON, Markdown, and SARIF 2.1.0 (with CWE metadata) output formats.
