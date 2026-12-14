# contract-check

Zero-dependency CLI that catches API and schema contract drift between backend routes, frontend calls, and OpenAPI specs before broken endpoints or breaking payload changes ship.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20 (and `git` for `diff` mode)
- **License:** AGPL-3.0-only

## Install

Clone the repository or use the unified `toolshed` CLI:

```bash
# Run directly with Node.js (macOS / Linux / Windows)
node /abs/path/to/toolshed/tools/contract-check/src/cli.js --help
```

Or install globally from `tools/contract-check`:

```bash
cd /abs/path/to/toolshed/tools/contract-check
npm install
npm install -g .
contract-check --help
```

If using the root `toolshed` CLI:

```bash
toolshed contract-check check
```

## Usage

Audit the current repository for broken client calls, HTTP method mismatches, OpenAPI drift, and payload omissions:

```bash
contract-check check
```

Compare your branch or staged changes against a base git ref to detect breaking contract changes (removed routes, changed methods, new required request fields, removed response fields):

```bash
contract-check diff --base main
contract-check diff --staged
```

Print a compact inventory of every discovered backend route, frontend API call, and OpenAPI operation:

```bash
contract-check routes
contract-check routes --md
```

Output formats:

```bash
contract-check check --json
contract-check check --md
```

### Supported Frameworks & Clients

- **Backend routes:** Express, Fastify (method helpers and `fastify.route({ method, url })`), Hono, Koa (including local and cross-file `app.use("/prefix", router)` mounts), raw Node.js `http` (`url.pathname === "/api/..."`), Next.js App Router (`app/**/route.ts`) & Pages API (`pages/api/**`), SvelteKit (`+server.ts`), Python FastAPI/Flask, and Go (`net/http`, Gin, Echo, Chi).
- **Client calls:** `fetch()`, `$fetch()`, `axios`, `ky`, local `fetch` wrapper functions, `<script>` tags inside `.html`/`.vue`/`.svelte`/`.astro`, and Python `requests`/`httpx`.
- **Specs:** OpenAPI 3.x and Swagger 2.0 in `.json`, `.yaml`, or `.yml` (zero external YAML dependencies).

### Rules & Exit Codes

| Rule | Default Severity | Meaning |
|---|---|---|
| `broken-client-call` | `error` | Client calls an API path that does not exist on the backend or OpenAPI spec |
| `method-mismatch` | `error` | Path exists, but HTTP method does not match |
| `breaking-contract-change` | `error` | Removed route, method change, new required request field, or removed response field (`diff` mode) |
| `spec-missing-route` | `warn` | OpenAPI operation has no matching backend implementation |
| `undocumented-route` | `warn` | Backend route is missing from OpenAPI spec |
| `payload-drift` | `warn` | Static request payload omits OpenAPI `required` field(s) |
| `dead-route` | `info` | Backend route has no callers in the repository |

Exit codes: `0` when no `--fail-on` rule fires, `1` when failing rules fire, `2` on invalid arguments or git/config errors. Use `--strict` to also fail on `spec-missing-route`, `undocumented-route`, and `payload-drift`.

## Configuration

Generate a starter `.contract-check.json` with `contract-check init`:

```json
{
  "apiPrefixes": ["/api"],
  "baseUrls": ["https://api.example.com"],
  "specs": ["docs/openapi.yaml"],
  "ignoreFiles": ["scripts/**"],
  "ignoreRoutes": ["/health", "/healthz"],
  "ignoreRules": ["dead-route"],
  "clientWrappers": {
    "apiPost": "POST"
  },
  "failOn": ["broken-client-call", "method-mismatch", "breaking-contract-change"]
}
```

CLI flags override config values (`--spec`, `--api-prefix`, `--base-url`, `--ignore`, `--ignore-route`, `--ignore-rule`, `--fail-on`, `--strict`, `--no-dead-routes`).

## Troubleshooting

- **External API URLs flagged?** Only relative API paths and `localhost`/`127.0.0.1` URLs are checked by default. If you pass full origins that belong to your own API (e.g. `https://api.example.com/api/users`), add `"https://api.example.com"` to `baseUrls` only when you want those calls checked against local routes.
- **Custom HTTP helper not detected?** Local functions wrapping `fetch()` in the same file are auto-detected. For cross-file helpers (like `apiPost(url, data)`), add them to `clientWrappers` in `.contract-check.json`.
- **Non-`/api` route prefixes?** `contract-check` automatically infers top-level prefixes from your discovered backend routes, or you can pass `--api-prefix /v1`.

## Development

```bash
cd /abs/path/to/toolshed/tools/contract-check
npm install
npm run typecheck
npm test
```
