// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { splitSqlStatements } from "../src/sql.js";
import { scanMigrationContent } from "../src/rules.js";
import { run } from "../src/main.js";

/**
 * Create a temporary directory, run `fn`, and clean up afterward.
 * @param {(dir: string) => Promise<void> | void} fn
 */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-guard-test-"));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Helper to invoke the CLI in memory.
 * @param {string[]} argv
 * @param {string} cwd
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function runCli(argv, cwd) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    cwd,
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

/**
 * Execute a git command synchronously in `cwd`.
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

describe("SQL tokenizer & statement splitter", () => {
  it("ignores comments and quoted literals while preserving line numbers", () => {
    const sql = [
      "-- DROP TABLE should not trigger",
      "/* nested /* DROP TABLE */ comment */",
      "INSERT INTO logs (msg) VALUES ('DROP TABLE users;');",
      "SELECT 1;",
    ].join("\n");

    const stmts = splitSqlStatements(sql);
    assert.equal(stmts.length, 2);
    assert.equal(stmts[0].line, 3);
    assert.ok(!stmts[0].masked.includes("DROP TABLE"));
    assert.equal(stmts[1].line, 4);
  });

  it("handles Postgres dollar-quoted blocks without splitting or leaking BEGIN", () => {
    const sql = [
      "DO $$",
      "BEGIN",
      "  RAISE NOTICE 'hello; world';",
      "END $$;",
      "CREATE INDEX CONCURRENTLY idx_users_email ON users (email);",
    ].join("\n");

    const stmts = splitSqlStatements(sql);
    assert.equal(stmts.length, 2);
    assert.equal(stmts[1].line, 5);
    assert.equal(stmts[1].inTransaction, false);
  });

  it("tracks explicit BEGIN / COMMIT transaction state", () => {
    const sql = [
      "BEGIN;",
      "CREATE INDEX CONCURRENTLY idx_a ON items (a);",
      "COMMIT;",
      "CREATE INDEX CONCURRENTLY idx_b ON items (b);",
    ].join("\n");

    const stmts = splitSqlStatements(sql);
    assert.equal(stmts.length, 4);
    assert.equal(stmts[1].inTransaction, true);
    assert.equal(stmts[3].inTransaction, false);
  });
});

describe("SQL migration safety rules", () => {
  const pgOpts = { dialect: /** @type {const} */ ("postgres"), ignoredRules: new Set() };

  it("detects destructive drops while exempting temp/same-file tables and .down.sql", () => {
    const bad = [
      "SET lock_timeout = '2s';",
      "DROP TABLE legacy_users;",
      "ALTER TABLE orders DROP COLUMN legacy_note;",
      "TRUNCATE TABLE audit_log;",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0002_drop.sql", bad, pgOpts);
    const ids = findings.map((f) => f.ruleId);
    assert.deepEqual(ids, [
      "migrate.destructive-drop",
      "migrate.destructive-drop",
      "migrate.destructive-drop",
    ]);

    // Same-file created staging table or TEMP table is safe
    const safeTemp = [
      "SET lock_timeout = '2s';",
      "CREATE TEMP TABLE tmp_backfill (id int);",
      "DROP TABLE tmp_backfill;",
      "CREATE TABLE staging_x (id int);",
      "DROP TABLE staging_x;",
    ].join("\n");
    assert.deepEqual(scanMigrationContent("migrations/0003_temp.sql", safeTemp, pgOpts), []);

    // .down.sql rollback files allow DROP TABLE / DROP COLUMN
    const downFindings = scanMigrationContent("migrations/0002_drop.down.sql", bad, pgOpts);
    assert.deepEqual(downFindings, []);
  });

  it("detects unbounded DELETE and UPDATE without WHERE", () => {
    const sql = [
      "DELETE FROM sessions;",
      "UPDATE users SET role = 'guest';",
      "DELETE FROM sessions WHERE expired_at < now();",
      "CREATE TABLE items (id int, org_id int REFERENCES orgs(id) ON DELETE CASCADE);",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0004_dml.sql", sql, pgOpts);
    assert.equal(findings.length, 2);
    assert.ok(findings.every((f) => f.ruleId === "migrate.unbounded-dml"));
    assert.equal(findings[0].line, 1);
    assert.equal(findings[1].line, 2);
  });

  it("detects ADD COLUMN NOT NULL without DEFAULT, but allows CREATE TABLE and defaults", () => {
    const sql = [
      "SET lock_timeout = '2s';",
      "CREATE TABLE fresh (id int NOT NULL);",
      "ALTER TABLE users ADD COLUMN org_id int NOT NULL;",
      "ALTER TABLE users ADD COLUMN status text NOT NULL DEFAULT 'active';",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0005_nn.sql", sql, pgOpts);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, "migrate.not-null-no-default");
    assert.equal(findings[0].line, 3);
  });

  it("checks CONCURRENTLY rules, transaction blocks, and new-table index exemption", () => {
    const bad = [
      "SET lock_timeout = '2s';",
      "CREATE INDEX idx_users_email ON users (email);",
      "BEGIN;",
      "CREATE INDEX CONCURRENTLY idx_orders_uid ON orders (user_id);",
      "COMMIT;",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0006_idx.sql", bad, pgOpts);
    assert.deepEqual(
      findings.map((f) => f.ruleId),
      ["migrate.non-concurrent-index", "migrate.concurrent-in-tx"],
    );

    // Index on a table created in the same migration does not block concurrent traffic
    const prismaInit = [
      'CREATE TABLE "users" ("id" TEXT NOT NULL);',
      'CREATE UNIQUE INDEX "users_id_key" ON "users"("id");',
    ].join("\n");
    assert.deepEqual(scanMigrationContent("prisma/migrations/20260101_init/migration.sql", prismaInit, pgOpts), []);

    // SQLite skips Postgres-only CONCURRENTLY and lock_timeout rules
    const sqliteFindings = scanMigrationContent("migrations/0006_idx.sql", bad, {
      dialect: "sqlite",
      ignoredRules: new Set(),
    });
    assert.deepEqual(sqliteFindings, []);
  });

  it("detects column type changes, in-place renames, volatile defaults, and unsafe constraints", () => {
    const sql = [
      "ALTER TABLE orders ALTER COLUMN total TYPE bigint;",
      "ALTER TABLE users RENAME COLUMN name TO full_name;",
      "ALTER TABLE users ADD COLUMN token uuid DEFAULT (gen_random_uuid());",
      "ALTER TABLE users ADD COLUMN created_at timestamptz DEFAULT now();",
      "ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id);",
      "ALTER TABLE orders ALTER COLUMN user_id SET NOT NULL;",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0007_alter.sql", sql, pgOpts);
    const ids = findings.map((f) => f.ruleId);
    assert.ok(ids.includes("migrate.alter-column-type"));
    assert.ok(ids.includes("migrate.rename-in-place"));
    assert.ok(ids.includes("migrate.volatile-default"));
    assert.ok(ids.includes("migrate.constraint-not-valid"));
    assert.ok(ids.includes("migrate.missing-lock-timeout"));
    // Stable DEFAULT now() must NOT trigger volatile-default
    assert.equal(ids.filter((id) => id === "migrate.volatile-default").length, 1);

    // Safe two-step NOT VALID + VALIDATE + CHECK IS NOT NULL pattern passes cleanly
    const safeSql = [
      "SET lock_timeout = '2s';",
      "ALTER TABLE orders ADD CONSTRAINT chk_uid CHECK (user_id IS NOT NULL) NOT VALID;",
      "ALTER TABLE orders VALIDATE CONSTRAINT chk_uid;",
      "ALTER TABLE orders ALTER COLUMN user_id SET NOT NULL;",
    ].join("\n");
    assert.deepEqual(scanMigrationContent("migrations/0008_safe.sql", safeSql, pgOpts), []);
  });

  it("honors inline and file-level suppressions", () => {
    const sql = [
      "SET lock_timeout = '2s';",
      "DROP TABLE old_cache; -- migrate-guard-ignore migrate.destructive-drop",
      "-- migrate-guard-ignore",
      "ALTER TABLE users RENAME COLUMN a TO b;",
    ].join("\n");
    assert.deepEqual(scanMigrationContent("migrations/0009_sup.sql", sql, pgOpts), []);

    const fileSup = "-- migrate-guard-ignore-file\nDROP TABLE everything;\n";
    assert.deepEqual(scanMigrationContent("migrations/0001_legacy.sql", fileSup, pgOpts), []);
  });
});

describe("ORM migration extraction & rollback awareness", () => {
  const pgOpts = { dialect: /** @type {const} */ ("postgres"), ignoredRules: new Set() };

  it("extracts SQL and ORM calls from JS/TS migrations while skipping down()", () => {
    const ts = [
      "export async function up(knex) {",
      "  await knex.raw('SET lock_timeout = \"2s\"');",
      "  await knex.schema.dropTable('temp_old');",
      "  await knex.raw(`DELETE FROM sessions`);",
      "}",
      "export async function down(knex) {",
      "  await knex.schema.dropTable('new_table');",
      "}",
    ].join("\n");

    const findings = scanMigrationContent("migrations/0010_knex.ts", ts, pgOpts);
    assert.deepEqual(
      findings.map((f) => [f.ruleId, f.line]),
      [
        ["migrate.destructive-drop", 3],
        ["migrate.unbounded-dml", 4],
      ],
    );
  });

  it("checks Python Alembic and Ruby Rails migrations while skipping downgrade/down", () => {
    const py = [
      "from alembic import op",
      "def upgrade():",
      "    op.create_index('ix_email', 'users', ['email'])",
      "    op.drop_column('users', 'legacy')",
      "def downgrade():",
      "    op.drop_table('users')",
    ].join("\n");

    const pyFindings = scanMigrationContent("alembic/versions/0011_rev.py", py, pgOpts);
    assert.deepEqual(
      pyFindings.map((f) => f.ruleId).sort(),
      ["migrate.destructive-drop", "migrate.non-concurrent-index"],
    );

    const rb = [
      "class CleanupUsers < ActiveRecord::Migration[7.1]",
      "  def up",
      "    add_index :users, :email",
      "    remove_column :users, :legacy",
      "  end",
      "  def down",
      "    drop_table :something",
      "  end",
      "end",
    ].join("\n");

    const rbFindings = scanMigrationContent("db/migrate/20261209_cleanup.rb", rb, pgOpts);
    assert.deepEqual(
      rbFindings.map((f) => f.ruleId).sort(),
      ["migrate.destructive-drop", "migrate.non-concurrent-index"],
    );
  });
});

describe("Repo scanning, sequence checks, git history, and CLI", () => {
  it("detects duplicate versions and missing .down.sql pairs", async () => {
    await withTempDir(async (dir) => {
      const migDir = path.join(dir, "migrations");
      fs.mkdirSync(migDir, { recursive: true });
      fs.writeFileSync(path.join(migDir, "0001_init.up.sql"), "CREATE TABLE a (id int);\n");
      fs.writeFileSync(path.join(migDir, "0001_init.down.sql"), "DROP TABLE a;\n");
      fs.writeFileSync(path.join(migDir, "0002_first.up.sql"), "CREATE TABLE b (id int);\n");
      fs.writeFileSync(path.join(migDir, "0002_second.up.sql"), "CREATE TABLE c (id int);\n");
      fs.writeFileSync(path.join(migDir, "0002_second.down.sql"), "DROP TABLE c;\n");

      const res = await runCli(["--json"], dir);
      assert.equal(res.code, 1);
      const report = JSON.parse(res.stdout);
      const ids = report.findings.map((/** @type {{ ruleId: string }} */ f) => f.ruleId);
      assert.ok(ids.includes("migrate.duplicate-version"));
      assert.ok(ids.includes("migrate.missing-down-migration"));
    });
  });

  it("detects modified committed migrations in --staged and --diff main", async () => {
    await withTempDir(async (dir) => {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "test@example.com"]);
      git(dir, ["config", "user.name", "Test User"]);

      const migDir = path.join(dir, "migrations");
      fs.mkdirSync(migDir, { recursive: true });
      const file = path.join(migDir, "0001_init.sql");
      fs.writeFileSync(file, "CREATE TABLE users (id int);\n", "utf8");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "init"]);

      git(dir, ["checkout", "-b", "feature/edit-old"]);
      fs.writeFileSync(file, "CREATE TABLE users (id int, email text);\n", "utf8");

      // Working tree / staged check catches modified committed migration
      git(dir, ["add", "."]);
      const staged = await runCli(["scan", "--staged", "--json"], dir);
      assert.equal(staged.code, 1);
      const stagedJson = JSON.parse(staged.stdout);
      assert.ok(
        stagedJson.findings.some(
          (/** @type {{ ruleId: string }} */ f) => f.ruleId === "migrate.edited-committed-migration",
        ),
      );

      // Committed diff vs main also catches it
      git(dir, ["commit", "-m", "oops edited old migration"]);
      const diffed = await runCli(["scan", "--diff", "main", "--json"], dir);
      assert.equal(diffed.code, 1);
      const diffJson = JSON.parse(diffed.stdout);
      assert.ok(
        diffJson.findings.some(
          (/** @type {{ ruleId: string }} */ f) => f.ruleId === "migrate.edited-committed-migration",
        ),
      );
    });
  });

  it("auto-detects sqlite dialect from prisma/schema.prisma and supports init, rules, md, sarif, strict", async () => {
    await withTempDir(async (dir) => {
      fs.mkdirSync(path.join(dir, "prisma", "migrations", "20261209_init"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "prisma", "schema.prisma"),
        'datasource db {\n  provider = "sqlite"\n}\n',
      );
      fs.writeFileSync(
        path.join(dir, "prisma", "migrations", "20261209_init", "migration.sql"),
        "CREATE INDEX idx_name ON users (name);\n",
      );

      const scanRes = await runCli(["--json"], dir);
      assert.equal(scanRes.code, 0);
      const json = JSON.parse(scanRes.stdout);
      assert.equal(json.dialect, "sqlite");
      assert.equal(json.findings.length, 0);

      // Force postgres dialect -> warning (exit 0 normally, exit 1 with --strict)
      const pgWarn = await runCli(["--dialect", "postgres", "--md"], dir);
      assert.equal(pgWarn.code, 0);
      assert.ok(pgWarn.stdout.includes("migrate.non-concurrent-index"));

      const pgStrict = await runCli(["--dialect", "postgres", "--strict", "--sarif"], dir);
      assert.equal(pgStrict.code, 1);
      const sarif = JSON.parse(pgStrict.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.ok(sarif.runs[0].results.length >= 1);

      // init & rules & help & error exit code 2
      const init1 = await runCli(["init"], dir);
      assert.equal(init1.code, 0);
      assert.ok(fs.existsSync(path.join(dir, ".migrate-guard.json")));

      const init2 = await runCli(["init"], dir);
      assert.equal(init2.code, 2);

      const initForce = await runCli(["init", "--force"], dir);
      assert.equal(initForce.code, 0);

      const rulesRes = await runCli(["rules"], dir);
      assert.equal(rulesRes.code, 0);
      assert.ok(rulesRes.stdout.includes("migrate.destructive-drop"));

      const helpRes = await runCli(["--help"], dir);
      assert.equal(helpRes.code, 0);
      assert.ok(helpRes.stdout.includes("migrate-guard"));

      const badFlag = await runCli(["--bogus"], dir);
      assert.equal(badFlag.code, 2);
    });
  });
});
