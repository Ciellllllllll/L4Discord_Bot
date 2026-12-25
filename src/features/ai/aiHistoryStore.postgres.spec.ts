import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import type { AiHistoryDatabase } from "../../core/db/types.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresAiHistorySchema } from "./aiHistorySchema.js";
import { AiHistoryStore, shouldIncludeHistoryMeta, type AiHistoryMode } from "./aiHistoryStore.js";

test("AiHistoryStore persists jsonb meta, Date timestamps, since filtering, and user/assistant order in PostgreSQL", async (t) => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "aiHistoryStore.postgres.spec.ts",
  );
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL is not set");
    return;
  }

  const schemaName = `ai_history_store_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  const db = new Kysely<AiHistoryDatabase>({
    dialect: new PostgresDialect({ pool }),
  });

  try {
    await ensurePostgresAiHistorySchema(pool);
    const store = new AiHistoryStore(db);

    await store.appendPair("g1", "u1", "first question", "first answer", { provider: "openai" });
    const afterFirst = new Date(Date.now() + 5);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await store.appendPair("g1", "u1", "second question", "second answer", { provider: "deepseek" });
    await store.appendPair("g1", "u1", "r18 question", "r18 answer", { r18: true, provider: "local_llm" });

    assert.equal(await store.countSince("g1", "u1", null, "normal"), 4);
    assert.equal(await store.countSince("g1", "u1", afterFirst, "normal"), 2);
    assert.equal(await store.countSince("g1", "u1", null, "r18"), 2);

    const normalMessages = await store.loadMessages("g1", "u1", null, "normal", 10);
    assert.deepEqual(normalMessages, [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ]);

    const sinceMessages = await store.loadMessages("g1", "u1", afterFirst, "normal", 10);
    assert.deepEqual(sinceMessages, [
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ]);

    const optimizerWindow = await store.loadWindowForOptimizer("g1", "u1", null, 10);
    assert.deepEqual(
      optimizerWindow.map(({ role, content }) => ({ role, content })),
      [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ],
    );

    const optimizerWindowLimited = await store.loadWindowForOptimizer("g1", "u1", null, 3);
    assert.deepEqual(
      optimizerWindowLimited.map(({ role, content }) => ({ role, content })),
      [
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ],
    );

    // Legacy jsonb string-scalar meta rows (where SQL meta->'r18' is NULL) must still be excluded
    // without shortening the returned optimizer window below maxRows.
    const legacyBase = Date.now() + 50;
    const legacyMeta = JSON.stringify({ r18: true, provider: "local_llm" });
    await pool.query(
      `INSERT INTO ai_history (id, guild_id, user_id, role, content, meta, created_at)
       VALUES ($1, $2, $3, 'user', 'legacy r18 q', to_jsonb($4::text), $5),
              ($6, $2, $3, 'assistant', 'legacy r18 a', to_jsonb($4::text), $7)`,
      [
        randomUUID(),
        "g1",
        "u1",
        legacyMeta,
        new Date(legacyBase),
        randomUUID(),
        new Date(legacyBase + 1),
      ],
    );
    const optimizerWindowWithLegacy = await store.loadWindowForOptimizer("g1", "u1", null, 4);
    assert.deepEqual(
      optimizerWindowWithLegacy.map(({ role, content }) => ({ role, content })),
      [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ],
    );

    // 30 recent legacy r18 string-scalar meta rows (exceeding a single fetchLimit page)
    // must be paginated past so older normal rows are still returned.
    const bulkLegacyBase = Date.now() + 200;
    for (let i = 0; i < 15; i += 1) {
      await pool.query(
        `INSERT INTO ai_history (id, guild_id, user_id, role, content, meta, created_at)
         VALUES ($1, $2, $3, 'user', $4, to_jsonb($5::text), $6),
                ($7, $2, $3, 'assistant', $8, to_jsonb($5::text), $9)`,
        [
          randomUUID(),
          "g1",
          "u1",
          `bulk legacy r18 q ${i}`,
          legacyMeta,
          new Date(bulkLegacyBase + i * 2),
          randomUUID(),
          `bulk legacy r18 a ${i}`,
          new Date(bulkLegacyBase + i * 2 + 1),
        ],
      );
    }
    const optimizerWindowPast30Legacy = await store.loadWindowForOptimizer("g1", "u1", null, 4);
    assert.deepEqual(
      optimizerWindowPast30Legacy.map(({ role, content }) => ({ role, content })),
      [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ],
    );

    await store.clear("g1", "u1");
    assert.equal(await store.countSince("g1", "u1", null, "normal"), 0);

    // Microsecond-precision cursor test across page boundary:
    // For maxRows = 4, fetchLimit = 14. Place 14 legacy r18 rows on page 1 ending at .000500Z,
    // and 2 normal rows in the SAME millisecond (.000100Z and .000200Z) on page 2.
    await pool.query(
      `INSERT INTO ai_history (id, guild_id, user_id, role, content, meta, created_at)
       VALUES ($1, $2, $3, 'user', 'micro q', '{"provider":"openai"}'::jsonb, '2026-01-01T00:00:00.000100Z'::timestamptz),
              ($4, $2, $3, 'assistant', 'micro a', '{"provider":"openai"}'::jsonb, '2026-01-01T00:00:00.000200Z'::timestamptz)`,
      [randomUUID(), "g1", "u_micro", randomUUID()],
    );
    for (let i = 0; i < 14; i += 1) {
      const micro = String(500 + i * 10).padStart(6, "0");
      await pool.query(
        `INSERT INTO ai_history (id, guild_id, user_id, role, content, meta, created_at)
         VALUES ($1, $2, $3, 'user', $4, to_jsonb($5::text), $6::timestamptz)`,
        [
          randomUUID(),
          "g1",
          "u_micro",
          `micro legacy ${i}`,
          legacyMeta,
          `2026-01-01T00:00:00.${micro}Z`,
        ],
      );
    }
    const microWindow = await store.loadWindowForOptimizer("g1", "u_micro", null, 4);
    assert.deepEqual(
      microWindow.map(({ role, content }) => ({ role, content })),
      [
        { role: "user", content: "micro q" },
        { role: "assistant", content: "micro a" },
      ],
    );
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await db.destroy();
  }
});

// meta は JSONB のオブジェクト・文字列スカラー・スカラー値・SQL NULL を入れ分ける。
// metaIsSqlNull が true のときは SQL NULL を挿入し、それ以外は meta を JSON として保存する。
async function insertHistoryRow(
  pool: Pool,
  row: {
    id: string;
    guildId?: string;
    userId?: string;
    role: string;
    content: string;
    meta?: unknown;
    metaIsSqlNull?: boolean;
    createdAt: Date;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO ai_history (id, guild_id, user_id, role, content, meta, created_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::text IS NULL THEN NULL ELSE ($6::text)::jsonb END, $7)`,
    [
      row.id,
      row.guildId ?? "g1",
      row.userId ?? "u1",
      row.role,
      row.content,
      row.metaIsSqlNull ? null : JSON.stringify(row.meta),
      row.createdAt,
    ],
  );
}

// 現行ロジック（JS での meta フィルタと slice(-maxMessages)）と同じ結果を返す比較用の実装。
async function loadLegacyExpectedMessages(
  db: Kysely<AiHistoryDatabase>,
  guildId: string,
  userId: string,
  since: Date | null,
  mode: AiHistoryMode,
  maxMessages: number,
): Promise<{ role: string; content: string }[]> {
  let query = db
    .selectFrom("ai_history")
    .select(["role", "content", "meta"])
    .where("guild_id", "=", guildId)
    .where("user_id", "=", userId)
    .orderBy("created_at", "asc")
    .orderBy("role", "desc");
  if (since) {
    query = query.where("created_at", ">", since);
  }
  const rows = await query.execute();
  const out: { role: string; content: string }[] = [];
  for (const row of rows) {
    if (!shouldIncludeHistoryMeta(row.meta, mode)) continue;
    if (row.role === "user" || row.role === "assistant") {
      out.push({ role: row.role, content: row.content });
    }
  }
  return out.slice(-maxMessages);
}

test("AiHistoryStore loadMessages matches legacy JS filtering for legacy meta shapes, ties, and limits in PostgreSQL", async (t) => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "aiHistoryStore.postgres.spec.ts",
  );
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL is not set");
    return;
  }

  const schemaName = `ai_history_load_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  const db = new Kysely<AiHistoryDatabase>({
    dialect: new PostgresDialect({ pool }),
  });

  try {
    await ensurePostgresAiHistorySchema(pool);
    // SQL NULL の meta も旧ロジックと同じ扱いになることを確認するため、テスト用スキーマだけ制約を外す。
    await pool.query("ALTER TABLE ai_history ALTER COLUMN meta DROP NOT NULL");
    const store = new AiHistoryStore(db);

    const metaVariants: { name: string; meta?: unknown; metaIsSqlNull?: boolean }[] = [
      { name: "empty-object", meta: {} },
      { name: "normal", meta: { provider: "openai", model: "m" } },
      { name: "r18-true", meta: { r18: true } },
      { name: "r18-and-local", meta: { r18: true, provider: "local_llm" } },
      { name: "local-provider", meta: { provider: "local_llm" } },
      { name: "r18-false", meta: { r18: false } },
      { name: "r18-string-true", meta: { r18: "true" } },
      { name: "r18-number-one", meta: { r18: 1 } },
      { name: "r18-nested-object", meta: { r18: { value: true } } },
      { name: "provider-uppercase", meta: { provider: "LOCAL_LLM" } },
      { name: "provider-null", meta: { provider: null } },
      { name: "jsonb-null", meta: null },
      { name: "jsonb-false", meta: false },
      { name: "jsonb-true", meta: true },
      { name: "jsonb-zero", meta: 0 },
      { name: "jsonb-one", meta: 1 },
      { name: "jsonb-array", meta: [{ r18: true }, { provider: "local_llm" }] },
      { name: "jsonb-empty-string", meta: "" },
      { name: "sql-null", metaIsSqlNull: true },
      { name: "legacy-r18", meta: JSON.stringify({ r18: true }) },
      { name: "legacy-local", meta: JSON.stringify({ provider: "local_llm" }) },
      { name: "legacy-normal", meta: JSON.stringify({ provider: "deepseek" }) },
      { name: "legacy-empty-object", meta: "{}" },
      { name: "legacy-whitespace-r18", meta: '  {"r18": true}  ' },
      { name: "legacy-null", meta: "null" },
      { name: "legacy-false", meta: "false" },
      { name: "legacy-zero", meta: "0" },
      { name: "legacy-array", meta: '[{"r18":true}]' },
      { name: "legacy-string", meta: '"plain"' },
      { name: "legacy-double-encoded", meta: JSON.stringify('{"r18":true}') },
      { name: "legacy-whitespace", meta: "   " },
      { name: "legacy-invalid", meta: "not json" },
      { name: "legacy-brace-invalid", meta: '{"r18":true' },
      { name: "legacy-trailing", meta: '{"r18":true} trailing' },
    ];

    // 各 meta パターンを user/assistant/system の3ロールで用意し、時刻を1行ずつずらす。
    const baseTime = Date.parse("2026-02-01T00:00:00.000Z");
    let offset = 0;
    for (const [variantIndex, variant] of metaVariants.entries()) {
      for (const role of ["user", "assistant", "system"]) {
        offset += 1;
        await insertHistoryRow(pool, {
          id: `variant-${variantIndex}-${role}`,
          role,
          content: `${variant.name}:${role}`,
          meta: variant.meta,
          metaIsSqlNull: variant.metaIsSqlNull,
          createdAt: new Date(baseTime + offset),
        });
      }
    }

    // 同値 created_at では role 降順（user が assistant より前）で並ぶことを確認する。
    const tieTime = new Date(baseTime + offset + 10);
    await insertHistoryRow(pool, {
      id: "tie-a",
      role: "assistant",
      content: "tie:assistant",
      meta: {},
      createdAt: tieTime,
    });
    await insertHistoryRow(pool, {
      id: "tie-z",
      role: "user",
      content: "tie:user",
      meta: {},
      createdAt: tieTime,
    });

    // 別ユーザー・別ギルドの行が混ざらないことも確認する。
    await insertHistoryRow(pool, {
      id: "other-user",
      userId: "u2",
      role: "user",
      content: "other-user:user",
      meta: {},
      createdAt: new Date(baseTime + offset + 20),
    });
    await insertHistoryRow(pool, {
      id: "other-guild",
      guildId: "g2",
      role: "user",
      content: "other-guild:user",
      meta: {},
      createdAt: new Date(baseTime + offset + 21),
    });

    const modes: AiHistoryMode[] = ["normal", "r18", "optimizer"];
    const limits = [1, 2, 3, 5, 8, 24, 1000];
    const sinceValues = [null, new Date(baseTime + 30), new Date(baseTime + offset + 5)];
    for (const mode of modes) {
      for (const maxMessages of limits) {
        for (const since of sinceValues) {
          const expected = await loadLegacyExpectedMessages(db, "g1", "u1", since, mode, maxMessages);
          const actual = await store.loadMessages("g1", "u1", since, mode, maxMessages);
          assert.deepEqual(
            actual,
            expected,
            `mode=${mode} maxMessages=${maxMessages} since=${since?.toISOString() ?? "null"}`,
          );
        }
      }
    }

    // 同値 created_at の user/assistant では、末尾1件に assistant が選ばれる。
    const tiedLatest = await store.loadMessages("g1", "u1", null, "normal", 1);
    assert.deepEqual(tiedLatest, [{ role: "assistant", content: "tie:assistant" }]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await db.destroy();
  }
});

test("AiHistoryStore deleteRanges deletes only the requested index ranges and keeps id order on timestamp ties", async (t) => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "aiHistoryStore.postgres.spec.ts",
  );
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL is not set");
    return;
  }

  const schemaName = `ai_history_delete_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  const db = new Kysely<AiHistoryDatabase>({
    dialect: new PostgresDialect({ pool }),
  });

  try {
    await ensurePostgresAiHistorySchema(pool);
    const store = new AiHistoryStore(db);
    const baseTime = Date.parse("2026-02-02T00:00:00.000Z");

    // 1ケースごとに別ユーザーへ行を入れ、現行ロジックのインデックス→ID解決と同じ結果になるか比べる。
    const cases: { name: string; ranges: { start: number; end: number }[] }[] = [
      { name: "empty-ranges", ranges: [] },
      { name: "out-of-range", ranges: [{ start: -3, end: 1 }, { start: 4, end: 99 }] },
      { name: "overlapping", ranges: [{ start: 0, end: 3 }, { start: 2, end: 5 }] },
      { name: "reversed-range", ranges: [{ start: 3, end: 1 }] },
    ];

    for (const [caseIndex, testCase] of cases.entries()) {
      const userId = `delete-${caseIndex}`;
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const id = `${userId}-row-${i}`;
        ids.push(id);
        await insertHistoryRow(pool, {
          id,
          userId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `${testCase.name}:${i}:${"x".repeat(100)}`,
          meta: { provider: "openai" },
          createdAt: new Date(baseTime + caseIndex * 1000 + i),
        });
      }

      // 現行ロジックと同じ手順で削除対象 ID を求める。
      const deleteIndexes = new Set<number>();
      for (const range of testCase.ranges) {
        for (let i = range.start; i <= range.end; i += 1) {
          deleteIndexes.add(i);
        }
      }
      const expectedDeletedIds = [
        ...new Set(
          [...deleteIndexes].filter((i) => i >= 0 && i < ids.length).map((i) => ids[i]!),
        ),
      ];
      const removed = await store.deleteRanges("g1", userId, testCase.ranges);
      assert.equal(removed, expectedDeletedIds.length, testCase.name);
      const remaining = await store.loadUserRows("g1", userId);
      assert.deepEqual(
        remaining.map((row) => row.id),
        ids.filter((id) => !expectedDeletedIds.includes(id)),
        testCase.name,
      );
    }

    // 存在しないユーザーでは0件を返す。
    assert.equal(await store.deleteRanges("g1", "missing-user", [{ start: 0, end: 0 }]), 0);

    // 同値 created_at では loadUserRows と同じく id 昇順で並ぶ。表示順と削除位置がずれないことを確認する。
    const tieTime = new Date(baseTime + 5000);
    await insertHistoryRow(pool, {
      id: "tie-b",
      userId: "delete-tie",
      role: "user",
      content: "tie-b",
      meta: {},
      createdAt: tieTime,
    });
    await insertHistoryRow(pool, {
      id: "tie-a",
      userId: "delete-tie",
      role: "assistant",
      content: "tie-a",
      meta: {},
      createdAt: tieTime,
    });
    await insertHistoryRow(pool, {
      id: "later-row",
      userId: "delete-tie",
      role: "user",
      content: "later-row",
      meta: {},
      createdAt: new Date(baseTime + 5001),
    });

    const orderedRows = await store.loadUserRows("g1", "delete-tie");
    assert.deepEqual(orderedRows.map((row) => row.id), ["tie-a", "tie-b", "later-row"]);
    assert.equal(await store.deleteRanges("g1", "delete-tie", [{ start: 0, end: 0 }]), 1);
    const remainingTieRows = await store.loadUserRows("g1", "delete-tie");
    assert.deepEqual(remainingTieRows.map((row) => row.id), ["tie-b", "later-row"]);

    // 他ユーザーの行が削除されないことも確認する。
    const otherRows = await store.loadUserRows("g1", "delete-0");
    assert.equal(otherRows.length, 6);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await db.destroy();
  }
});
