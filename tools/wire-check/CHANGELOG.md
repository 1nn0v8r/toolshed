# Changelog

All notable changes to `wire-check`. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-07

First release.

- Static JS/TS/MJS/CJS/JSX/TSX import and export graph analyzer with zero runtime dependencies.
- Detects broken internal imports, missing named/default exports (with `export *` chain resolution), broken `package.json` entrypoints, orphan files, test-only unwired modules, unused exports, and runtime circular imports.
- Supports TypeScript ESM `.js` -> `.ts`/`.tsx` mapping, `tsconfig.json`/`jsconfig.json` `paths` and `baseUrl`, `package.json` `exports` and `#imports`, and workspace sub-packages.
- Diff mode (`wire-check diff`) scoped to working tree, `--staged`, or `--base <ref>` changes with blast-radius and covering-test analysis.
- Impact mode (`wire-check impact <target>`) for reverse-dependency and entrypoint reachability inspection.
