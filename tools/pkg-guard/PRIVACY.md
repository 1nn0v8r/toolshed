# pkg-guard privacy notice

pkg-guard runs entirely on your machine. It has no server, no account, no telemetry and no analytics, and it never sends data to the toolshed maintainers.

## What leaves your machine

Only when a registry lookup runs, pkg-guard sends the **package names** it is checking to the public package registries over HTTPS:

| Ecosystem | Default endpoint |
|---|---|
| npm | `https://registry.npmjs.org` |
| PyPI | `https://pypi.org` |
| crates.io | `https://crates.io` |

Registry lookups run for `pkg-guard cmd`, `pkg-guard scan --verify`, the Claude Code hook when a command installs packages, and the MCP tools `check_packages`, `check_install_command` and `scan_dependencies` with `verify`. Requests carry the package name in the URL plus standard HTTP headers. The crates.io request also sends a fixed `User-Agent` naming pkg-guard, as crates.io requires.

If you set custom `registries` in `.pkg-guard.json`, names go to those hosts instead. Set `"hook": { "offline": true }` or pass `--offline` / `"offline": true` to skip all network requests and run only the local checks.

## What never leaves your machine

File contents, source code, manifests, commands, file paths, environment variables and git history. pkg-guard reads them locally to find package names and does not transmit them.

## Third parties

The registries above receive the requests and apply their own privacy policies. When you use pkg-guard inside Claude Code, Claude Code itself is governed by Anthropic's terms; pkg-guard adds no data collection of its own.

## Contact

Questions or concerns: open an issue at <https://github.com/1nn0v8r/toolshed/issues>. For security problems, follow [SECURITY.md](https://github.com/1nn0v8r/toolshed/blob/main/SECURITY.md).
