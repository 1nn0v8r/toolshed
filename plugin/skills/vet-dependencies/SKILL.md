---
name: vet-dependencies
description: Verify that a package really exists and is safe before suggesting, adding or installing it. Use whenever you are about to recommend a library, add a dependency to package.json, requirements.txt, pyproject.toml, Cargo.toml or go.mod, write an install command, or review a diff that adds dependencies.
---

# Vet dependencies before using them

AI assistants regularly invent package names that sound right but do not exist. Attackers register those names (slopsquatting) and typos of popular names (typosquatting). The pkg-guard MCP server checks names against npm, PyPI and crates.io.

## When to check

- Before you suggest a package you have not seen in this repo's manifests or lockfile.
- Before you add a dependency to any manifest.
- Before you run an install command. The pkg-guard hook also checks commands automatically and blocks bad ones; calling the tool first avoids a blocked command.
- When reviewing a branch that adds dependencies: run `scan_dependencies` with `diffRef` set to the base branch and `verify: true`.

## How

1. Call `check_packages` with every new name in one call, for example `{"packages": ["zod", "fastify-rate-limit"], "ecosystem": "npm"}`.
2. Read the result:
   - `ERROR pkg.not-found`: the package does not exist. Do not install it. Find the real package (check the project's docs or the registry) and check that name instead.
   - `ERROR pkg.typosquat-suspect`: the name is one edit from a popular package. Use the popular package unless the user explicitly asked for this exact name.
   - `ERROR pkg.remote-tarball-or-git` or insecure `pkg.custom-registry`: install from the official registry over HTTPS instead.
   - `WARNING pkg.slopsquat-new-package` or `pkg.slopsquat-low-maturity`: tell the user the package is very new or unmaintained and ask before using it.
   - `WARNING pkg.deprecated`: prefer the replacement named in the message.
3. Never work around a block by changing the command shape (for example splitting it or using a different installer). If the user confirms a flagged package is intended, they can add it to `allowPackages` in `.pkg-guard.json`.

## Configuration

`.pkg-guard.json` in the project root sets `allowPackages`, `ignoreRules`, `minAgeDays` and custom `registries`. Its optional `hook` section tunes the install hook: `warnings` (`ask`, `allow` or `deny`), `offline`, `requireNetwork`, `timeoutMs`.
