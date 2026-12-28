import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type { Guild, Message } from "discord.js";
import type pino from "pino";
import { createPgPool } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { buildWrappedSummary } from "./wrappedAggregator.js";
import { loadArchetypeTelemetryValues } from "./wrappedArchetypeRepository.js";
import { recordMessageCreateTelemetry } from "./wrappedMessageCollector.js";
import {
  loadLegacyMessageRankCounts,
  loadLegacyMessageStats,
  loadLegacySenryuAndTimeoutCounts,
  type WrappedLegacyQueries,
} from "./wrappedLegacyMerge.js";
import {
  insertWrappedMessageStats,
  insertWrappedReactionEvent,
  markWrappedMessagesDeleted,
  updateWrappedMessageOnEdit,
} from "./wrappedRepository.js";
import { ensurePostgresWrappedSchema } from "./wrappedSchema.js";
import { WrappedSessionTracker } from "./wrappedSessionTracker.js";
import type { WrappedPgPool } from "./wrappedTransaction.js";
import type { MessageAnalysisResult, WrappedDeps } from "./wrappedTypes.js";

const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "wrapped.postgres.spec.ts")
  ?? getOptionalPostgresTestUrl("DATABASE_URL", "wrapped.postgres.spec.ts");

function makeAnalysis(overrides: Partial<MessageAnalysisResult> = {}): MessageAnalysisResult {
  return {
    charCount: 10,
    wordCount: 2,
    lineCount: 1,
    hiraganaCount: 5,
    katakanaCount: 0,
    kanjiCount: 2,
    asciiLetterCount: 0,
    digitCount: 0,
    symbolCount: 0,
    questionMarkCount: 0,
    exclamationMarkCount: 0,
    urlCount: 0,
    domains: [],
    attachmentCount: 0,
    attachmentBytes: 0,
    imageCount: 0,
    videoCount: 0,
    audioCount: 0,
    fileCount: 0,
    attachmentExtensions: [],
    stickerCount: 0,
    gifCount: 0,
    customEmojiCount: 0,
    unicodeEmojiCount: 0,
    emojis: [],
    mentionUserCount: 0,
    mentionRoleCount: 0,
    mentionEveryone: false,
    mentionedUserIds: [],
    hourJst: 12,
    weekdayJst: 1,
    monthJst: 6,
    dateJst: "2026-06-01",
    yearJst: 2026,
    isLateNight: false,
    tokens: ["テスト語"],
    ...overrides,
  };
}

function createStubLegacyQueries(overrides: Partial<WrappedLegacyQueries> = {}): WrappedLegacyQueries {
  return {
    queryLegacyMessageStatsRows: async () => [],
    queryLegacyMessageRankCountRows: async () => [],
    queryYearlyServerVoiceSecondsRows: async () => [],
    queryYearlyUserVoiceSessionRows: async () => [],
    queryTopUserStampUsageRows: async () => [],
    queryUserSenryuCountInRange: async () => "0",
    queryUserTimeoutIncidentCountInRange: async () => "0",
    ...overrides,
  };
}

function createEmptyGuildSettingsDb(): WrappedDeps["db"] {
  return {
    selectFrom: () => ({
      selectAll: () => ({
        where: () => ({
          executeTakeFirst: async () => undefined,
        }),
      }),
    }),
  } as unknown as WrappedDeps["db"];
}

function createTelemetryMessage(
  messageId: string,
  guildId: string,
  userId: string,
  channelId: string,
  content: string,
): Message {
  const createdAt = new Date("2026-06-01T03:00:00.000Z");
  return {
    id: messageId,
    guildId,
    author: { id: userId, bot: false },
    system: false,
    channelId,
    channel: {
      isThread: () => false,
      messages: { cache: new Map() },
    },
    content,
    type: 0,
    attachments: { values: () => [] },
    stickers: { size: 0 },
    mentions: { repliedUser: null, roles: { size: 0 }, everyone: false },
    reference: null,
    createdTimestamp: createdAt.getTime(),
    createdAt,
  } as unknown as Message;
}

function createFailingWrappedPool(
  pool: Awaited<ReturnType<typeof createPgPool>>,
  gate: { failSqlPart: string | null },
): WrappedPgPool {
  const checkFailure = (sql: string): void => {
    if (gate.failSqlPart !== null && sql.includes(gate.failSqlPart)) {
      throw new Error(`simulated failure: ${gate.failSqlPart}`);
    }
  };
  return {
    query: (sql: string, params?: unknown[]) => {
      checkFailure(sql);
      return pool.query(sql, params);
    },
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql: string, params?: unknown[]) => {
          checkFailure(sql);
          return client.query(sql, params);
        },
        release: () => client.release(),
      };
    },
  } as unknown as WrappedPgPool;
}

async function countMessageTelemetryRows(
  pool: Awaited<ReturnType<typeof createPgPool>>,
  messageId: string,
  guildId: string,
  userId: string,
): Promise<{ messages: string; counters: string; raw_events: string }> {
  const res = await pool.query<{ messages: string; counters: string; raw_events: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM wrapped_message_stats WHERE message_id = $1) AS messages,
       (SELECT COUNT(*)::text FROM wrapped_metric_counters WHERE guild_id = $2 AND user_id = $3) AS counters,
       (SELECT COUNT(*)::text FROM wrapped_raw_events WHERE message_id = $1) AS raw_events`,
    [messageId, guildId, userId],
  );
  return res.rows[0]!;
}

describe("wrapped PostgreSQL integration", { skip: !connectionString }, () => {
  it("merges legacy messages/VC, excludes deleted words, and deduplicates reactions", async () => {
    const schema = `wrapped_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);
    const fakeLog = { warn: () => undefined, info: () => undefined, debug: () => undefined } as unknown as pino.Logger;

    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await pool.query(`SET search_path TO "${schema}"`);

      // スキーマ冪等性（2回適用しても失敗しない）
      await ensurePostgresWrappedSchema(pool);
      await ensurePostgresWrappedSchema(pool);

      const guildId = "100000000000000001";
      const userId = "200000000000000001";
      const otherUserId = "200000000000000002";

      // 新規メッセージ2件（うち1件は削除）
      await insertWrappedMessageStats(pool, {
        messageId: "m-keep",
        guildId,
        userId,
        channelId: "300000000000000001",
        parentChannelId: null,
        isThread: false,
        messageType: "0",
        contentSnippet: "残る発言",
        replyToMessageId: null,
        replyToUserId: null,
        replyLatencySec: null,
        createdAt: new Date("2026-06-01T03:00:00.000Z"),
        analysis: makeAnalysis({ tokens: ["残る語"] }),
      });
      await insertWrappedMessageStats(pool, {
        messageId: "m-del",
        guildId,
        userId,
        channelId: "300000000000000001",
        parentChannelId: null,
        isThread: false,
        messageType: "0",
        contentSnippet: "消す発言",
        replyToMessageId: null,
        replyToUserId: null,
        replyLatencySec: null,
        createdAt: new Date("2026-06-02T03:00:00.000Z"),
        analysis: makeAnalysis({ tokens: ["消える語"] }),
      });
      await markWrappedMessagesDeleted(pool, ["m-del"]);
      // 削除後の編集は復活させない
      await updateWrappedMessageOnEdit(pool, {
        messageId: "m-del",
        charCount: 99,
        wordCount: 5,
        contentSnippet: "復活してはいけない",
        tokens: ["復活語"],
      });

      // 同じ絵文字のリアクション付け外し（重複除外されること）
      for (let i = 0; i < 3; i += 1) {
        await insertWrappedReactionEvent(pool, {
          guildId,
          year: 2026,
          userId,
          messageAuthorId: otherUserId,
          channelId: "300000000000000001",
          messageId: "m-other",
          emojiKey: "unicode:🔥",
          emojiName: "🔥",
          isCustom: false,
          action: "add",
          latencySec: 5,
          occurredAt: new Date(`2026-06-03T0${i}:00:00.000Z`),
        });
      }

      // 他機能テーブルの集計は注入されたクエリから受け取る
      const wrappedLegacyQueries = createStubLegacyQueries({
        queryLegacyMessageStatsRows: async () => [
          {
            channel_id: "300000000000000001",
            msg_count: "1",
            total_chars: "30",
            max_chars: "30",
            hour_jst: 2,
            month_jst: 1,
            weekday_jst: 0,
            date_jst: "2026-01-11",
          },
          {
            channel_id: "300000000000000001",
            msg_count: "1",
            total_chars: "5",
            max_chars: "5",
            hour_jst: 2,
            month_jst: 1,
            weekday_jst: 1,
            date_jst: "2026-01-12",
          },
        ],
        queryLegacyMessageRankCountRows: async () => [{ user_id: userId, cnt: "2" }],
        queryYearlyUserVoiceSessionRows: async () => [
          {
            channel_id: "400000000000000001",
            total_sec: "1200",
            max_sec: "1200",
            session_count: "1",
          },
        ],
      });

      const deps = {
        config: { GUILD_ID: guildId },
        mainPgPool: pool,
        messageLogPgPool: pool,
        vcTimePgPool: pool,
        wrappedLegacyQueries,
        log: fakeLog,
      } as unknown as WrappedDeps;

      const summary = await buildWrappedSummary(deps, {
        guildId,
        userId,
        displayName: "PGテスト",
        avatarUrl: null,
        year: 2026,
      });

      assert.equal(summary.totalMessages, 4); // 過去2 + 新規2
      assert.equal(summary.lateNightMessages, 2); // 過去深夜2件が正しく合算される
      assert.equal(summary.maxChars, 30); // 過去最長30文字が反映される
      assert.equal(summary.totalVoiceSeconds, 1200); // 年跨ぎVCの2026年分のみ
      assert.equal(summary.reactionsGiven, 1); // 3回の同一リアクションが1回に重複除外
      assert.deepEqual(summary.topWords.map((w) => w.key), ["残る語"]); // 削除・復活語は含まれない

      // 定期チェックポイントを2回実行＋最終フラッシュしても行が増えず合計秒数が一致すること（offline は保存しない）
      const tracker = new WrappedSessionTracker(pool, guildId, fakeLog);
      const fakeGuild = {
        voiceStates: {
          cache: new Map([
            [userId, { id: userId, channelId: "400000000000000001", member: { user: { bot: false } }, selfMute: false, selfDeaf: false, serverMute: false, serverDeaf: false, selfVideo: false, streaming: true, suppress: false }],
            [otherUserId, { id: otherUserId, channelId: "400000000000000001", member: { user: { bot: false } }, selfMute: false, selfDeaf: false, serverMute: false, serverDeaf: false, selfVideo: false, streaming: false, suppress: false }],
          ]),
        },
        presences: {
          cache: new Map([
            [userId, { userId, user: { bot: false }, status: "online", activities: [] }],
            ["999999999999999999", { userId: "999999999999999999", user: { bot: false }, status: "offline", activities: [] }],
          ]),
        },
      } as unknown as Guild;

      const t0 = new Date("2026-07-01T10:00:00.000Z");
      const t1 = new Date("2026-07-01T10:05:00.000Z");
      const t2 = new Date("2026-07-01T10:10:00.000Z");
      const t3 = new Date("2026-07-01T10:15:00.000Z");

      tracker.seedFromGuild(fakeGuild, t0);
      await tracker.checkpointOpenSessions(t1);
      await tracker.checkpointOpenSessions(t2);
      await tracker.flushAllOpenSessions(t3);

      const segRows = await pool.query<{ cnt: string; total_sec: string }>(
        "SELECT COUNT(*)::text AS cnt, SUM(duration_sec)::text AS total_sec FROM wrapped_voice_segments WHERE user_id = $1 AND segment_type = 'streaming'",
        [userId],
      );
      assert.equal(Number(segRows.rows[0]?.cnt), 1);
      assert.equal(Number(segRows.rows[0]?.total_sec), 900);

      const coRows = await pool.query<{ cnt: string; total_sec: string }>(
        "SELECT COUNT(*)::text AS cnt, SUM(duration_sec)::text AS total_sec FROM wrapped_voice_co_presence WHERE user_id = $1 AND partner_user_id = $2",
        [userId, otherUserId],
      );
      assert.equal(Number(coRows.rows[0]?.cnt), 1);
      assert.equal(Number(coRows.rows[0]?.total_sec), 900);

      const presRows = await pool.query<{ status_or_name: string; cnt: string; total_sec: string }>(
        "SELECT status_or_name, COUNT(*)::text AS cnt, SUM(duration_sec)::text AS total_sec FROM wrapped_presence_sessions GROUP BY status_or_name",
      );
      assert.equal(presRows.rows.length, 1);
      assert.equal(presRows.rows[0]?.status_or_name, "online");
      assert.equal(Number(presRows.rows[0]?.cnt), 1);
      assert.equal(Number(presRows.rows[0]?.total_sec), 900);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("loads archetype values for every member of the guild and year", async () => {
    const schema = `wrapped_type_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);

    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await pool.query(`SET search_path TO "${schema}"`);
      await ensurePostgresWrappedSchema(pool);

      // u1 は深夜20件を含む50件、u2 は比較対象に届かない49件（すべて深夜）
      await pool.query(`
        INSERT INTO wrapped_message_stats (message_id, guild_id, year, user_id, channel_id, is_late_night)
        SELECT 'a' || n, 'g-type', 2027, 'u1', 'c1', n <= 20 FROM generate_series(1, 50) AS n
        UNION ALL
        SELECT 'b' || n, 'g-type', 2027, 'u2', 'c1', true FROM generate_series(1, 49) AS n;

        INSERT INTO wrapped_voice_segments
          (guild_id, year, user_id, channel_id, segment_type, started_at, duration_sec)
        VALUES
          ('g-type', 2027, 'u1', 'v1', 'join', now(), 100),
          ('g-type', 2027, 'u1', 'v2', 'join', now(), 200),
          ('g-type', 2027, 'u1', 'v1', 'streaming', now(), 50),
          ('g-type', 2027, 'u1', 'v1', 'self_mute', now(), 999),
          ('g-type', 2026, 'u1', 'v1', 'join', now(), 999),
          ('other', 2027, 'u1', 'v1', 'join', now(), 999);

        INSERT INTO wrapped_reaction_events
          (guild_id, year, user_id, channel_id, message_id, emoji_key, emoji_name, action)
        VALUES
          ('g-type', 2027, 'u2', 'c1', 'm1', 'unicode:a', 'a', 'add'),
          ('g-type', 2027, 'u2', 'c1', 'm1', 'unicode:a', 'a', 'remove'),
          ('g-type', 2027, 'u2', 'c1', 'm1', 'unicode:a', 'a', 'add'),
          ('g-type', 2027, 'u2', 'c1', 'm2', 'unicode:a', 'a', 'add');

        INSERT INTO wrapped_presence_sessions
          (guild_id, year, user_id, session_kind, status_or_name, started_at, duration_sec)
        VALUES
          ('g-type', 2027, 'u2', 'activity_0', 'GameA', now(), 30),
          ('g-type', 2027, 'u2', 'activity_0', 'GameA', now(), 40),
          ('g-type', 2027, 'u2', 'activity_0', 'GameB', now(), 60),
          ('g-type', 2027, 'u2', 'activity_2', 'YouTube Music', now(), 999),
          ('g-type', 2027, 'u2', 'status', 'online', now(), 999),
          ('g-type', 2027, 'u2', 'spotify', 'Spotify', now(), 999);

        INSERT INTO wrapped_metric_counters (guild_id, year, user_id, metric_key, dimension_key, count)
        VALUES
          ('g-type', 2027, 'u1', 'cmd:name', 'q', 7),
          ('g-type', 2027, 'u1', 'cmd:name', 'afk', 99),
          ('g-type', 2027, 'u1', 'typing:abandoned', 'c1', 3),
          ('g-type', 2027, 'u1', 'typing:abandoned', 'c2', 4),
          ('g-type', 2027, 'u1', 'typing:started', 'c1', 30),
          ('g-type', 2027, 'u1', 'typing:started', 'c2', 40),
          ('g-type', 2027, 'u2', 'typing:abandoned', 'c1', 49),
          ('g-type', 2027, 'u2', 'typing:started', 'c1', 49),
          ('g-type', 2027, 'u3', 'typing:abandoned', 'c1', 5);
      `);

      const values = await loadArchetypeTelemetryValues(pool, "g-type", 2027);
      assert.deepEqual([...values.lateNightRatio], [["u1", 0.4]]);
      assert.deepEqual([...values.voiceSeconds], [["u1", 300]]);
      assert.deepEqual([...values.streamSeconds], [["u1", 50]]);
      assert.deepEqual([...values.reactionsGiven], [["u2", 2]]);
      assert.deepEqual([...values.topGameSeconds], [["u2", 70]]);
      assert.deepEqual([...values.aiQueryCount], [["u1", 7]]);
      assert.deepEqual([...values.typingAbandonedRatio], [["u1", 0.1]]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("picks the voice archetype from the same VC records as the displayed total", async () => {
    const schema = `wrapped_vc_type_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);

    try {
      await ensurePostgresWrappedSchema(pool);
      const voiceByUser = new Map<string, number>([
        ["top", 30 * 3600],
        ["second", 2 * 3600],
      ]);
      const wrappedLegacyQueries = createStubLegacyQueries({
        queryYearlyServerVoiceSecondsRows: async () => [
          { user_id: "top", total_sec: String(30 * 3600) },
          { user_id: "second", total_sec: String(2 * 3600) },
        ],
        queryYearlyUserVoiceSessionRows: async (_pool, { userId }) => {
          const sec = voiceByUser.get(userId);
          if (!sec) {
            return [];
          }
          return [{ channel_id: "v1", total_sec: String(sec), max_sec: String(sec), session_count: "1" }];
        },
      });
      const deps = {
        config: { GUILD_ID: "g-vc" },
        mainPgPool: pool,
        messageLogPgPool: pool,
        vcTimePgPool: pool,
        wrappedLegacyQueries,
        log: { warn: () => undefined },
      } as unknown as WrappedDeps;
      const summarize = (userId: string) =>
        buildWrappedSummary(deps, { guildId: "g-vc", userId, displayName: userId, avatarUrl: null, year: 2026 });

      const top = await summarize("top");
      assert.equal(top.totalVoiceSeconds, 30 * 3600);
      assert.equal(top.archetypeTitle, "VCの主");
      assert.equal((await summarize("second")).archetypeTitle, "バランス型レギュラー");
      assert.equal((await summarize("last-year")).archetypeTitle, "静かなる観測者");
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("folds injected legacy stats, rank counts, and senryu/timeout counts with warning fallback", async () => {
    const fakePool = {} as unknown as Awaited<ReturnType<typeof createPgPool>>;
    const warnedMessages: string[] = [];
    const fakeLog = {
      warn: (_meta: unknown, message: string) => {
        warnedMessages.push(message);
      },
    } as unknown as pino.Logger;

    const queries = createStubLegacyQueries({
      queryLegacyMessageStatsRows: async () => [
        {
          channel_id: "300000000000000001",
          msg_count: "2",
          total_chars: "8",
          max_chars: "5",
          hour_jst: 2,
          month_jst: 1,
          weekday_jst: 0,
          date_jst: "2026-01-11",
        },
      ],
      queryLegacyMessageRankCountRows: async () => [
        { user_id: "200000000000000001", cnt: "2" },
        { user_id: "200000000000000002", cnt: "1" },
      ],
      queryUserSenryuCountInRange: async () => {
        throw new Error("senryu failed");
      },
      queryUserTimeoutIncidentCountInRange: async () => "1",
    });

    const stats = await loadLegacyMessageStats({
      messageLogPgPool: fakePool,
      queries,
      log: fakeLog,
      guildId: "g-stub-fold",
      userId: "200000000000000001",
      year: 2026,
      startIso: "2025-12-31T15:00:00.000Z",
      cutoffIso: "2026-02-01T00:00:00.000Z",
    });
    assert.equal(stats.messagesMerged, 2);
    assert.equal(stats.charsMerged, 8);
    assert.equal(stats.maxChars, 5);
    assert.equal(stats.hourlyMessages[2], 2);

    const rankCounts = await loadLegacyMessageRankCounts({
      messageLogPgPool: fakePool,
      queries,
      log: fakeLog,
      guildId: "g-stub-fold",
      year: 2026,
      startIso: "2025-12-31T15:00:00.000Z",
      cutoffIso: "2026-02-01T00:00:00.000Z",
    });
    assert.deepEqual(
      [...rankCounts.entries()].sort(),
      [["200000000000000001", 2], ["200000000000000002", 1]],
    );

    const counts = await loadLegacySenryuAndTimeoutCounts({
      mainPgPool: fakePool,
      queries,
      log: fakeLog,
      guildId: "g-stub-fold",
      userId: "200000000000000001",
      year: 2026,
      startIso: "2025-12-31T15:00:00.000Z",
      endIso: "2026-12-31T15:00:00.000Z",
    });
    assert.deepEqual(counts, { senryuCount: 0, timeoutCount: 1 });
    assert.deepEqual(warnedMessages, ["wrapped senryu_records count skipped"]);
  });

  it("computes server rank, percentile, presence, buzz message, voice fallback, and stamp fallback via buildWrappedSummary", async () => {
    const schema = `wrapped_rank_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);
    const fakeLog = { warn: () => undefined, info: () => undefined, debug: () => undefined } as unknown as pino.Logger;

    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await pool.query(`SET search_path TO "${schema}"`);
      await ensurePostgresWrappedSchema(pool);

      const guildId = "g-rank";
      const targetUserId = "u-target";
      const topUserId = "u-top";
      const thirdUserId = "u-third";

      // 新規メッセージ: u-top 3件、u-target 2件（うち1件にバズ用リアクション）、u-third 1件
      await pool.query(`
        INSERT INTO wrapped_message_stats
          (message_id, guild_id, year, user_id, channel_id, char_count, reaction_received_count, content_snippet, created_at)
        VALUES
          ('top-1', 'g-rank', 2026, 'u-top', 'c1', 10, 0, 'top1', '2026-06-01T00:00:00.000Z'),
          ('top-2', 'g-rank', 2026, 'u-top', 'c1', 10, 0, 'top2', '2026-06-02T00:00:00.000Z'),
          ('top-3', 'g-rank', 2026, 'u-top', 'c1', 10, 0, 'top3', '2026-06-03T00:00:00.000Z'),
          ('tgt-1', 'g-rank', 2026, 'u-target', 'c1', 15, 7, '一番ウケた投稿', '2026-06-04T00:00:00.000Z'),
          ('tgt-2', 'g-rank', 2026, 'u-target', 'c1', 25, 2, '普通の投稿', '2026-06-05T00:00:00.000Z'),
          ('thd-1', 'g-rank', 2026, 'u-third', 'c1', 10, 0, 'thd1', '2026-06-06T00:00:00.000Z');

        INSERT INTO wrapped_voice_segments
          (guild_id, year, user_id, channel_id, segment_type, started_at, duration_sec)
        VALUES
          ('g-rank', 2026, 'u-target', 'vc-1', 'join', '2026-06-01T00:00:00.000Z', 600),
          ('g-rank', 2026, 'u-target', 'vc-2', 'join', '2026-06-02T00:00:00.000Z', 300),
          ('g-rank', 2026, 'u-target', 'vc-1', 'self_mute', '2026-06-01T00:00:00.000Z', 120);

        INSERT INTO wrapped_voice_co_presence
          (guild_id, year, user_id, partner_user_id, channel_id, started_at, duration_sec)
        VALUES
          ('g-rank', 2026, 'u-target', 'u-top', 'vc-1', '2026-06-01T00:00:00.000Z', 500),
          ('g-rank', 2026, 'u-target', 'u-third', 'vc-1', '2026-06-02T00:00:00.000Z', 200);

        INSERT INTO wrapped_presence_sessions
          (guild_id, year, user_id, session_kind, status_or_name, started_at, duration_sec)
        VALUES
          ('g-rank', 2026, 'u-target', 'status', 'online', '2026-06-01T00:00:00.000Z', 1000),
          ('g-rank', 2026, 'u-target', 'status', 'idle', '2026-06-01T01:00:00.000Z', 400),
          ('g-rank', 2026, 'u-target', 'status', 'dnd', '2026-06-01T02:00:00.000Z', 200),
          ('g-rank', 2026, 'u-target', 'activity_0', 'GameAlpha', '2026-06-01T00:00:00.000Z', 800),
          ('g-rank', 2026, 'u-target', 'activity_0', 'GameBeta', '2026-06-02T00:00:00.000Z', 300),
          ('g-rank', 2026, 'u-target', 'spotify', 'Spotify', '2026-06-02T00:00:00.000Z', 999);
      `);

      // 過去ログ合算後: u-top=5, u-target=4, u-third=1 → u-target は 3人中2位（上位67%）
      // emojiMap が空のため stamp_usage フォールバックが呼ばれることも検証する
      let stampFallbackCalls = 0;
      const wrappedLegacyQueries = createStubLegacyQueries({
        queryLegacyMessageStatsRows: async () => [
          {
            channel_id: "c1",
            msg_count: "2",
            total_chars: "60",
            max_chars: "40",
            hour_jst: 12,
            month_jst: 1,
            weekday_jst: 1,
            date_jst: "2026-01-10",
          },
        ],
        queryLegacyMessageRankCountRows: async () => [
          { user_id: topUserId, cnt: "2" },
          { user_id: targetUserId, cnt: "2" },
        ],
        queryTopUserStampUsageRows: async () => {
          stampFallbackCalls += 1;
          return [{ emoji_id: "111", emoji_name: "fallback_emoji", usage_count: "9" }];
        },
      });

      const deps = {
        config: { GUILD_ID: guildId },
        mainPgPool: pool,
        messageLogPgPool: pool,
        vcTimePgPool: pool,
        wrappedLegacyQueries,
        log: fakeLog,
      } as unknown as WrappedDeps;

      const summary = await buildWrappedSummary(deps, {
        guildId,
        userId: targetUserId,
        displayName: "順位テスト",
        avatarUrl: null,
        year: 2026,
      });

      assert.equal(summary.totalMessages, 4);
      assert.equal(summary.totalChars, 100);
      assert.equal(summary.avgChars, 25);
      assert.equal(summary.maxChars, 40);
      assert.equal(summary.serverRank, 2);
      assert.equal(summary.totalActiveMembers, 3);
      assert.equal(summary.topPercentile, 67);
      assert.equal(summary.buzzMessage?.messageId, "tgt-1");
      assert.equal(summary.buzzMessage?.reactionCount, 7);
      assert.equal(summary.buzzMessage?.snippet, "一番ウケた投稿");
      assert.equal(summary.totalVoiceSeconds, 900);
      assert.equal(summary.voiceSessionCount, 2);
      assert.equal(summary.longestVoiceSeconds, 600);
      assert.equal(summary.selfMuteSeconds, 120);
      assert.deepEqual(
        summary.topVoiceChannels.map((c) => [c.key, c.count]),
        [["vc-1", 600], ["vc-2", 300]],
      );
      assert.deepEqual(
        summary.topVoicePartners.map((p) => [p.key, p.count]),
        [[topUserId, 500], [thirdUserId, 200]],
      );
      assert.equal(summary.onlineSeconds, 1000);
      assert.equal(summary.idleSeconds, 400);
      assert.equal(summary.dndSeconds, 200);
      assert.deepEqual(
        summary.topGames.map((g) => [g.key, g.count]),
        [["GameAlpha", 800], ["GameBeta", 300]],
      );
      assert.equal(stampFallbackCalls, 1);
      assert.deepEqual(
        summary.topEmojis.map((e) => [e.key, e.count]),
        [["custom:111:fallback_emoji", 9]],
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("rolls back message telemetry writes when a counter update fails and records it once on retry", async () => {
    const schema = `wrapped_tx_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);

    try {
      await ensurePostgresWrappedSchema(pool);

      const guildId = "g-tx";
      const userId = "u-tx";
      const channelId = "c-tx";
      const content = "年度末の集計を確認するメッセージ";
      const gate: { failSqlPart: string | null } = { failSqlPart: "INSERT INTO wrapped_metric_counters" };
      const deps = {
        config: { GUILD_ID: guildId },
        db: createEmptyGuildSettingsDb(),
        mainPgPool: createFailingWrappedPool(pool, gate),
        log: { warn: () => undefined },
      } as unknown as WrappedDeps;
      const tracker = { clearTypingForMessage: () => undefined } as unknown as WrappedSessionTracker;
      const message = createTelemetryMessage("m-tx", guildId, userId, channelId, content);

      await assert.rejects(recordMessageCreateTelemetry(deps, tracker, message), /simulated failure/);
      assert.deepEqual(await countMessageTelemetryRows(pool, "m-tx", guildId, userId), {
        messages: "0",
        counters: "0",
        raw_events: "0",
      });

      gate.failSqlPart = null;
      await recordMessageCreateTelemetry(deps, tracker, message);
      // 再受信しても二重に数えない。
      await recordMessageCreateTelemetry(deps, tracker, message);

      assert.deepEqual(await countMessageTelemetryRows(pool, "m-tx", guildId, userId), {
        messages: "1",
        counters: "5",
        raw_events: "1",
      });
      const channelCounter = await pool.query<{ total_value: string }>(
        `SELECT total_value::text AS total_value
         FROM wrapped_metric_counters
         WHERE guild_id = $1 AND year = 2026 AND user_id = $2
           AND metric_key = 'msg:channel' AND dimension_key = $3`,
        [guildId, userId, channelId],
      );
      assert.equal(channelCounter.rows[0]?.total_value, String([...content].length));
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });

  it("rolls back the message row and counters when the raw event insert fails", async () => {
    const schema = `wrapped_tx_raw_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);

    try {
      await ensurePostgresWrappedSchema(pool);

      const guildId = "g-tx-raw";
      const userId = "u-tx-raw";
      const gate: { failSqlPart: string | null } = { failSqlPart: "INSERT INTO wrapped_raw_events" };
      const deps = {
        config: { GUILD_ID: guildId },
        db: createEmptyGuildSettingsDb(),
        mainPgPool: createFailingWrappedPool(pool, gate),
        log: { warn: () => undefined },
      } as unknown as WrappedDeps;
      const tracker = { clearTypingForMessage: () => undefined } as unknown as WrappedSessionTracker;
      const message = createTelemetryMessage("m-tx-raw", guildId, userId, "c-tx-raw", "再送の確認");

      await assert.rejects(recordMessageCreateTelemetry(deps, tracker, message), /simulated failure/);
      assert.deepEqual(await countMessageTelemetryRows(pool, "m-tx-raw", guildId, userId), {
        messages: "0",
        counters: "0",
        raw_events: "0",
      });

      gate.failSqlPart = null;
      await recordMessageCreateTelemetry(deps, tracker, message);
      assert.deepEqual(await countMessageTelemetryRows(pool, "m-tx-raw", guildId, userId), {
        messages: "1",
        counters: "5",
        raw_events: "1",
      });
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });
});
