import type { PgQueryable } from "../../core/db/postgres.js";

export type YearlyServerVoiceSecondsRow = {
  user_id: string;
  total_sec: string;
};

export type YearlyUserVoiceSessionRow = {
  channel_id: string;
  total_sec: string;
  max_sec: string;
  session_count: string;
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

// 全メンバーの対象期間 VC 秒数を集計する。記録が無い人は含めない。
export async function queryYearlyServerVoiceSecondsRows(
  vcTimePgPool: PgQueryable,
  params: {
    guildId: string;
    startIso: string;
    endIso: string;
  },
): Promise<YearlyServerVoiceSecondsRow[]> {
  const rows = await vcTimePgPool.query<YearlyServerVoiceSecondsRow>(
    `
      ${YEARLY_VOICE_SESSIONS_CTE}
      SELECT user_id::text AS user_id, SUM(overlap_sec)::text AS total_sec
      FROM clipped
      GROUP BY user_id
      HAVING SUM(overlap_sec) > 0
    `,
    [params.guildId, params.startIso, params.endIso],
  );
  return rows.rows;
}

// 対象ユーザーの期間内 VC セッション統計をチャンネル別に集計する。
export async function queryYearlyUserVoiceSessionRows(
  vcTimePgPool: PgQueryable,
  params: {
    guildId: string;
    userId: string;
    startIso: string;
    endIso: string;
  },
): Promise<YearlyUserVoiceSessionRow[]> {
  const rows = await vcTimePgPool.query<YearlyUserVoiceSessionRow>(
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
  return rows.rows;
}
