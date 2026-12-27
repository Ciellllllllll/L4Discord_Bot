import type pino from "pino";
import type { PgQueryable } from "../../core/db/postgres.js";
import { TtlStore } from "../../core/ttlStore.js";

const RANK_CACHE_TTL_MS = 2 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const legacyRankCache = new TtlStore<Map<string, number>>(RANK_CACHE_TTL_MS);
const inFlightLegacyRankLoads = new Map<string, Promise<Map<string, number>>>();

function toNum(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toUtcDateText(iso: string, offsetDays: number): string {
  const timeMs = Date.parse(iso) + offsetDays * ONE_DAY_MS;
  return new Date(timeMs).toISOString().slice(0, 10);
}

// created_at が空の旧行は time、値がある行は created_at を使い、それぞれの列のインデックスが
// 効くよう UNION ALL で分ける。オフセット付きの時刻表記でも取りこぼさないよう text の日付範囲は
// 前後 1 日以上を広げ、timestamptz 比較で従来と同じ判定に絞る。
function getLegacyTimeTextBounds(
  startIso: string,
  cutoffIso: string,
): { lowerDate: string; upperDate: string } {
  return {
    lowerDate: toUtcDateText(startIso, -1),
    upperDate: toUtcDateText(cutoffIso, 2),
  };
}

export type LegacyMessageMergeResult = {
  messagesMerged: number;
  charsMerged: number;
  maxChars: number;
  channelCounts: Map<string, number>;
  dailyMessages: Map<string, number>;
  hourlyMessages: number[];
  monthlyMessages: number[];
  weekdayCounts: number[];
};

// 既存 message_logs から新テレメトリ導入前の過去分を重複なく合算する（log_type = 'normal'）。
// guild_id / user_id は環境により text と bigint の両方があるため、パラメーターに型を付けず列の型へ合わせる。
export async function loadLegacyMessageStats(params: {
  messageLogPgPool: PgQueryable;
  log: pino.Logger;
  guildId: string;
  userId: string;
  year: number;
  startIso: string;
  cutoffIso: string;
}): Promise<LegacyMessageMergeResult> {
  const result: LegacyMessageMergeResult = {
    messagesMerged: 0,
    charsMerged: 0,
    maxChars: 0,
    channelCounts: new Map<string, number>(),
    dailyMessages: new Map<string, number>(),
    hourlyMessages: new Array<number>(24).fill(0),
    monthlyMessages: new Array<number>(12).fill(0),
    weekdayCounts: new Array<number>(7).fill(0),
  };

  if (params.cutoffIso <= params.startIso) {
    return result;
  }

  try {
    const { lowerDate, upperDate } = getLegacyTimeTextBounds(params.startIso, params.cutoffIso);
    const legacyRows = await params.messageLogPgPool.query<{
      channel_id: string;
      msg_count: string;
      total_chars: string;
      max_chars: string;
      hour_jst: number;
      month_jst: number;
      weekday_jst: number;
      date_jst: string;
    }>(
      `
        SELECT
          channel_id::text AS channel_id,
          COUNT(*)::text AS msg_count,
          COALESCE(SUM(CHAR_LENGTH(COALESCE(content, ''))), 0)::text AS total_chars,
          COALESCE(MAX(CHAR_LENGTH(COALESCE(content, ''))), 0)::text AS max_chars,
          EXTRACT(HOUR FROM (event_time AT TIME ZONE 'Asia/Tokyo'))::int AS hour_jst,
          EXTRACT(MONTH FROM (event_time AT TIME ZONE 'Asia/Tokyo'))::int AS month_jst,
          EXTRACT(DOW FROM (event_time AT TIME ZONE 'Asia/Tokyo'))::int AS weekday_jst,
          TO_CHAR((event_time AT TIME ZONE 'Asia/Tokyo'), 'YYYY-MM-DD') AS date_jst
        FROM (
          SELECT channel_id, content, time::timestamptz AS event_time
          FROM message_logs
          WHERE guild_id = $1
            AND user_id = $2
            AND log_type = 'normal'
            AND (created_at IS NULL OR created_at = '')
            AND time >= $5
            AND time < $6
            AND time::timestamptz >= $3::timestamptz
            AND time::timestamptz < $4::timestamptz
          UNION ALL
          SELECT channel_id, content, created_at::timestamptz AS event_time
          FROM message_logs
          WHERE guild_id = $1
            AND user_id = $2
            AND log_type = 'normal'
            AND created_at IS NOT NULL
            AND created_at <> ''
            AND created_at >= $5
            AND created_at < $6
            AND created_at::timestamptz >= $3::timestamptz
            AND created_at::timestamptz < $4::timestamptz
        ) AS legacy
        GROUP BY 1, 5, 6, 7, 8
      `,
      [params.guildId, params.userId, params.startIso, params.cutoffIso, lowerDate, upperDate],
    );

    for (const row of legacyRows.rows) {
      const count = toNum(row.msg_count);
      result.messagesMerged += count;
      result.charsMerged += toNum(row.total_chars);
      result.maxChars = Math.max(result.maxChars, toNum(row.max_chars));
      result.channelCounts.set(row.channel_id, (result.channelCounts.get(row.channel_id) ?? 0) + count);
      if (row.date_jst) {
        result.dailyMessages.set(row.date_jst, (result.dailyMessages.get(row.date_jst) ?? 0) + count);
      }
      if (row.hour_jst >= 0 && row.hour_jst < 24) {
        result.hourlyMessages[row.hour_jst]! += count;
      }
      if (row.month_jst >= 1 && row.month_jst <= 12) {
        result.monthlyMessages[row.month_jst - 1]! += count;
      }
      if (row.weekday_jst >= 0 && row.weekday_jst < 7) {
        result.weekdayCounts[row.weekday_jst]! += count;
      }
    }
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped legacy message_logs merge skipped",
    );
  }

  return result;
}

// 既存 message_logs の導入前ユーザー別発言数をギルド＋年でキャッシュ＆同時実行共有して取得する。
export async function loadLegacyMessageRankCounts(params: {
  messageLogPgPool: PgQueryable;
  log: pino.Logger;
  guildId: string;
  year: number;
  startIso: string;
  cutoffIso: string;
}): Promise<Map<string, number>> {
  if (params.cutoffIso <= params.startIso) {
    return new Map<string, number>();
  }

  const cacheKey = `${params.guildId}:${params.year}:${params.cutoffIso}`;
  const cached = legacyRankCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const existingLoad = inFlightLegacyRankLoads.get(cacheKey);
  if (existingLoad) {
    return existingLoad;
  }

  const loadPromise = (async () => {
    const counts = new Map<string, number>();
    try {
      const { lowerDate, upperDate } = getLegacyTimeTextBounds(params.startIso, params.cutoffIso);
      const rows = await params.messageLogPgPool.query<{ user_id: string; cnt: string }>(
        `
          SELECT user_id::text AS user_id, SUM(cnt)::text AS cnt
          FROM (
            SELECT user_id, COUNT(*) AS cnt
            FROM message_logs
            WHERE guild_id = $1
              AND user_id IS NOT NULL
              AND log_type = 'normal'
              AND (created_at IS NULL OR created_at = '')
              AND time >= $4
              AND time < $5
              AND time::timestamptz >= $2::timestamptz
              AND time::timestamptz < $3::timestamptz
            GROUP BY user_id
            UNION ALL
            SELECT user_id, COUNT(*) AS cnt
            FROM message_logs
            WHERE guild_id = $1
              AND user_id IS NOT NULL
              AND log_type = 'normal'
              AND created_at IS NOT NULL
              AND created_at <> ''
              AND created_at >= $4
              AND created_at < $5
              AND created_at::timestamptz >= $2::timestamptz
              AND created_at::timestamptz < $3::timestamptz
            GROUP BY user_id
          ) AS legacy
          GROUP BY user_id
        `,
        [params.guildId, params.startIso, params.cutoffIso, lowerDate, upperDate],
      );
      for (const row of rows.rows) {
        if (row.user_id) {
          counts.set(row.user_id, toNum(row.cnt));
        }
      }
      legacyRankCache.set(cacheKey, counts);
    } catch (err) {
      params.log.warn(
        { err, guildId: params.guildId, year: params.year },
        "wrapped legacy message rank merge skipped",
      );
    } finally {
      inFlightLegacyRankLoads.delete(cacheKey);
    }
    return counts;
  })();

  inFlightLegacyRankLoads.set(cacheKey, loadPromise);
  return loadPromise;
}

export type YearlyVoiceSessionsResult = {
  totalSeconds: number;
  sessionCount: number;
  maxSessionSec: number;
  channelSeconds: Map<string, number>;
};

// VC sessions から、対象年に重なる秒数（overlap_sec）をセッションごとに求める SQL の前半部分。
// 個人の合計と全員の比較で同じ計算を使う。$1 はギルド、$2 と $3 は対象年の開始と終了。
const YEARLY_VOICE_SESSIONS_CTE = `
        WITH normalized AS (
          SELECT
            user_id,
            channel_id,
            started_at::timestamptz AS s_at,
            COALESCE(
              NULLIF(ended_at, '')::timestamptz,
              LEAST(CURRENT_TIMESTAMP, started_at::timestamptz + INTERVAL '24 hours')
            ) AS e_at
          FROM sessions
          WHERE guild_id = $1
        ),
        clipped AS (
          SELECT
            user_id,
            channel_id,
            GREATEST(
              0,
              EXTRACT(EPOCH FROM (
                LEAST(e_at, $3::timestamptz) - GREATEST(s_at, $2::timestamptz)
              ))
            )::bigint AS overlap_sec
          FROM normalized
          WHERE s_at < $3::timestamptz
            AND e_at > $2::timestamptz
        )
`;

// タイプ診断で比べるため、全メンバーの年間 VC 秒数を読み込む。記録が無い人は含めない。
export async function loadServerVoiceSeconds(params: {
  vcTimePgPool: PgQueryable;
  log: pino.Logger;
  guildId: string;
  year: number;
  startIso: string;
  endIso: string;
}): Promise<Map<string, number>> {
  try {
    const rows = await params.vcTimePgPool.query<{ user_id: string; total_sec: string }>(
      `
        ${YEARLY_VOICE_SESSIONS_CTE}
        SELECT user_id::text AS user_id, SUM(overlap_sec)::text AS total_sec
        FROM clipped
        GROUP BY user_id
        HAVING SUM(overlap_sec) > 0
      `,
      [params.guildId, params.startIso, params.endIso],
    );
    return new Map(rows.rows.map((row) => [row.user_id, toNum(row.total_sec)]));
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, year: params.year },
      "wrapped server vc sessions aggregation skipped",
    );
    return new Map<string, number>();
  }
}

// 継続記録される VC sessions から対象年の重複時間のみを正確に算出する（二重計上・年跨ぎずれを防止）。
export async function loadYearlyVoiceSessionsStats(params: {
  vcTimePgPool: PgQueryable;
  log: pino.Logger;
  guildId: string;
  userId: string;
  year: number;
  startIso: string;
  endIso: string;
}): Promise<YearlyVoiceSessionsResult> {
  const result: YearlyVoiceSessionsResult = {
    totalSeconds: 0,
    sessionCount: 0,
    maxSessionSec: 0,
    channelSeconds: new Map<string, number>(),
  };

  try {
    const vcRows = await params.vcTimePgPool.query<{
      channel_id: string;
      total_sec: string;
      max_sec: string;
      session_count: string;
    }>(
      `
        ${YEARLY_VOICE_SESSIONS_CTE}
        SELECT
          channel_id,
          COALESCE(SUM(overlap_sec), 0)::text AS total_sec,
          COALESCE(MAX(overlap_sec), 0)::text AS max_sec,
          COUNT(*) FILTER (WHERE overlap_sec > 0)::text AS session_count
        FROM clipped
        WHERE user_id = $4
        GROUP BY channel_id
      `,
      [params.guildId, params.startIso, params.endIso, params.userId],
    );

    for (const row of vcRows.rows) {
      const sec = toNum(row.total_sec);
      result.totalSeconds += sec;
      result.sessionCount += toNum(row.session_count);
      result.maxSessionSec = Math.max(result.maxSessionSec, toNum(row.max_sec));
      if (sec > 0) {
        result.channelSeconds.set(row.channel_id, (result.channelSeconds.get(row.channel_id) ?? 0) + sec);
      }
    }
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped vc sessions aggregation skipped",
    );
  }

  return result;
}

// 既存 stamp_usage を絵文字ランキングが空のときの補完として読み込む（数値降順）。
export async function loadLegacyStampFallback(
  mainPgPool: PgQueryable,
  guildId: string,
  userId: string,
): Promise<Map<string, number>> {
  const emojiMap = new Map<string, number>();
  try {
    const stampRows = await mainPgPool.query<{ emoji_id: string; emoji_name: string; usage_count: string }>(
      `
        SELECT emoji_id, emoji_name, stamp_usage.count::text AS usage_count
        FROM stamp_usage
        WHERE guild_id = $1 AND user_id = $2
        ORDER BY stamp_usage.count DESC
        LIMIT 5
      `,
      [guildId, userId],
    );
    for (const row of stampRows.rows) {
      const emojiKey = /^\d+$/.test(row.emoji_id)
        ? `custom:${row.emoji_id}:${row.emoji_name}`
        : `unicode:${row.emoji_name}`;
      emojiMap.set(emojiKey, toNum(row.usage_count));
    }
  } catch {
    // stamp_usage 参照失敗時は無視する。
  }
  return emojiMap;
}

// 既存 senryu_records（川柳）と detecter_incidents（タイムアウト）の対象年件数を取得する。
export async function loadLegacySenryuAndTimeoutCounts(params: {
  mainPgPool: PgQueryable;
  log: pino.Logger;
  guildId: string;
  userId: string;
  year: number;
  startIso: string;
  endIso: string;
}): Promise<{ senryuCount: number; timeoutCount: number }> {
  let senryuCount = 0;
  let timeoutCount = 0;

  try {
    const senryuRes = await params.mainPgPool.query<{ cnt: string }>(
      `
        SELECT COUNT(*)::text AS cnt
        FROM senryu_records
        WHERE guild_id = $1
          AND author_id = $2
          AND detected_at::timestamptz >= $3::timestamptz
          AND detected_at::timestamptz < $4::timestamptz
      `,
      [params.guildId, params.userId, params.startIso, params.endIso],
    );
    senryuCount = toNum(senryuRes.rows[0]?.cnt);
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped senryu_records count skipped",
    );
  }

  // created_at は環境により text と timestamptz の両方があるため、timestamptz へ揃えて比較する。
  try {
    const timeoutRes = await params.mainPgPool.query<{ cnt: string }>(
      `
        SELECT COUNT(*)::text AS cnt
        FROM detecter_incidents
        WHERE guild_id = $1
          AND target_id = $2
          AND action_type = 'timeout'
          AND created_at::timestamptz >= $3::timestamptz
          AND created_at::timestamptz < $4::timestamptz
      `,
      [params.guildId, params.userId, params.startIso, params.endIso],
    );
    timeoutCount = toNum(timeoutRes.rows[0]?.cnt);
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped detecter_incidents timeout count skipped",
    );
  }

  return { senryuCount, timeoutCount };
}
