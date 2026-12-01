---
name: vet-dependencies
description: Vet npm, PyPI, crates.io and Go packages with toolshed supply-chain tools before suggesting or installing them, to catch AI-hallucinated (slopsquatted), typosquatted, brand-new or deprecated packages.
---

# Vet Dependencies

Before recommending or installing any third-party package (via `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip`, `uv`, `poetry`, `cargo`, or `go get`), verify it with the `dev-context` MCP server's supply-chain tools:

1. **Before suggesting packages:** call `check_packages` with the package names and ecosystem (`npm`, `pypi`, `cargo`, or `go`).
2. **Before running an install command:** call `check_install_command` with the exact shell command.
3. **When auditing a repository or PR:** call `scan_dependencies` (optionally with `diffOnly: true` for changed dependency files).

## Handling results

- **BLOCKED (errors):** do not suggest or install the package. A package that does not exist on the registry, looks like a typosquat of a popular package, or points at an insecure URL must be replaced with the real, verified package name.
- **WARN (warnings):** tell the user why the package was flagged (for example: brand-new, single-release, or deprecated) and ask for confirmation before installing.
- **OK:** proceed normally.
