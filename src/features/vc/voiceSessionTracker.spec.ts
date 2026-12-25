import assert from "node:assert/strict";
import { test } from "node:test";
import type { Client } from "discord.js";
import type { Pool } from "pg";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresVcTimeSchema } from "./vcTimeSchema.js";
import { reconcileVcTimeSessionsAtReadyPostgres } from "./voiceSessionTracker.js";

const GUILD_ID = "100000000000000001";
const OTHER_GUILD_ID = "999999999999999999";
const HOUR_MS = 60 * 60 * 1000;
const MAX_OPEN_SESSION_MS = 24 * HOUR_MS;
const MAX_OPEN_SESSION_SEC = 24 * 60 * 60;

type MemberFixture = {
  id: string;
  voice?: { channelId: string | null };
};

type RecordedQuery = {
  text: string;
  params: readonly unknown[] | undefined;
};

type SessionRecord = {
  id: string;
  guild_id: string;
  user_id: string;
  channel_id: string;
  started_at: string;
  ended_at: string | null;
  duration_sec: string | null;
};

function fakeClient(guildId: string, members: readonly MemberFixture[]): Client {
  const guild = {
    id: guildId,
    members: { cache: new Map(members.map((member) => [member.id, member])) },
  };
  return { guilds: { cache: new Map([[guildId, guild]]) } } as unknown as Client;
}

function fakePool(
  handler: (text: string, params: readonly unknown[] | undefined, index: number) => unknown,
): { pool: Pool; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const query = async (text: string, params?: readonly unknown[]) => {
    const index = queries.length;
    queries.push({ text, params });
    return handler(text, params, index);
  };
  return { pool: { query } as unknown as Pool, queries };
}

// 実 DB のテストごとに専用の schema を作り、終了時に削除する。
async function withPostgresSchema(
  name: string,
  run: (pool: Pool) => Promise<void>,
): Promise<void> {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "voiceSessionTracker.spec.ts",
  );
  if (!connectionString) {
    return;
  }
  const schema = `vc_session_tracker_${name}_${process.pid}_${Date.now()}`;
  const admin = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, schema);
  try {
    await ensurePostgresVcTimeSchema(pool);
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await admin.end();
  }
}

function countingPoolFor(pool: Pool, queries: string[]): Pool {
  const query = async (text: string, params?: readonly unknown[]) => {
    queries.push(text);
    return pool.query(text, params as never);
  };
  return { query } as unknown as Pool;
}

async function insertOpenSession(
  pool: Pool,
  row: { userId: string; startedAt: string; channelId?: string; guildId?: string },
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO sessions (guild_id, user_id, channel_id, started_at, ended_at, duration_sec)
     VALUES ($1, $2, $3, $4, NULL, NULL) RETURNING id`,
    [
      row.guildId ?? GUILD_ID,
      row.userId,
      row.channelId ?? "channel-old",
      row.startedAt,
    ],
  );
  return result.rows[0]!.id;
}

async function listSessions(pool: Pool): Promise<SessionRecord[]> {
  const result = await pool.query<SessionRecord>(
    `SELECT id, guild_id, user_id, channel_id, started_at, ended_at, duration_sec
     FROM sessions ORDER BY id`,
  );
  return result.rows;
}

function assertClosedAtCappedDuration(row: SessionRecord, startedAt: string): void {
  const expectedEnd = new Date(Date.parse(startedAt) + MAX_OPEN_SESSION_MS).toISOString();
  assert.equal(row.ended_at, expectedEnd);
  assert.equal(row.duration_sec, String(MAX_OPEN_SESSION_SEC));
}

function assertClosedAtReconcileTime(
  row: SessionRecord,
  startedAt: string,
  beforeIso: string,
  afterIso: string,
): void {
  assert.ok(row.ended_at !== null, "session should be closed");
  assert.ok(row.ended_at! >= beforeIso, `ended_at ${row.ended_at} should be >= ${beforeIso}`);
  assert.ok(row.ended_at! <= afterIso, `ended_at ${row.ended_at} should be <= ${afterIso}`);
  const rawDurationMs = Math.max(0, Date.parse(row.ended_at!) - Date.parse(startedAt));
  assert.equal(row.duration_sec, String(Math.floor(rawDurationMs / 1000)));
}

test("reconcile does nothing when the target guild is not cached", async () => {
  const { pool, queries } = fakePool(() => {
    throw new Error("query should not be called");
  });
  await reconcileVcTimeSessionsAtReadyPostgres(fakeClient("other-guild", []), pool, GUILD_ID);
  assert.equal(queries.length, 0);
});

test("reconcile propagates a database error from the initial select", async () => {
  const { pool, queries } = fakePool(() => {
    throw new Error("select failed");
  });
  const client = fakeClient(GUILD_ID, [{ id: "1", voice: { channelId: "c1" } }]);
  await assert.rejects(
    () => reconcileVcTimeSessionsAtReadyPostgres(client, pool, GUILD_ID),
    /select failed/,
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.text, /SELECT id, user_id, started_at FROM sessions/);
});

test("reconcile does not start new sessions when the batch update fails", async () => {
  const staleStart = new Date(Date.now() - 30 * HOUR_MS).toISOString();
  const { pool, queries } = fakePool((text) => {
    if (text.includes("SELECT")) {
      return {
        rows: [
          { id: "10", user_id: "900000000000000001", started_at: staleStart },
        ],
        rowCount: 1,
      };
    }
    if (text.includes("UPDATE")) {
      throw new Error("update failed");
    }
    return { rows: [], rowCount: 0 };
  });
  const client = fakeClient(GUILD_ID, [
    { id: "900000000000000001", voice: { channelId: "channel-new" } },
  ]);
  await assert.rejects(
    () => reconcileVcTimeSessionsAtReadyPostgres(client, pool, GUILD_ID),
    /update failed/,
  );
  assert.equal(queries.length, 2);
  assert.match(queries[1]!.text, /UPDATE sessions/);
});

test("reconcile splits starts into chunks of at most 1000 rows", async () => {
  const { pool, queries } = fakePool(() => ({ rows: [], rowCount: 0 }));
  const members = Array.from({ length: 2500 }, (_, index) => ({
    id: String(100000000000000000n + BigInt(index)),
    voice: { channelId: "channel-1" },
  }));
  await reconcileVcTimeSessionsAtReadyPostgres(fakeClient(GUILD_ID, members), pool, GUILD_ID);

  assert.equal(queries.length, 4);
  const inserts = queries.slice(1);
  const chunkSizes = inserts.map((query) => (query.params?.[2] as unknown[]).length);
  assert.deepEqual(chunkSizes, [1000, 1000, 500]);
  for (const insert of inserts) {
    assert.match(insert.text, /FROM unnest\(\$3::text\[\], \$4::text\[\]\)/);
    assert.equal(insert.params?.[0], GUILD_ID);
    assert.equal(
      (insert.params?.[3] as unknown[]).every((channelId) => channelId === "channel-1"),
      true,
    );
  }
  const startedAtValues = new Set(inserts.map((insert) => insert.params?.[1]));
  assert.equal(startedAtValues.size, 1);
});

test("reconcile reconciles mixed live and exited sessions with batched queries", async () => {
  await withPostgresSchema("mixed", async (pool) => {
    const seedNow = Date.now();
    const freshStart = new Date(seedNow - HOUR_MS).toISOString();
    const staleStart = new Date(seedNow - 30 * HOUR_MS).toISOString();
    const otherGuildUser = "500000000000000001";

    // 接続中: 継続 (fresh 1行)
    const freshRowId = await insertOpenSession(pool, {
      userId: "500000000000000002",
      startedAt: freshStart,
      channelId: "channel-kept",
    });
    // 接続中: 新規 (行なし) は seed しない
    // 接続中: stale 1行
    const staleRowId = await insertOpenSession(pool, {
      userId: "500000000000000003",
      startedAt: staleStart,
      channelId: "channel-stale-old",
    });
    // 接続中: 重複 2行 (fresh + stale)
    const duplicateFreshId = await insertOpenSession(pool, {
      userId: "500000000000000004",
      startedAt: freshStart,
      channelId: "channel-dup-1",
    });
    const duplicateStaleId = await insertOpenSession(pool, {
      userId: "500000000000000004",
      startedAt: staleStart,
      channelId: "channel-dup-2",
    });
    // 退出済み: fresh 1行
    const exitedFreshId = await insertOpenSession(pool, {
      userId: "500000000000000005",
      startedAt: freshStart,
    });
    // 退出済み: stale 1行
    const exitedStaleId = await insertOpenSession(pool, {
      userId: "500000000000000006",
      startedAt: staleStart,
    });
    // 退出済み: 重複 2行 (fresh + stale)
    const exitedDuplicateFreshId = await insertOpenSession(pool, {
      userId: "500000000000000007",
      startedAt: freshStart,
    });
    const exitedDuplicateStaleId = await insertOpenSession(pool, {
      userId: "500000000000000007",
      startedAt: staleStart,
    });
    // 別ギルドの open 行は触らない
    const otherGuildRowId = await insertOpenSession(pool, {
      guildId: OTHER_GUILD_ID,
      userId: otherGuildUser,
      startedAt: freshStart,
    });

    const members: MemberFixture[] = [
      { id: "500000000000000002", voice: { channelId: "channel-fresh-live" } },
      { id: "500000000000000010", voice: { channelId: "channel-new" } },
      { id: "500000000000000003", voice: { channelId: "channel-stale-new" } },
      { id: "500000000000000004", voice: { channelId: "channel-dup-new" } },
    ];
    const beforeIso = new Date().toISOString();
    const queries: string[] = [];
    await reconcileVcTimeSessionsAtReadyPostgres(
      fakeClient(GUILD_ID, members),
      countingPoolFor(pool, queries),
      GUILD_ID,
    );
    const afterIso = new Date().toISOString();

    // ギルド全体の SELECT 1回、UPDATE 1回、INSERT 1回だけで終わる
    assert.equal(queries.length, 3);
    assert.match(queries[0]!, /^\s*SELECT id, user_id, started_at FROM sessions/);
    assert.match(queries[1]!, /^\s*UPDATE sessions AS s/);
    assert.match(queries[2]!, /^\s*INSERT INTO sessions/);

    const rows = await listSessions(pool);
    const byId = new Map(rows.map((row) => [row.id, row]));

    // 継続中のメンバーの既存行はそのまま残る
    const kept = byId.get(freshRowId)!;
    assert.equal(kept.ended_at, null);
    assert.equal(kept.duration_sec, null);
    assert.equal(kept.channel_id, "channel-kept");
    assert.equal(kept.started_at, freshStart);
    assert.equal(rows.filter((row) => row.user_id === "500000000000000002").length, 1);

    // 新規接続のメンバーには open 行が1つ作られる
    const newRows = rows.filter((row) => row.user_id === "500000000000000010");
    assert.equal(newRows.length, 1);
    assert.equal(newRows[0]!.channel_id, "channel-new");
    assert.equal(newRows[0]!.ended_at, null);
    assert.equal(newRows[0]!.duration_sec, null);
    assert.ok(newRows[0]!.started_at >= beforeIso);
    assert.ok(newRows[0]!.started_at <= afterIso);

    // stale の1行は24時間で打ち切り、新しい open 行を作る
    const staleClosed = byId.get(staleRowId)!;
    assertClosedAtCappedDuration(staleClosed, staleStart);
    const staleRows = rows.filter((row) => row.user_id === "500000000000000003");
    assert.equal(staleRows.length, 2);
    const staleReopened = staleRows.find((row) => row.ended_at === null)!;
    assert.equal(staleReopened.channel_id, "channel-stale-new");

    // 重複2行は両方閉じてから新しい open 行を1つ作る
    const duplicateFreshClosed = byId.get(duplicateFreshId)!;
    assertClosedAtReconcileTime(duplicateFreshClosed, freshStart, beforeIso, afterIso);
    const duplicateStaleClosed = byId.get(duplicateStaleId)!;
    assertClosedAtCappedDuration(duplicateStaleClosed, staleStart);
    const duplicateRows = rows.filter((row) => row.user_id === "500000000000000004");
    assert.equal(duplicateRows.length, 3);
    assert.equal(duplicateRows.filter((row) => row.ended_at === null).length, 1);
    const duplicateReopened = duplicateRows.find((row) => row.ended_at === null)!;
    assert.equal(duplicateReopened.channel_id, "channel-dup-new");

    // 退出済みの fresh 行は現在時刻で閉じ、新しい行は作らない
    const exitedFresh = byId.get(exitedFreshId)!;
    assertClosedAtReconcileTime(exitedFresh, freshStart, beforeIso, afterIso);
    assert.equal(rows.filter((row) => row.user_id === "500000000000000005").length, 1);

    // 退出済みの stale 行は24時間で打ち切る
    const exitedStale = byId.get(exitedStaleId)!;
    assertClosedAtCappedDuration(exitedStale, staleStart);

    // 退出済みの重複2行も両方閉じる
    const exitedDuplicateFresh = byId.get(exitedDuplicateFreshId)!;
    assertClosedAtReconcileTime(exitedDuplicateFresh, freshStart, beforeIso, afterIso);
    const exitedDuplicateStale = byId.get(exitedDuplicateStaleId)!;
    assertClosedAtCappedDuration(exitedDuplicateStale, staleStart);
    assert.equal(rows.filter((row) => row.user_id === "500000000000000007").length, 2);

    // 別ギルドの行は変更しない
    const otherGuildRow = byId.get(otherGuildRowId)!;
    assert.equal(otherGuildRow.ended_at, null);
    assert.equal(otherGuildRow.duration_sec, null);

    // 接続中の4人はそれぞれ open 行をちょうど1行だけ持つ
    for (const member of members) {
      const openRows = rows.filter(
        (row) => row.guild_id === GUILD_ID && row.user_id === member.id && row.ended_at === null,
      );
      assert.equal(openRows.length, 1, `user ${member.id} should have one open session`);
    }
    assert.equal(rows.filter((row) => row.guild_id === GUILD_ID).length, 11);
  });
});

test("reconcile matches current behavior for boundary and malformed rows", async () => {
  await withPostgresSchema("edges", async (pool) => {
    const seedNow = Date.now();
    const almostStaleStart = new Date(seedNow - MAX_OPEN_SESSION_MS + 5 * 60_000).toISOString();
    const freshStart = new Date(seedNow - HOUR_MS).toISOString();

    // 24時間に届いていない open 行は閉じず、新しくも作らない
    const almostStaleRowId = await insertOpenSession(pool, {
      userId: "600000000000000001",
      startedAt: almostStaleStart,
    });
    // 重複行の片方が不正な started_at なら、ended_at は現在時刻・duration は 0 にする
    const invalidStartedRowId = await insertOpenSession(pool, {
      userId: "600000000000000002",
      startedAt: "not-a-date",
    });
    const duplicateFreshRowId = await insertOpenSession(pool, {
      userId: "600000000000000002",
      startedAt: freshStart,
    });
    // 退出済みで started_at が不正なら、現在時刻・duration 0 で閉じる
    const exitedInvalidStartedRowId = await insertOpenSession(pool, {
      userId: "600000000000000003",
      startedAt: "not-a-date",
    });
    // 数値でない user_id の行は従来どおり open のままする
    const nonNumericRowId = await insertOpenSession(pool, {
      userId: "not-a-number",
      startedAt: freshStart,
    });

    const members: MemberFixture[] = [
      { id: "600000000000000001", voice: { channelId: "channel-1" } },
      { id: "600000000000000002", voice: { channelId: "channel-2" } },
    ];
    const beforeIso = new Date().toISOString();
    const queries: string[] = [];
    await reconcileVcTimeSessionsAtReadyPostgres(
      fakeClient(GUILD_ID, members),
      countingPoolFor(pool, queries),
      GUILD_ID,
    );
    const afterIso = new Date().toISOString();

    // 閉じる行があるので SELECT + UPDATE + INSERT の3回
    assert.equal(queries.length, 3);
    const rows = await listSessions(pool);
    const byId = new Map(rows.map((row) => [row.id, row]));

    const almostStaleRow = byId.get(almostStaleRowId)!;
    assert.equal(almostStaleRow.ended_at, null);
    assert.equal(almostStaleRow.duration_sec, null);
    assert.equal(almostStaleRow.started_at, almostStaleStart);
    assert.equal(rows.filter((row) => row.user_id === "600000000000000001").length, 1);

    const invalidStartedRow = byId.get(invalidStartedRowId)!;
    assert.ok(invalidStartedRow.ended_at! >= beforeIso);
    assert.ok(invalidStartedRow.ended_at! <= afterIso);
    assert.equal(invalidStartedRow.duration_sec, "0");
    const duplicateFreshRow = byId.get(duplicateFreshRowId)!;
    assertClosedAtReconcileTime(duplicateFreshRow, freshStart, beforeIso, afterIso);
    const duplicateRows = rows.filter((row) => row.user_id === "600000000000000002");
    assert.equal(duplicateRows.length, 3);
    assert.equal(duplicateRows.filter((row) => row.ended_at === null).length, 1);

    const exitedInvalidStarted = byId.get(exitedInvalidStartedRowId)!;
    assert.ok(exitedInvalidStarted.ended_at! >= beforeIso);
    assert.ok(exitedInvalidStarted.ended_at! <= afterIso);
    assert.equal(exitedInvalidStarted.duration_sec, "0");
    assert.equal(rows.filter((row) => row.user_id === "600000000000000003").length, 1);

    const nonNumericRow = byId.get(nonNumericRowId)!;
    assert.equal(nonNumericRow.ended_at, null);
    assert.equal(nonNumericRow.duration_sec, null);
  });
});

test("reconcile with no live members and no open rows only runs one select", async () => {
  await withPostgresSchema("empty", async (pool) => {
    const queries: string[] = [];
    await reconcileVcTimeSessionsAtReadyPostgres(
      fakeClient(GUILD_ID, []),
      countingPoolFor(pool, queries),
      GUILD_ID,
    );
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /^\s*SELECT id, user_id, started_at FROM sessions/);
    assert.deepEqual(await listSessions(pool), []);
  });
});

test("reconcile batches more than 1000 updates and inserts into chunks", async () => {
  await withPostgresSchema("chunks", async (pool) => {
    const staleStart = new Date(Date.now() - 30 * HOUR_MS).toISOString();
    const exitedCount = 1100;
    const newMemberCount = 1200;
    const exitedUsers = Array.from(
      { length: exitedCount },
      (_, index) => String(200000000000000000n + BigInt(index)),
    );
    await pool.query(
      `INSERT INTO sessions (guild_id, user_id, channel_id, started_at, ended_at, duration_sec)
       SELECT $1::text, u.user_id, 'channel-exited', $2::text, NULL, NULL
       FROM unnest($3::text[]) AS u(user_id)`,
      [GUILD_ID, staleStart, exitedUsers],
    );
    const members: MemberFixture[] = Array.from({ length: newMemberCount }, (_, index) => ({
      id: String(300000000000000000n + BigInt(index)),
      voice: { channelId: `channel-${index % 3}` },
    }));

    const queries: string[] = [];
    await reconcileVcTimeSessionsAtReadyPostgres(
      fakeClient(GUILD_ID, members),
      countingPoolFor(pool, queries),
      GUILD_ID,
    );

    // SELECT 1回 + UPDATE 2回 (1000 + 100) + INSERT 2回 (1000 + 200)
    assert.equal(queries.length, 5);
    assert.match(queries[0]!, /^\s*SELECT id, user_id, started_at FROM sessions/);
    assert.match(queries[1]!, /^\s*UPDATE sessions AS s/);
    assert.match(queries[2]!, /^\s*UPDATE sessions AS s/);
    assert.match(queries[3]!, /^\s*INSERT INTO sessions/);
    assert.match(queries[4]!, /^\s*INSERT INTO sessions/);

    const summary = await pool.query<{
      open_count: string;
      closed_count: string;
      total_count: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE ended_at IS NULL)::text AS open_count,
        COUNT(*) FILTER (WHERE ended_at IS NOT NULL)::text AS closed_count,
        COUNT(*)::text AS total_count
      FROM sessions
    `);
    assert.deepEqual(summary.rows[0], {
      open_count: String(newMemberCount),
      closed_count: String(exitedCount),
      total_count: String(exitedCount + newMemberCount),
    });
    const durations = await pool.query<{ duration_sec: string; count: string }>(
      `SELECT duration_sec, COUNT(*)::text AS count
       FROM sessions WHERE ended_at IS NOT NULL GROUP BY duration_sec`,
    );
    assert.deepEqual(durations.rows, [
      { duration_sec: String(MAX_OPEN_SESSION_SEC), count: String(exitedCount) },
    ]);
  });
});

test("reconcile surfaces a PostgreSQL error when the sessions table is missing", async () => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "voiceSessionTracker.spec.ts",
  );
  if (!connectionString) {
    return;
  }
  const schema = `vc_session_tracker_missing_${process.pid}_${Date.now()}`;
  const admin = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, schema);
  try {
    await assert.rejects(
      () => reconcileVcTimeSessionsAtReadyPostgres(fakeClient(GUILD_ID, []), pool, GUILD_ID),
      /sessions/,
    );
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await admin.end();
  }
});
