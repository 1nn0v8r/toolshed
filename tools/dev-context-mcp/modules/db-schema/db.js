// @ts-check
import { connectPostgres } from "./postgres.js";

/**
 * @typedef {{
 *   kind: "postgres" | "mysql",
 *   schema: string,
 *   runReadOnly: (sql: string, opts?: { params?: unknown[], maxRows?: number, timeoutMs?: number, origins?: boolean }) => Promise<{ columns: string[], rows: unknown[][], truncated: boolean, origins?: (string | null)[] }>,
 *   quoteIdent: (name: string) => string,
 *   listTables: () => Promise<{ name: string, kind: string, estRows: number | null, comment: string | null }[]>,
 *   foreignKeys: () => Promise<import("./format.js").ForeignKey[]>,
 *   describeTable: (name: string) => Promise<import("./format.js").TableDescription>,
 *   connectionInfo: () => Promise<{ kind: string, version: string, database: string, schema: string, readOnly: boolean }>,
 *   close: () => Promise<void>,
 * }} Database
 */

/**
 * Open a lazily connecting, read-only database handle. Every query made through
 * it (including internal catalog queries) runs inside a READ ONLY transaction
 * that is always rolled back.
 * @param {import("./config.js").Config} config
 * @returns {Database}
 */
export function createDatabase(config) {
  return config.kind === "postgres" ? connectPostgres(config) : lazyMysql(config);
}

/**
 * MySQL handle that loads the mysql2 driver on first use. mysql2 and its
 * encoding tables are large, so loading them only when a MySQL database is
 * actually queried keeps server startup (and the bundled plugin) small.
 * @param {import("./config.js").Config} config
 * @returns {Database}
 */
function lazyMysql(config) {
  /** @type {Promise<Database> | null} */
  let real = null;
  const get = () => (real ??= import("./mysql.js").then((m) => m.connectMysql(config)));
  return {
    kind: "mysql",
    schema: "",
    quoteIdent: (name) => "`" + name.replace(/`/g, "``") + "`",
    runReadOnly: async (sql, opts) => (await get()).runReadOnly(sql, opts),
    listTables: async () => (await get()).listTables(),
    foreignKeys: async () => (await get()).foreignKeys(),
    describeTable: async (name) => (await get()).describeTable(name),
    connectionInfo: async () => (await get()).connectionInfo(),
    close: async () => {
      if (real) await (await real).close();
    },
  };
}
