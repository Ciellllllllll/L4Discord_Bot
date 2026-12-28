import assert from "node:assert/strict";
import { test } from "node:test";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { createPgPool, quotePgIdent } from "./postgres.js";
import { dropPostgresUnusedEmptyTables, ensurePostgresMainSchema } from "./postgresMainSchema.js";

test("dropPostgresUnusedEmptyTables drops only empty unused tables and succeeds when run twice", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "postgresMainSchema.spec.ts");
  if (!connectionString) return;

  const schema = `main_schema_unused_tables_${process.pid}_${Date.now()}`;
  const adminPool = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, schema);
  try {
    await ensurePostgresMainSchema(pool);
    await pool.query(`
      INSERT INTO economy_accounts (guild_id, user_id, balance, xp) VALUES ('guild', 'user', 10, 2);
      INSERT INTO keyword_stats (guild_id, user_id, keyword_key, count) VALUES ('guild', 'user', 'key', 1);
    `);

    await dropPostgresUnusedEmptyTables(pool);
    await dropPostgresUnusedEmptyTables(pool);

    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = current_schema()
         AND table_name IN (
           'announcements', 'audit_log_cursors', 'economy_accounts', 'economy_ledger',
           'keyword_stats', 'todos', 'vc_panel_configs'
         )
       ORDER BY table_name`,
    );
    assert.deepEqual(tables.rows, [
      { table_name: "economy_accounts" },
      { table_name: "keyword_stats" },
    ]);

    const account = await adminPool.query<{ balance: string; xp: string }>(
      `SELECT balance::text, xp::text FROM ${quotePgIdent(schema)}.economy_accounts`,
    );
    assert.deepEqual(account.rows, [{ balance: "10", xp: "2" }]);
    const keyword = await adminPool.query<{ count: string }>(
      `SELECT count::text FROM ${quotePgIdent(schema)}.keyword_stats`,
    );
    assert.deepEqual(keyword.rows, [{ count: "1" }]);
  } finally {
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await adminPool.end();
  }
});
