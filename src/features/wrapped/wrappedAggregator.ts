import { determineArchetype } from "./wrappedArchetype.js";
import { loadArchetypeTelemetryValues } from "./wrappedArchetypeRepository.js";
import { foldWrappedCounters, type CounterRow } from "./wrappedCounterFold.js";
import {
  loadLegacyMessageRankCounts,
  loadLegacyMessageStats,
  loadLegacySenryuAndTimeoutCounts,
  loadLegacyStampFallback,
  loadServerVoiceSeconds,
  loadYearlyVoiceSessionsStats,
} from "./wrappedLegacyMerge.js";
import { computeDateStreaks, formatEmojiKey } from "./wrappedStatsMath.js";
import type { BuzzMessageSummary, RankedEntry, WrappedDeps, WrappedSummary } from "./wrappedTypes.js";

function toNum(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function yearRangeIso(year: number): { startIso: string; endIso: string } {
  return {
    startIso: `${year - 1}-12-31T15:00:00.000Z`,
    endIso: `${year}-12-31T15:00:00.000Z`,
  };
}

function toTopEntries(
  map: Map<string, number>,
  limit: number,
  labelFormatter: (key: string) => string = (key) => key,
): RankedEntry[] {
  return [...map.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => ({ key, label: labelFormatter(key), count }));
}

// ユーザーの年間まとめデータを新テレメトリ＋既存ログ（message_logs / VC sessions）から合算生成する。
export async function buildWrappedSummary(
  deps: WrappedDeps,
  params: { guildId: string; userId: string; displayName: string; avatarUrl: string | null; year: number },
): Promise<WrappedSummary> {
  const { mainPgPool, messageLogPgPool, vcTimePgPool, log, wrappedLegacyQueries } = deps;
  const { guildId, userId, year } = params;
  const { startIso, endIso } = yearRangeIso(year);

  // 1. ギルド単位の切り替え基準時刻（UTC ISO）と新規メッセージ統計を取得する
  const [guildCutoffRes, msgAggRes] = await Promise.all([
    mainPgPool.query<{ cutoff_iso: string | null }>(
      `
        SELECT to_char(MIN(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cutoff_iso
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2
      `,
      [guildId, year],
    ),
    mainPgPool.query<{
      msg_count: string;
      total_chars: string;
      max_chars: string;
      total_words: string;
      total_lines: string;
      edit_count: string;
      delete_count: string;
      pin_count: string;
      attachment_count: string;
      attachment_bytes: string;
      image_count: string;
      video_count: string;
      audio_count: string;
      gif_count: string;
      sticker_count: string;
      url_count: string;
      late_night_count: string;
    }>(
      `
        SELECT
          COUNT(*)::text AS msg_count,
          COALESCE(SUM(char_count), 0)::text AS total_chars,
          COALESCE(MAX(char_count), 0)::text AS max_chars,
          COALESCE(SUM(word_count), 0)::text AS total_words,
          COALESCE(SUM(line_count), 0)::text AS total_lines,
          COALESCE(SUM(edit_count), 0)::text AS edit_count,
          COUNT(*) FILTER (WHERE is_deleted)::text AS delete_count,
          COUNT(*) FILTER (WHERE is_pinned)::text AS pin_count,
          COALESCE(SUM(attachment_count), 0)::text AS attachment_count,
          COALESCE(SUM(attachment_bytes), 0)::text AS attachment_bytes,
          COALESCE(SUM(image_count), 0)::text AS image_count,
          COALESCE(SUM(video_count), 0)::text AS video_count,
          COALESCE(SUM(audio_count), 0)::text AS audio_count,
          COALESCE(SUM(gif_count), 0)::text AS gif_count,
          COALESCE(SUM(sticker_count), 0)::text AS sticker_count,
          COALESCE(SUM(url_count), 0)::text AS url_count,
          COUNT(*) FILTER (WHERE is_late_night)::text AS late_night_count
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
  ]);

  const msgAgg = msgAggRes.rows[0];
  const cutoffIso = guildCutoffRes.rows[0]?.cutoff_iso ?? endIso;

  // 2. 過去ログ・VC・カウンタ・各種集計を並列取得する
  const [
    legacyMsg,
    legacyRankCounts,
    yearlyVc,
    counterRows,
    vcSegRows,
    vcChannelRows,
    coPresRows,
    reactAggRes,
    reactRecvRes,
    reactEmojiRes,
    reactSocialRes,
    topWordsRes,
    buzzRes,
    presStatusRes,
    gameRes,
    rankRes,
    rawCountRes,
    senryuTimeout,
    archetypeTelemetry,
    serverVoiceSeconds,
  ] = await Promise.all([
    loadLegacyMessageStats({ messageLogPgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, cutoffIso }),
    loadLegacyMessageRankCounts({ messageLogPgPool, queries: wrappedLegacyQueries, log, guildId, year, startIso, cutoffIso }),
    loadYearlyVoiceSessionsStats({ vcTimePgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, endIso }),
    mainPgPool.query<CounterRow>(
      `
        SELECT metric_key, dimension_key, count::text AS count
        FROM wrapped_metric_counters
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ segment_type: string; total_sec: string; max_sec: string; seg_count: string }>(
      `
        SELECT
          segment_type,
          COALESCE(SUM(duration_sec), 0)::text AS total_sec,
          COALESCE(MAX(duration_sec), 0)::text AS max_sec,
          COUNT(*)::text AS seg_count
        FROM wrapped_voice_segments
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
        GROUP BY segment_type
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ channel_id: string; total_sec: string }>(
      `
        SELECT channel_id, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_voice_segments
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND segment_type = 'join'
        GROUP BY channel_id
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ partner_user_id: string; total_sec: string }>(
      `
        SELECT partner_user_id, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_voice_co_presence
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
        GROUP BY partner_user_id
        ORDER BY SUM(duration_sec) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ given_count: string; removed_count: string; fastest_sec: string | null }>(
      `
        SELECT
          COUNT(DISTINCT (message_id, user_id, emoji_key)) FILTER (WHERE action = 'add')::text AS given_count,
          COUNT(*) FILTER (WHERE action = 'remove')::text AS removed_count,
          MIN(latency_sec) FILTER (WHERE action = 'add' AND latency_sec IS NOT NULL)::text AS fastest_sec
        FROM wrapped_reaction_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ recv_count: string }>(
      `
        WITH latest AS (
          SELECT DISTINCT ON (message_id, user_id, emoji_key) action
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND message_author_id = $3 AND user_id <> $3
          ORDER BY message_id, user_id, emoji_key, occurred_at DESC, id DESC
        )
        SELECT COUNT(*) FILTER (WHERE action = 'add')::text AS recv_count
        FROM latest
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ emoji_key: string; cnt: string }>(
      `
        SELECT emoji_key, COUNT(DISTINCT (message_id, emoji_key))::text AS cnt
        FROM wrapped_reaction_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND action = 'add'
        GROUP BY emoji_key
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ partner_id: string; cnt: string }>(
      `
        SELECT partner_id, COUNT(*)::text AS cnt
        FROM (
          SELECT DISTINCT message_id, emoji_key, message_author_id AS partner_id
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND action = 'add'
            AND message_author_id IS NOT NULL AND message_author_id <> $3
          UNION ALL
          SELECT DISTINCT message_id, emoji_key, user_id AS partner_id
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND message_author_id = $3 AND action = 'add'
            AND user_id <> $3
        ) sub
        GROUP BY partner_id
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ token: string; cnt: string }>(
      `
        SELECT token, COUNT(*)::text AS cnt
        FROM wrapped_message_stats, jsonb_array_elements_text(tokens) AS token
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND NOT is_deleted
        GROUP BY token
        ORDER BY COUNT(*) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ message_id: string; channel_id: string; reaction_received_count: number; content_snippet: string; created_at: string }>(
      `
        SELECT message_id, channel_id, reaction_received_count, content_snippet, created_at::text AS created_at
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND NOT is_deleted AND reaction_received_count > 0
        ORDER BY reaction_received_count DESC, created_at DESC
        LIMIT 1
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ status_or_name: string; total_sec: string }>(
      `
        SELECT status_or_name, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_presence_sessions
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND session_kind = 'status'
        GROUP BY status_or_name
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ status_or_name: string; total_sec: string }>(
      `
        SELECT status_or_name, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_presence_sessions
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND session_kind <> 'status' AND session_kind <> 'spotify'
        GROUP BY status_or_name
        ORDER BY SUM(duration_sec) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ user_id: string; cnt: string }>(
      `
        SELECT user_id, COUNT(*)::text AS cnt
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2
        GROUP BY user_id
      `,
      [guildId, year],
    ),
    mainPgPool.query<{ cnt: string }>(
      `
        SELECT COUNT(*)::text AS cnt
        FROM wrapped_raw_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
    loadLegacySenryuAndTimeoutCounts({ mainPgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, endIso }),
    loadArchetypeTelemetryValues(mainPgPool, guildId, year),
    loadServerVoiceSeconds({ vcTimePgPool, queries: wrappedLegacyQueries, log, guildId, year, startIso, endIso }),
  ]);

  const folded = foldWrappedCounters(counterRows.rows, legacyMsg);
  for (const row of reactEmojiRes.rows) {
    folded.emojiMap.set(row.emoji_key, (folded.emojiMap.get(row.emoji_key) ?? 0) + toNum(row.cnt));
  }
  for (const row of reactSocialRes.rows) {
    folded.socialMap.set(row.partner_id, (folded.socialMap.get(row.partner_id) ?? 0) + toNum(row.cnt));
  }
  for (const row of topWordsRes.rows) {
    folded.wordMap.set(row.token, toNum(row.cnt));
  }
  if (folded.emojiMap.size === 0) {
    const fallbackStamps = await loadLegacyStampFallback(mainPgPool, wrappedLegacyQueries, guildId, userId);
    for (const [key, count] of fallbackStamps.entries()) {
      folded.emojiMap.set(key, count);
    }
  }

  // 3. VC 総時間は二重計上を防ぐため sessions を正本とし、空のときのみ wrapped_voice_segments を使う
  const vcSegMap = new Map(vcSegRows.rows.map((row) => [
    row.segment_type,
    { total: toNum(row.total_sec), max: toNum(row.max_sec), count: toNum(row.seg_count) },
  ]));
  const useSessionsVc = yearlyVc.totalSeconds > 0;
  const totalVoiceSeconds = useSessionsVc ? yearlyVc.totalSeconds : (vcSegMap.get("join")?.total ?? 0);
  const voiceSessionCount = useSessionsVc ? yearlyVc.sessionCount : (vcSegMap.get("join")?.count ?? 0);
  const longestVoiceSeconds = useSessionsVc ? yearlyVc.maxSessionSec : (vcSegMap.get("join")?.max ?? 0);
  const vcChannelMap = useSessionsVc
    ? yearlyVc.channelSeconds
    : new Map(vcChannelRows.rows.map((row) => [row.channel_id, toNum(row.total_sec)]));

  // 4. サーバー内順位を新旧メッセージ合算ベースで算出する
  const combinedRanks = new Map<string, number>(legacyRankCounts);
  for (const row of rankRes.rows) {
    combinedRanks.set(row.user_id, (combinedRanks.get(row.user_id) ?? 0) + toNum(row.cnt));
  }
  const sortedRankUsers = [...combinedRanks.entries()]
    .filter(([, cnt]) => cnt > 0)
    .sort((a, b) => b[1] - a[1]);
  const totalActiveMembers = sortedRankUsers.length;
  const rankIndex = sortedRankUsers.findIndex(([id]) => id === userId);
  const serverRank = rankIndex >= 0 ? rankIndex + 1 : null;
  const topPercentile = serverRank !== null && totalActiveMembers > 0
    ? Math.max(1, Math.ceil((serverRank / totalActiveMembers) * 100))
    : null;

  const reactAgg = reactAggRes.rows[0];
  const buzzRow = buzzRes.rows[0];
  const buzzMessage: BuzzMessageSummary | null = buzzRow
    ? {
      messageId: buzzRow.message_id,
      channelId: buzzRow.channel_id,
      reactionCount: buzzRow.reaction_received_count,
      snippet: buzzRow.content_snippet || "（本文なし・添付など）",
      createdAt: buzzRow.created_at,
    }
    : null;

  let onlineSeconds = 0;
  let idleSeconds = 0;
  let dndSeconds = 0;
  for (const row of presStatusRes.rows) {
    const sec = toNum(row.total_sec);
    if (row.status_or_name === "online") {
      onlineSeconds += sec;
    } else if (row.status_or_name === "idle") {
      idleSeconds += sec;
    } else if (row.status_or_name === "dnd") {
      dndSeconds += sec;
    }
  }

  const topGames: RankedEntry[] = gameRes.rows.map((row) => ({
    key: row.status_or_name,
    label: row.status_or_name,
    count: toNum(row.total_sec),
  }));

  const totalMessages = toNum(msgAgg?.msg_count) + legacyMsg.messagesMerged;
  const totalChars = toNum(msgAgg?.total_chars) + legacyMsg.charsMerged;
  const lateNightMessages = folded.hourlyMessages.slice(0, 5).reduce((sum, count) => sum + count, 0);
  const streaks = computeDateStreaks([...folded.dailyMessages.keys()]);
  const aiQueryCount = folded.commandMap.get("q") ?? 0;
  const archetype = determineArchetype(userId, {
    ...archetypeTelemetry,
    messageCount: combinedRanks,
    // 表示する VC 時間と同じく sessions を優先し、無い人だけ詳しい VC 記録で補う
    voiceSeconds: new Map([...archetypeTelemetry.voiceSeconds, ...serverVoiceSeconds]),
  });

  return {
    guildId,
    userId,
    displayName: params.displayName,
    avatarUrl: params.avatarUrl,
    year,
    totalMessages,
    totalVoiceSeconds,
    activeDays: streaks.activeDays,
    longestStreakDays: streaks.longestStreakDays,
    longestSilenceDays: streaks.longestSilenceDays,
    serverRank,
    totalActiveMembers,
    topPercentile,
    archetypeTitle: archetype.title,
    archetypeReason: archetype.reason,
    totalChars,
    avgChars: totalMessages > 0 ? Math.round(totalChars / totalMessages) : 0,
    maxChars: Math.max(toNum(msgAgg?.max_chars), legacyMsg.maxChars),
    totalWords: toNum(msgAgg?.total_words),
    totalLines: toNum(msgAgg?.total_lines),
    editCount: toNum(msgAgg?.edit_count),
    deleteCount: toNum(msgAgg?.delete_count),
    pinCount: toNum(msgAgg?.pin_count),
    attachmentCount: toNum(msgAgg?.attachment_count),
    attachmentBytes: toNum(msgAgg?.attachment_bytes),
    imageCount: toNum(msgAgg?.image_count),
    videoCount: toNum(msgAgg?.video_count),
    audioCount: toNum(msgAgg?.audio_count),
    gifCount: toNum(msgAgg?.gif_count),
    stickerCount: toNum(msgAgg?.sticker_count),
    urlCount: toNum(msgAgg?.url_count),
    lateNightMessages,
    peakHourJst: folded.hourlyMessages.some((v) => v > 0) ? folded.hourlyMessages.indexOf(Math.max(...folded.hourlyMessages)) : null,
    peakWeekdayJst: folded.weekdayCounts.some((v) => v > 0) ? folded.weekdayCounts.indexOf(Math.max(...folded.weekdayCounts)) : null,
    topChannels: toTopEntries(folded.channelMap, 3, (id) => `<#${id}>`),
    topWords: toTopEntries(folded.wordMap, 5),
    topDomains: toTopEntries(folded.domainMap, 5),
    buzzMessage,
    voiceSessionCount,
    longestVoiceSeconds,
    selfMuteSeconds: vcSegMap.get("self_mute")?.total ?? 0,
    selfDeafSeconds: vcSegMap.get("self_deaf")?.total ?? 0,
    streamSeconds: vcSegMap.get("streaming")?.total ?? 0,
    cameraSeconds: vcSegMap.get("self_video")?.total ?? 0,
    soloVoiceSeconds: vcSegMap.get("solo")?.total ?? 0,
    voiceMoveCount: folded.voiceMoveCount,
    voiceDisconnectCount: folded.voiceDisconnectCount,
    topVoiceChannels: toTopEntries(vcChannelMap, 3, (id) => `<#${id}>`),
    topVoicePartners: coPresRows.rows.map((row) => ({
      key: row.partner_user_id,
      label: `<@${row.partner_user_id}>`,
      count: toNum(row.total_sec),
    })),
    reactionsGiven: toNum(reactAgg?.given_count),
    reactionsReceived: toNum(reactRecvRes.rows[0]?.recv_count),
    reactionsRemoved: toNum(reactAgg?.removed_count),
    fastestReactionSec: reactAgg?.fastest_sec !== null && reactAgg?.fastest_sec !== undefined ? toNum(reactAgg.fastest_sec) : null,
    repliesSent: folded.repliesSent,
    repliesReceived: folded.repliesReceived,
    mentionsSent: folded.mentionsSent,
    mentionsReceived: folded.mentionsReceived,
    topEmojis: toTopEntries(folded.emojiMap, 5, formatEmojiKey),
    topSocialPartners: toTopEntries(folded.socialMap, 3, (id) => `<@${id}>`),
    onlineSeconds,
    idleSeconds,
    dndSeconds,
    customStatusChanges: folded.customStatusChanges,
    topGames,
    topSpotifyArtists: toTopEntries(folded.spotifyArtistMap, 5),
    topSpotifyTracks: toTopEntries(folded.spotifyTrackMap, 5),
    totalInteractions: folded.totalInteractions,
    slashCommandCount: folded.slashCommandCount,
    buttonClickCount: folded.buttonClickCount,
    topCommands: toTopEntries(folded.commandMap, 5, (name) => `/${name}`),
    aiQueryCount,
    senryuCount: senryuTimeout.senryuCount,
    werewolfCount: (folded.commandMap.get("create_werewolf") ?? 0) + (folded.commandMap.get("end_werewolf") ?? 0),
    afkCount: folded.commandMap.get("afk") ?? 0,
    bokeruCount: folded.commandMap.get("bokeru") ?? 0,
    executionVoteCount: (folded.commandMap.get("処刑") ?? 0) + (folded.commandMap.get("タイムアウト延長") ?? 0),
    typingStartedCount: folded.typingStartedCount,
    typingAbandonedCount: folded.typingAbandonedCount,
    nicknameChangeCount: folded.nicknameChangeCount,
    roleChangeCount: folded.roleChangeCount,
    threadCreatedCount: folded.threadCreatedCount,
    pollVoteCount: folded.pollVoteCount,
    inviteCreatedCount: folded.inviteCreatedCount,
    timeoutCount: senryuTimeout.timeoutCount,
    hourlyMessages: folded.hourlyMessages,
    monthlyMessages: folded.monthlyMessages,
    dailyMessages: folded.dailyMessages,
    distinctMetricDimensions: counterRows.rows.length,
    rawEventCount: toNum(rawCountRes.rows[0]?.cnt),
    legacyMessagesMerged: legacyMsg.messagesMerged,
    legacyVoiceSecondsMerged: yearlyVc.totalSeconds,
  };
}
