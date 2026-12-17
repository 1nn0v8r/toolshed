# Changelog

All notable changes to contract-check. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-08

First release.

- Multi-framework backend route extraction (Express, Fastify, Hono, Koa, raw Node `http`, Next.js App/Pages API, SvelteKit, Python FastAPI/Flask, Go `net/http`/Gin/Echo/Chi).
- Frontend/client API call extraction (`fetch`, `axios`, `ky`, `$fetch`, local `fetch` wrappers, Python `requests`/`httpx`) with automatic helper wrapper detection.
- Zero-dependency OpenAPI 3.x & Swagger 2.0 parser (JSON and YAML) with `$ref` resolution for required request fields and response properties.
- Drift checks: `broken-client-call`, `method-mismatch`, `spec-missing-route`, `undocumented-route`, `payload-drift`, `dead-route`, and git-aware `breaking-contract-change` in `diff` mode.
- Compact `text`, `md`, and `json` output formats plus `routes` inventory and `init` config generator.
