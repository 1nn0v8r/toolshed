# Changelog

All notable changes to migrate-guard. Versions follow [Semantic Versioning](https://semver.org).

## 0.1.0 - 2026-12-09

First release.

- Added SQL statement tokenizer/splitter supporting dollar-quoted strings, nested block comments, and transaction state tracking.
- Added 13 zero-downtime, data-loss, timeout, sequence, and git history rules across PostgreSQL, MySQL, and SQLite.
- Added support for SQL migrations plus ORM migration files (Prisma, Drizzle, Knex, TypeORM, Alembic, Rails).
- Added `--staged`, `--changed`, `--diff <ref>`, `--dialect`, `--strict`, `--json`, `--md`, `--sarif`, `rules`, and `init`.
