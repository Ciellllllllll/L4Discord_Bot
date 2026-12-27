import type { PgQueryable } from "../../core/db/postgres.js";
import { TtlStore } from "../../core/ttlStore.js";
import type { ArchetypeMetricValues } from "./wrappedArchetype.js";

// 発言数は過去ログとの合算値を集計側が持つため、ここでは扱わない。
export type ArchetypeTelemetryValues = Omit<ArchetypeMetricValues, "messageCount">;

const METRIC_CACHE_TTL_MS = 10 * 60 * 1000;
// 深夜率は、発言が少ないと数件で大きく動くため、この件数以上の人だけを比べる。
const MIN_MESSAGES_FOR_LATE_NIGHT_RATIO = 50;
// 入力を取り消した割合も、同じ理由で入力回数が少ない人を比較から外す。
const MIN_TYPING_FOR_ABANDONED_RATIO = 50;

// 実行中の読み込みも共有できるよう、結果ではなく Promise を保存する。
const metricCache = new TtlStore<Promise<ArchetypeTelemetryValues>>(METRIC_CACHE_TTL_MS);

type UserValueRow = { user_id: string; value: string };

function toValueMap(rows: readonly UserValueRow[]): Map<string, number> {
  return new Map(rows.map((row) => [row.user_id, Number(row.value)]));
}

async function queryArchetypeTelemetryValues(
  mainPgPool: PgQueryable,
  guildId: string,
  year: number,
): Promise<ArchetypeTelemetryValues> {
  const [voiceRes, lateNightRes, reactionRes, gameRes, aiQueryRes, typingRes] = await Promise.all([
    mainPgPool.query<UserValueRow & { segment_type: string }>(
      `
        SELECT user_id, segment_type, SUM(duration_sec)::text AS value
        FROM wrapped_voice_segments
        WHERE guild_id = $1 AND year = $2 AND segment_type IN ('join', 'streaming')
        GROUP BY user_id, segment_type
      `,
      [guildId, year],
    ),
    mainPgPool.query<UserValueRow>(
      `
        SELECT user_id, AVG(CASE WHEN is_late_night THEN 1 ELSE 0 END)::text AS value
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2
        GROUP BY user_id
        HAVING COUNT(*) >= $3
      `,
      [guildId, year, MIN_MESSAGES_FOR_LATE_NIGHT_RATIO],
    ),
    // 付け外しの繰り返しで順位が上がらないよう、同じ投稿への同じ絵文字は1回と数える。
    mainPgPool.query<UserValueRow>(
      `
        SELECT user_id, COUNT(DISTINCT (message_id, emoji_key))::text AS value
        FROM wrapped_reaction_events
        WHERE guild_id = $1 AND year = $2 AND action = 'add'
        GROUP BY user_id
      `,
      [guildId, year],
    ),
    // 音楽や動画の視聴は除き、「プレイ中」の記録（activity_0）だけを使う。
    // 同時に起動したゲームの時間を足し合わせないよう、最も長い1本の時間で比べる。
    mainPgPool.query<UserValueRow>(
      `
        SELECT user_id, MAX(total_sec)::text AS value
        FROM (
          SELECT user_id, SUM(duration_sec) AS total_sec
          FROM wrapped_presence_sessions
          WHERE guild_id = $1 AND year = $2 AND session_kind = 'activity_0'
          GROUP BY user_id, status_or_name
        ) AS game_totals
        GROUP BY user_id
      `,
      [guildId, year],
    ),
    mainPgPool.query<UserValueRow>(
      `
        SELECT user_id, count::text AS value
        FROM wrapped_metric_counters
        WHERE guild_id = $1 AND year = $2 AND metric_key = 'cmd:name' AND dimension_key = 'q'
      `,
      [guildId, year],
    ),
    // 回数で比べると発言が多い人ほど有利になるため、入力を始めた回数に対する割合で比べる。
    mainPgPool.query<UserValueRow>(
      `
        SELECT user_id, (abandoned / started)::text AS value
        FROM (
          SELECT
            user_id,
            COALESCE(SUM(count) FILTER (WHERE metric_key = 'typing:abandoned'), 0) AS abandoned,
            SUM(count) FILTER (WHERE metric_key = 'typing:started') AS started
          FROM wrapped_metric_counters
          WHERE guild_id = $1 AND year = $2
            AND metric_key IN ('typing:started', 'typing:abandoned')
          GROUP BY user_id
        ) AS typing_totals
        WHERE started >= $3
      `,
      [guildId, year, MIN_TYPING_FOR_ABANDONED_RATIO],
    ),
  ]);

  return {
    voiceSeconds: toValueMap(voiceRes.rows.filter((row) => row.segment_type === "join")),
    streamSeconds: toValueMap(voiceRes.rows.filter((row) => row.segment_type === "streaming")),
    lateNightRatio: toValueMap(lateNightRes.rows),
    reactionsGiven: toValueMap(reactionRes.rows),
    topGameSeconds: toValueMap(gameRes.rows),
    aiQueryCount: toValueMap(aiQueryRes.rows),
    typingAbandonedRatio: toValueMap(typingRes.rows),
  };
}

// タイプ診断に使う全メンバー分の年間値を読み込む。全員が同じ結果を使うため、ギルドと年で共有する。
export function loadArchetypeTelemetryValues(
  mainPgPool: PgQueryable,
  guildId: string,
  year: number,
): Promise<ArchetypeTelemetryValues> {
  const cacheKey = `${guildId}:${year}`;
  const cached = metricCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const loadPromise = queryArchetypeTelemetryValues(mainPgPool, guildId, year).catch((err) => {
    // 失敗した結果を使い回さず、次の操作で読み直せるようにする。
    metricCache.delete(cacheKey);
    throw err;
  });
  metricCache.set(cacheKey, loadPromise);
  return loadPromise;
}
