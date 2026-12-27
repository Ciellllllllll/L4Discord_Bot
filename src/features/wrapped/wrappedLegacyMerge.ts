import type pino from "pino";
import type { PgQueryable } from "../../core/db/postgres.js";
import { TtlStore } from "../../core/ttlStore.js";

const RANK_CACHE_TTL_MS = 2 * 60 * 1000;
const legacyRankCache = new TtlStore<Map<string, number>>(RANK_CACHE_TTL_MS);
const inFlightLegacyRankLoads = new Map<string, Promise<Map<string, number>>>();

function toNum(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type WrappedLegacyMessageStatsRow = {
  channel_id: string;
  msg_count: string;
  total_chars: string;
  max_chars: string;
  hour_jst: number;
  month_jst: number;
  weekday_jst: number;
  date_jst: string;
};

export type WrappedLegacyMessageRankRow = {
  user_id: string;
  cnt: string;
};

export type WrappedServerVoiceSecondsRow = {
  user_id: string;
  total_sec: string;
};

export type WrappedUserVoiceSessionRow = {
  channel_id: string;
  total_sec: string;
  max_sec: string;
  session_count: string;
};

export type WrappedStampUsageRow = {
  emoji_id: string;
  emoji_name: string;
  usage_count: string;
};

export type WrappedLegacyQueries = {
  queryLegacyMessageStatsRows: (
    messageLogPgPool: PgQueryable,
    params: { guildId: string; userId: string; startIso: string; cutoffIso: string },
  ) => Promise<WrappedLegacyMessageStatsRow[]>;
  queryLegacyMessageRankCountRows: (
    messageLogPgPool: PgQueryable,
    params: { guildId: string; startIso: string; cutoffIso: string },
  ) => Promise<WrappedLegacyMessageRankRow[]>;
  queryYearlyServerVoiceSecondsRows: (
    vcTimePgPool: PgQueryable,
    params: { guildId: string; startIso: string; endIso: string },
  ) => Promise<WrappedServerVoiceSecondsRow[]>;
  queryYearlyUserVoiceSessionRows: (
    vcTimePgPool: PgQueryable,
    params: { guildId: string; userId: string; startIso: string; endIso: string },
  ) => Promise<WrappedUserVoiceSessionRow[]>;
  queryTopUserStampUsageRows: (
    mainPgPool: PgQueryable,
    params: { guildId: string; userId: string },
  ) => Promise<WrappedStampUsageRow[]>;
  queryUserSenryuCountInRange: (
    mainPgPool: PgQueryable,
    params: { guildId: string; userId: string; startIso: string; endIso: string },
  ) => Promise<string | undefined>;
  queryUserTimeoutIncidentCountInRange: (
    mainPgPool: PgQueryable,
    params: { guildId: string; userId: string; startIso: string; endIso: string },
  ) => Promise<string | undefined>;
};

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
export async function loadLegacyMessageStats(params: {
  messageLogPgPool: PgQueryable;
  queries: Pick<WrappedLegacyQueries, "queryLegacyMessageStatsRows">;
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
    const legacyRows = await params.queries.queryLegacyMessageStatsRows(params.messageLogPgPool, {
      guildId: params.guildId,
      userId: params.userId,
      startIso: params.startIso,
      cutoffIso: params.cutoffIso,
    });

    for (const row of legacyRows) {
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
  queries: Pick<WrappedLegacyQueries, "queryLegacyMessageRankCountRows">;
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
      const rows = await params.queries.queryLegacyMessageRankCountRows(params.messageLogPgPool, {
        guildId: params.guildId,
        startIso: params.startIso,
        cutoffIso: params.cutoffIso,
      });
      for (const row of rows) {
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

// タイプ診断で比べるため、全メンバーの年間 VC 秒数を読み込む。記録が無い人は含めない。
export async function loadServerVoiceSeconds(params: {
  vcTimePgPool: PgQueryable;
  queries: Pick<WrappedLegacyQueries, "queryYearlyServerVoiceSecondsRows">;
  log: pino.Logger;
  guildId: string;
  year: number;
  startIso: string;
  endIso: string;
}): Promise<Map<string, number>> {
  try {
    const rows = await params.queries.queryYearlyServerVoiceSecondsRows(params.vcTimePgPool, {
      guildId: params.guildId,
      startIso: params.startIso,
      endIso: params.endIso,
    });
    return new Map(rows.map((row) => [row.user_id, toNum(row.total_sec)]));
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
  queries: Pick<WrappedLegacyQueries, "queryYearlyUserVoiceSessionRows">;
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
    const vcRows = await params.queries.queryYearlyUserVoiceSessionRows(params.vcTimePgPool, {
      guildId: params.guildId,
      userId: params.userId,
      startIso: params.startIso,
      endIso: params.endIso,
    });

    for (const row of vcRows) {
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
  queries: Pick<WrappedLegacyQueries, "queryTopUserStampUsageRows">,
  guildId: string,
  userId: string,
): Promise<Map<string, number>> {
  const emojiMap = new Map<string, number>();
  try {
    const stampRows = await queries.queryTopUserStampUsageRows(mainPgPool, { guildId, userId });
    for (const row of stampRows) {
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
  queries: Pick<
    WrappedLegacyQueries,
    "queryUserSenryuCountInRange" | "queryUserTimeoutIncidentCountInRange"
  >;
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
    const senryuCnt = await params.queries.queryUserSenryuCountInRange(params.mainPgPool, {
      guildId: params.guildId,
      userId: params.userId,
      startIso: params.startIso,
      endIso: params.endIso,
    });
    senryuCount = toNum(senryuCnt);
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped senryu_records count skipped",
    );
  }

  try {
    const timeoutCnt = await params.queries.queryUserTimeoutIncidentCountInRange(params.mainPgPool, {
      guildId: params.guildId,
      userId: params.userId,
      startIso: params.startIso,
      endIso: params.endIso,
    });
    timeoutCount = toNum(timeoutCnt);
  } catch (err) {
    params.log.warn(
      { err, guildId: params.guildId, userId: params.userId, year: params.year },
      "wrapped detecter_incidents timeout count skipped",
    );
  }

  return { senryuCount, timeoutCount };
}
