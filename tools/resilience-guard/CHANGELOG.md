# Changelog

All notable changes to `resilience-guard`. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-13

First release.

- Added zero-dependency JS/TS and Python static analyzer for 10 production resilience rules (`resilience.missing-http-timeout`, `resilience.unchecked-http-status`, `resilience.retry-without-backoff`, `resilience.unbounded-concurrency`, `resilience.sync-io-in-async`, `resilience.client-in-function`, `resilience.tls-verification-disabled`, `resilience.unguarded-json-parse`, `resilience.untracked-interval`, `resilience.redos-pattern`).
- Added diff-aware scanning (`--staged`, `--changed`, `--diff <ref>`), `.resilience-guard.json` configuration, reason-required inline suppressions, and JSON, Markdown, and SARIF 2.1.0 output formats.
