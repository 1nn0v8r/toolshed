# Changelog

All notable changes to pkg-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-01

First release.

- Add multi-ecosystem dependency extractor supporting `package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`, git diffs (`--diff`, `--staged`, `--changed`), and shell install commands (`cmd`).
- Add offline typosquatting and AI-hallucination affix detector against curated top npm, PyPI, and crates.io packages using Damerau-Levenshtein distance, separator swaps, and common affix patterns.
- Add static supply-chain rules for unpinned wildcard/`latest` specifiers, insecure/remote tarball or git URLs, custom registry overrides, `package.json` install lifecycle scripts, and risky exec patterns.
- Add zero-dependency live registry verification (`--verify` on `scan`, default on `cmd`) against npm, PyPI, and crates.io to detect non-existent (404) hallucinated packages, newly registered slopsquatting candidates, low-maturity packages, and deprecated/yanked releases.
- Support `.pkg-guard.json` configuration (`init`), inline `pkg-guard-ignore` suppressions, and human, `--json`, `--md`, and `--sarif` (SARIF 2.1.0) outputs.
