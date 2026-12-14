# Changelog

All notable changes to verify-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-11-29

First release.

- Add static and diff-aware verification theater scanner (`scan` / `check`) across JS/TS, Python, Go, Rust, and JSON configs (`tsconfig*.json`, `jsconfig.json`, `package.json`).
- Add 12 built-in rules covering test erosion (`verify.deleted-test-file`, `verify.test-count-drop`, `verify.skipped-test`, `verify.empty-test`), test quality (`verify.no-assertions`, `verify.tautological-assert`), suppressions (`verify.ts-ignore`, `verify.any-escape`, `verify.lint-disable`), error swallowing (`verify.empty-catch`), and config weakening (`verify.tsconfig-weakened`, `verify.test-script-noop`).
- Add comment/string-aware lexer to prevent string-literal false positives and require reasoned `verify-guard-ignore` directives.
- Support `--staged`, `--changed`, `--diff <ref>` / `--base <ref>`, `--strict`, `.verify-guard.json` (`init`), `rules`, and human, `--json`, `--md`, and `--sarif` (SARIF 2.1.0) outputs.
