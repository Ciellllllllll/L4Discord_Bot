import assert from "node:assert/strict";
import { test } from "node:test";
import { Kysely, PostgresDialect } from "kysely";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import type { Database } from "../../core/db/types.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { incrementStampUsage, incrementStampUsages } from "./stampUsageStore.js";

async function readUsage(
  db: Kysely<Database>,
  guildId: string,
  userId: string,
  emojiId: string,
): Promise<{ emoji_name: string; count: string; updated_at: Date } | undefined> {
  const row = await db
    .selectFrom("stamp_usage")
    .select(["emoji_name", "count", "updated_at"])
    .where("guild_id", "=", guildId)
    .where("user_id", "=", userId)
    .where("emoji_id", "=", emojiId)
    .executeTakeFirst();
  if (!row) {
    return undefined;
  }
  return {
    emoji_name: row.emoji_name,
    count: String(row.count),
    updated_at: row.updated_at,
  };
}

test("stamp usage batch upsert works in PostgreSQL", async (t) => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "stampUsageStore.postgres.spec.ts",
  );
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL is not set");
    return;
  }

  const schemaName = `stamp_usage_store_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });

  try {
    await pool.query(`
      CREATE TABLE stamp_usage (
        guild_id text NOT NULL,
        user_id text NOT NULL,
        emoji_id text NOT NULL,
        emoji_name text NOT NULL,
        count bigint NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, user_id, emoji_id)
      )
    `);
    const ctx = { db };

    // 複数絵文字を1回の一括 upsert で作成し、名前の切り詰めと count を確認する
    await incrementStampUsages(ctx, "guild-batch", "user-1", [
      { id: "emoji-a", name: "alpha" },
      { id: "emoji-b", name: "beta", count: 3 },
      { id: "emoji-c", name: "x".repeat(200), count: 2 },
    ]);
    assert.equal((await readUsage(db, "guild-batch", "user-1", "emoji-a"))?.count, "1");
    assert.equal((await readUsage(db, "guild-batch", "user-1", "emoji-b"))?.count, "3");
    assert.equal(
      (await readUsage(db, "guild-batch", "user-1", "emoji-c"))?.emoji_name,
      "x".repeat(128),
    );

    // 既存行は count を加算し、emoji_name と updated_at を更新する
    await incrementStampUsage(
      ctx,
      "guild-existing",
      "user-1",
      { id: "emoji-a", name: "old-name" },
      1,
    );
    await pool.query(
      "UPDATE stamp_usage SET updated_at = '2020-01-01T00:00:00Z' " +
        "WHERE guild_id = 'guild-existing'",
    );
    await incrementStampUsages(ctx, "guild-existing", "user-1", [
      { id: "emoji-a", name: "new-name", count: 2 },
      { id: "emoji-d", name: "delta", count: 4 },
    ]);
    const updated = await readUsage(db, "guild-existing", "user-1", "emoji-a");
    assert.equal(updated?.count, "3");
    assert.equal(updated?.emoji_name, "new-name");
    assert.ok(updated!.updated_at.getTime() > Date.parse("2020-01-01T00:00:00Z"));
    assert.equal((await readUsage(db, "guild-existing", "user-1", "emoji-d"))?.count, "4");

    // 0件では何も書き込まない
    await incrementStampUsages(ctx, "guild-empty", "user-1", []);
    const emptyCount = await db
      .selectFrom("stamp_usage")
      .select((eb) => eb.fn.countAll<string>().as("total"))
      .where("guild_id", "=", "guild-empty")
      .executeTakeFirstOrThrow();
    assert.equal(emptyCount.total, "0");

    // 同じ絵文字が複数含まれていても1行にまとめて加算し、後勝ちの名前を使う
    await incrementStampUsages(ctx, "guild-duplicate", "user-1", [
      { id: "emoji-a", name: "first", count: 2 },
      { id: "emoji-a", name: "second", count: 3 },
      { id: "emoji-a", name: "third" },
    ]);
    const merged = await readUsage(db, "guild-duplicate", "user-1", "emoji-a");
    assert.equal(merged?.count, "6");
    assert.equal(merged?.emoji_name, "third");

    // DB エラーは握りつぶさず呼び出し元へ伝える
    await pool.query("DROP TABLE stamp_usage");
    await assert.rejects(
      incrementStampUsages(ctx, "guild-error", "user-1", [{ id: "emoji-a", name: "alpha" }]),
      /stamp_usage/,
    );
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await db.destroy();
  }
});
