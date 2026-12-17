# Changelog

All notable changes to log-brief. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-06

First release.

- Add log normalization: strips ANSI/VT escape sequences and OSC hyperlinks, collapses `\r` progress bar overwrites, and strips CI/logger timestamps.
- Add multi-language stack trace parser and vendor/internal frame folder for Node.js/V8, Python, Go, Rust, and Java with duplicate trace collapsing.
- Add CI/build section detection (`##[group]`, GitLab sections, Docker BuildKit steps, npm script banners) and structural error/warning deduplication.
- Add automatic secret and credential redaction (`ghp_`, `AKIA`, `sk-`, `Bearer`, inline URL passwords, secret env assignments) before sharing logs with AI assistants.
- Support file input, stdin piping, wrapped `-- <command>` execution with `--quiet-pass`, `.log-brief.json` config, `--max-tokens` budgeting, and `text`, `md`, and `json` outputs.
