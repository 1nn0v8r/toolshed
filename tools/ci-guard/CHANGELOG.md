# Changelog

All notable changes to ci-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-12

First release:

- Zero-dependency line- and column-accurate GitHub Actions workflow and composite action YAML parser (`src/yaml.js`).
- 12 built-in security and reliability rules covering pwn-request (`pull_request_target` checkout), `${{ ... }}` script injection, `secrets.*` in `if:`, insecure workflow commands, unguarded `self-hosted` PR runners, broad/missing `permissions`, mutable branch refs, SHA-pinning checks, piped shell installs, missing `timeout-minutes`, and missing `concurrency`.
- Supports `--staged`, `--changed`, `--diff <ref>`, `--strict`, `--trust-owner`, `--pin-all`, inline `# ci-guard-ignore` suppressions, `.ci-guard.json` configuration, and human, JSON, Markdown, and SARIF 2.1.0 output formats.
