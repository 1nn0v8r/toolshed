# ci-guard

Zero-dependency CLI that audits GitHub Actions workflows and composite actions for supply-chain, pwn-request, script-injection, permission, and reliability hazards before they reach CI.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20
- **License:** AGPL-3.0-only

---

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [Configuration](#configuration)
- [Rules](#rules)
- [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why

AI coding assistants scaffold `.github/workflows/*.yml` files in seconds, and subtle CI security and cost bugs slip past application tests and typecheckers:

1. **Supply-chain tag hijacking:** Mutable version tags (`@v4`, `@main`) or `docker://image:latest` can be force-pushed upstream; pinning to 40-character commit SHAs or `@sha256:` digests prevents silent compromise.
2. **Privileged PR execution (`pull_request_target` + fork checkout) and script injection:** Checking out fork head refs under `pull_request_target` or interpolating `${{ github.event.pull_request.title }}` directly in `run:` lets external PRs steal secrets or run arbitrary commands.
3. **Self-hosted runner exposure and missing caps:** Running `self-hosted` jobs on PRs without a fork guard, omitting `timeout-minutes` (360-minute default), or omitting `concurrency:` cancellation wastes runner minutes and exposes build infrastructure.

`ci-guard` audits `.github/workflows/*.{yml,yaml}` and `.github/actions/**/action.{yml,yaml}` deterministically with zero runtime dependencies.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/ci-guard
npm install
```

Run directly with Node.js (zero runtime dependencies):

```bash
node /abs/path/to/toolshed/tools/ci-guard/src/cli.js --help
```

Or install globally (or run via the root `toolshed ci-guard` command):

```bash
npm install -g .
ci-guard --help
```

---

## Usage

```bash
# Audit all workflows and composite actions in the current repository
ci-guard

# Audit specific files or directories
ci-guard scan .github/workflows/release.yml

# Audit only staged or changed workflow files (ideal for pre-commit hooks)
ci-guard scan --staged
ci-guard scan --changed
ci-guard scan --diff main

# Treat warnings (e.g. unpinned @v4 tags or missing timeout-minutes) as blocking errors
ci-guard scan --strict

# Trust official GitHub action owners while flagging third-party unpinned tags
ci-guard scan --trust-owner actions,github

# Output JSON, Markdown (for PR comments), or SARIF 2.1.0 (for GitHub Code Scanning)
ci-guard scan --json
ci-guard scan --md
ci-guard scan --sarif > ci-guard.sarif
```

Sample output:

```text
ci-guard: scanned 2 workflow file(s) (repo scan)

Findings (2):
  [ERROR] ci.script-injection (.github/workflows/pr.yml:14:16): Untrusted expression "${{ github.event.pull_request.title }}" interpolated directly inside script
          run: echo "${{ github.event.pull_request.title }}"
          Fix: Bind the ${{ ... }} expression to an env: variable and read it via "$VAR" (or process.env.VAR) instead of inline interpolation.
  [WARN]  ci.unpinned-action (.github/workflows/pr.yml:12:15): Action "thirdparty/setup@v2" uses mutable tag "v2" instead of a 40-char commit SHA
          uses: thirdparty/setup@v2
          Fix: Pin uses: to the 40-character commit SHA and keep the version tag as an inline comment (e.g. @<sha> # v4).

Summary: 1 error(s), 1 warning(s)
Status: FAILED
```

---

## Configuration

Generate a starter `.ci-guard.json` with `ci-guard init`, or create one manually at your repository root (or pass `--config /abs/path/to/.ci-guard.json`):

```json
{
  "ignoreRules": [],
  "ignoreFiles": [],
  "trustedOwners": [],
  "maxFileSizeKB": 1024,
  "strict": false
}
```

| Field | Type | Description | Default |
|---|---|---|---|
| `ignoreRules` | `string[]` | Rule IDs to disable | `[]` |
| `ignoreFiles` | `string[]` | Glob patterns of workflow files to skip | `[]` |
| `trustedOwners` | `string[]` | Action owner orgs exempt from `ci.unpinned-action` warnings (e.g. `["actions", "github"]`) | `[]` |
| `maxFileSizeKB` | `number` | Skip files larger than this size | `1024` |
| `strict` | `boolean` | Treat warnings as blocking errors | `false` |

### Inline suppressions

Suppress a deliberate exception on the same line or the immediately preceding line:

```yaml
# ci-guard-ignore ci.unpinned-action
- uses: actions/checkout@v5

- run: curl -fsSL https://example.com/install.sh | bash # ci-guard-ignore ci.piped-shell-install
```

---

## Rules

Run `ci-guard rules` to list all 12 built-in rules and their enabled status:

| Rule ID | Severity | Description |
|---|---|---|
| `ci.pwn-request` | `error` | Flags `pull_request_target` / `workflow_run` checking out PR head refs or running `gh pr checkout` |
| `ci.script-injection` | `error` | Flags untrusted `${{ ... }}` event inputs interpolated directly in `run:` or `github-script` |
| `ci.secrets-in-if` | `error` | Flags `secrets.<NAME>` referenced inside job or step `if:` conditionals |
| `ci.insecure-commands` | `error` | Flags `ACTIONS_ALLOW_UNSECURE_COMMANDS` and deprecated `::set-env` / `::add-path` commands |
| `ci.self-hosted-pr` | `error` | Flags `self-hosted` runners on `pull_request` / `pull_request_target` without a fork guard |
| `ci.broad-permissions` | `error` | Flags `permissions: write-all` or workflow-wide write scopes on `pull_request_target` |
| `ci.mutable-branch-ref` | `error` | Flags `uses:` pinned to `@main`, `@master`, `@latest`, or missing ref |
| `ci.unpinned-action` | `warn` | Flags `uses:` pinned to a mutable tag instead of a 40-char commit SHA or `@sha256:` digest |
| `ci.missing-permissions` | `warn` | Flags workflows without top-level `permissions:` |
| `ci.piped-shell-install` | `warn` | Flags `curl`/`wget` piped directly to `sh`/`bash` (or `iwr` to `iex`) |
| `ci.missing-timeout` | `warn` | Flags jobs with `steps:` that omit `timeout-minutes` |
| `ci.missing-concurrency` | `warn` | Flags push/PR workflows without a `concurrency:` cancellation block |

---

## Exit codes

- `0`: Scan clean (or warnings only without `--strict`)
- `1`: Blocking findings detected
- `2`: Invalid CLI usage, config error, missing path, or `init` target already exists

---

## Troubleshooting

- **No files scanned in a repository:** By default `ci-guard` looks for `.github/workflows/*.{yml,yaml}` and `.github/actions/**/action.{yml,yaml}`. Pass explicit file or directory paths to scan workflows stored elsewhere.
- **Official `actions/*` tags flagged:** Pass `--trust-owner actions,github` or add `"trustedOwners": ["actions", "github"]` to `.ci-guard.json` if you only require SHA pinning for third-party actions.
- **Self-hosted fork guard not recognized:** Ensure your job `if:` expression checks `github.event.pull_request.head.repo.full_name == github.repository` or `github.event_name != 'pull_request'`, or add `# ci-guard-ignore ci.self-hosted-pr` if guarded externally.

---

## Development

```bash
cd tools/ci-guard
npm install
npm run typecheck
npm test
```
