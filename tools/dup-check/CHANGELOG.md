# Changelog

All notable changes to dup-check. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-05

First release.

- Add zero-dependency multi-language lexical tokenizer supporting JS/TS, Python, Go, Rust, Java, C#, Ruby, PHP, C/C++, Kotlin, Swift, and shell scripts, with comment/import filtering and inline `dup-check-ignore` suppressions.
- Add Rabin-Karp rolling-hash clone detector (`DUP001` exact clones, `DUP002` structural/renamed clones) and enclosing function/method symbol extraction.
- Add function-level 4-gram Jaccard near-clone detector (`DUP003`) for catching AI micro-reinventions in diffs (`--staged`, `--changed`, `--base`) or full scans (`--near`).
- Support `.dup-check.json` / `package.json` configuration (`init`), duplication hotspot metrics, and human, `--json`, `--md`, and `--sarif` (SARIF 2.1.0) outputs.
