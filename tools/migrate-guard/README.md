# migrate-guard

Zero-dependency CLI that audits SQL and ORM database migrations for zero-downtime locking hazards, destructive changes, missing lock timeouts, and immutable-history violations.

- **Runs on:** Windows, macOS, Linux
- **Requires:** Node.js >= 20 (and `git` for `--staged` / `--changed` / `--diff` history checks)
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

Database migrations are where fast AI-generated code most often causes irreversible production outages:

1. **Silent table locks in production:** Adding `CREATE INDEX` without `CONCURRENTLY`, `ADD CONSTRAINT` without `NOT VALID`, or altering column types without `SET lock_timeout` passes instantly on empty dev databases and freezes live production traffic.
2. **Data loss and rolling-deploy crashes:** `DROP COLUMN`, `RENAME COLUMN`, `ADD COLUMN ... NOT NULL` without a default, or unbounded `UPDATE`/`DELETE` queries break running app instances or wipe rows.
3. **Mutated migration history:** AI assistants frequently edit an already-committed migration file instead of creating a new forward migration, breaking checksums (`Flyway`, `Prisma`, `Drizzle`) or silently skipping changes in deployed environments.

`migrate-guard` catches these issues statically across SQL files and JS/TS/Python/Ruby ORM migrations (Prisma, Drizzle, Knex, TypeORM, Alembic, Flyway, golang-migrate, Rails) before code ever leaves your branch.

---

## Install

```bash
git clone https://github.com/1nn0v8r/toolshed.git
cd toolshed/tools/migrate-guard
npm install
```

Run directly with Node.js:

```bash
node /abs/path/to/toolshed/tools/migrate-guard/src/cli.js --help
```

Or install globally (or run via the root `toolshed migrate-guard` command):

```bash
npm install -g .
migrate-guard --help
```

---

## Usage

```bash
# Auto-detect dialect and scan all migration files in the current repo
migrate-guard

# Scan specific files or directories
migrate-guard scan migrations/ prisma/migrations/

# Audit only staged or branch-changed migrations (catches edits to committed migrations)
migrate-guard scan --staged
migrate-guard scan --changed
migrate-guard scan --diff main

# Override SQL dialect and treat warnings as blocking errors
migrate-guard scan --dialect postgres --strict

# Output JSON, Markdown (for PR comments), or SARIF 2.1.0 (for GitHub Code Scanning)
migrate-guard scan --json
migrate-guard scan --md
migrate-guard scan --sarif > migrate-guard.sarif
```

Sample output:

```text
migrate-guard: scanned 4 migration file(s) (diff vs main, dialect: postgres)

Findings (2):
  [ERROR] migrate.edited-committed-migration (migrations/0001_init.sql:1:1): Committed migration file was modified; keep applied migrations immutable and add a new migration instead
          Fix: Keep committed migrations immutable and create a new forward migration file instead.
  [WARN]  migrate.non-concurrent-index (migrations/0004_users_idx.sql:2:1): CREATE INDEX without CONCURRENTLY locks writes in PostgreSQL
          CREATE INDEX idx_users_email ON users (email);
          Fix: Use CREATE INDEX CONCURRENTLY / DROP INDEX CONCURRENTLY outside an explicit transaction block.

Summary: 1 error(s), 1 warning(s)
Status: FAILED
```

---

## Configuration

Generate a starter `.migrate-guard.json` with `migrate-guard init`, or create one manually at your repository root (or pass `--config /abs/path/to/.migrate-guard.json`):

```json
{
  "dialect": "auto",
  "ignoreRules": [],
  "ignoreFiles": ["**/fixtures/**", "**/seeds/**"],
  "migrationDirs": [],
  "maxFileSizeKB": 1024,
  "strict": false,
  "allowImmutableCheck": true
}
```

| Field | Type | Description | Default |
|---|---|---|---|
| `dialect` | `"auto" \| "postgres" \| "mysql" \| "sqlite"` | SQL dialect (`auto` inspects Prisma/Drizzle/manifest files) | `"auto"` |
| `ignoreRules` | `string[]` | Rule IDs to disable globally | `[]` |
| `ignoreFiles` | `string[]` | Glob patterns of files/folders to skip | `[]` |
| `migrationDirs` | `string[]` | Additional directory prefixes to treat as migrations | `[]` |
| `maxFileSizeKB` | `number` | Skip files larger than this size | `1024` |
| `strict` | `boolean` | Treat warnings as blocking errors | `false` |
| `allowImmutableCheck` | `boolean` | Flag edits/deletes of committed migrations via git | `true` |

### Inline suppressions

Suppress a deliberate migration step on the same line or immediately preceding line, or suppress an entire legacy baseline file:

```sql
-- migrate-guard-ignore migrate.destructive-drop
DROP TABLE deprecated_sessions;

CREATE INDEX idx_small ON config (key); -- migrate-guard-ignore

-- migrate-guard-ignore-file
```

---

## Rules

Run `migrate-guard rules` to view all built-in rules and their status:

| Rule ID | Severity | Dialect | Description |
|---|---|---|---|
| `migrate.destructive-drop` | `error` | All | Detects `DROP TABLE`, `DROP COLUMN`, `DROP SCHEMA`, `DROP DATABASE`, `TRUNCATE`, and ORM drop calls (exempts `.down.sql`, `down()` blocks, and temp/same-file tables) |
| `migrate.unbounded-dml` | `error` | All | Detects `DELETE FROM` or `UPDATE ... SET` missing a `WHERE` clause |
| `migrate.not-null-no-default` | `error` | All | Detects `ALTER TABLE ... ADD COLUMN ... NOT NULL` without a `DEFAULT` |
| `migrate.non-concurrent-index` | `warn` | PostgreSQL | Detects `CREATE INDEX`, `DROP INDEX`, or `REINDEX` without `CONCURRENTLY` on existing tables |
| `migrate.concurrent-in-tx` | `error` | PostgreSQL | Detects `CONCURRENTLY` inside a `BEGIN`/`COMMIT` transaction block |
| `migrate.alter-column-type` | `warn` | All | Detects `ALTER COLUMN ... TYPE` / `MODIFY COLUMN` / `CHANGE COLUMN` table rewrites |
| `migrate.rename-in-place` | `warn` | All | Detects `RENAME TABLE` or `RENAME COLUMN` that breaks rolling deploys |
| `migrate.constraint-not-valid` | `warn` | PostgreSQL | Detects `CHECK`, `FOREIGN KEY`, or `SET NOT NULL` without `NOT VALID` |
| `migrate.volatile-default` | `warn` | PostgreSQL | Detects `ADD COLUMN ... DEFAULT` using volatile functions (`random()`, `gen_random_uuid()`, `clock_timestamp()`) |
| `migrate.missing-lock-timeout` | `warn` | PostgreSQL | Detects locking DDL without `SET lock_timeout` |
| `migrate.edited-committed-migration` | `error` | All | Detects modifications, renames, or deletions of committed migrations in git |
| `migrate.duplicate-version` | `error` | All | Detects duplicate numeric/timestamp version prefixes in a migration directory |
| `migrate.missing-down-migration` | `warn` | All | Detects `.up.sql` migrations missing a paired `.down.sql` file |

---

## Exit codes

- `0`: No blocking errors (and no warnings when `--strict` is set)
- `1`: One or more blocking findings detected
- `2`: Invalid CLI usage, config error, missing target path, or `init` file already exists

---

## Troubleshooting

- **MySQL or SQLite repo triggers PostgreSQL rules:** Set `"dialect": "mysql"` or `"dialect": "sqlite"` in `.migrate-guard.json`, or pass `--dialect sqlite`.
- **Migration runner sets `lock_timeout` globally:** Add `"migrate.missing-lock-timeout"` to `ignoreRules` in `.migrate-guard.json`.
- **Custom migration folder is not discovered automatically:** Add its path to `"migrationDirs"` in `.migrate-guard.json` or pass the folder directly (`migrate-guard scan sql/changes`).

---

## Development

```bash
cd tools/migrate-guard
npm install
npm run typecheck
npm test
```
