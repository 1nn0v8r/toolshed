# Changelog

All notable changes to mcp-lock. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-11-27

First release.

- Create and verify `.mcp-lock.json` capability lockfiles using canonical JSON ordering and SHA-256 hashes for MCP tools, descriptions, input schemas, annotations, prompts, resources, and launch configurations.
- Detect MCP rug-pulls (`tool.description-changed`, `tool.schema-changed` with property/required deltas, `tool.annotations-changed`), added/removed tools and servers, and unpinned `npx`/`pnpx`/`bunx`/`uvx` invocations.
- Support `init`, `check` (`verify`), `update` (including scoped `--server`), `diff`, and `status` commands across `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, direct `-- <command>`, `--from-json` (including stdin `-`), and `--static` offline mode.
- Never store environment variable secret values in `.mcp-lock.json` (only sorted `envKeys` are recorded).
