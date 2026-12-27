import type { PgQueryable } from "../../core/db/postgres.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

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

export type LegacyMessageStatsRow = {
  channel_id: string;
  msg_count: string;
  total_chars: string;
  max_chars: string;
  hour_jst: number;
  month_jst: number;
  weekday_jst: number;
  date_jst: string;
};

export type LegacyMessageRankCountRow = {
  user_id: string;
  cnt: string;
};

// 既存 message_logs から対象期間内のユーザー発言統計をチャンネル・時刻別に集計する（log_type = 'normal'）。
// guild_id / user_id は環境により text と bigint の両方があるため、パラメーターに型を付けず列の型へ合わせる。
export async function queryLegacyMessageStatsRows(
  messageLogPgPool: PgQueryable,
  params: {
    guildId: string;
    userId: string;
    startIso: string;
    cutoffIso: string;
  },
): Promise<LegacyMessageStatsRow[]> {
  const { lowerDate, upperDate } = getLegacyTimeTextBounds(params.startIso, params.cutoffIso);
  const legacyRows = await messageLogPgPool.query<LegacyMessageStatsRow>(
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
  return legacyRows.rows;
}

// 既存 message_logs から対象期間内のギルド別・ユーザー別発言数を集計する。
export async function queryLegacyMessageRankCountRows(
  messageLogPgPool: PgQueryable,
  params: {
    guildId: string;
    startIso: string;
    cutoffIso: string;
  },
): Promise<LegacyMessageRankCountRow[]> {
  const { lowerDate, upperDate } = getLegacyTimeTextBounds(params.startIso, params.cutoffIso);
  const rows = await messageLogPgPool.query<LegacyMessageRankCountRow>(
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
  return rows.rows;
}
