import { determineArchetype } from "./wrappedArchetype.js";
import { loadArchetypeTelemetryValues, type ArchetypeTelemetryValues } from "./wrappedArchetypeRepository.js";
import { foldWrappedCounters, type FoldedWrappedCounters } from "./wrappedCounterFold.js";
import {
  loadLegacyMessageRankCounts,
  loadLegacyMessageStats,
  loadLegacySenryuAndTimeoutCounts,
  loadLegacyStampFallback,
  loadServerVoiceSeconds,
  loadYearlyVoiceSessionsStats,
  type LegacyMessageMergeResult,
  type YearlyVoiceSessionsResult,
} from "./wrappedLegacyMerge.js";
import { computeDateStreaks, formatEmojiKey } from "./wrappedStatsMath.js";
import {
  loadWrappedInitialMessageBatch,
  loadWrappedMessageDetails,
  loadWrappedPresenceDetails,
  loadWrappedReactionDetails,
  loadWrappedVoiceDetails,
  type WrappedBuzzMessageRow,
  type WrappedMessageAggregateRow,
  type WrappedMessageDetails,
  type WrappedPresenceDetails,
  type WrappedReactionDetails,
  type WrappedVoiceDetails,
} from "./wrappedSummaryRepository.js";
import type { BuzzMessageSummary, RankedEntry, WrappedDeps, WrappedSummary } from "./wrappedTypes.js";

type BuildWrappedSummaryParams = {
  guildId: string;
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  year: number;
};

type VoiceTotals = {
  totalVoiceSeconds: number;
  voiceSessionCount: number;
  longestVoiceSeconds: number;
  vcChannelMap: Map<string, number>;
  vcSegMap: Map<string, { total: number; max: number; count: number }>;
};

type ServerMessageRank = {
  combinedRanks: Map<string, number>;
  serverRank: number | null;
  totalActiveMembers: number;
  topPercentile: number | null;
};

type PresenceTotals = {
  onlineSeconds: number;
  idleSeconds: number;
  dndSeconds: number;
  topGames: RankedEntry[];
};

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

// VC 総時間は二重計上を防ぐため sessions を正本とし、空のときのみ wrapped_voice_segments を使う。
function computeVoiceTotals(
  yearlyVc: YearlyVoiceSessionsResult,
  voiceDetails: WrappedVoiceDetails,
): VoiceTotals {
  const vcSegMap = new Map(voiceDetails.segmentRows.map((row) => [
    row.segment_type,
    { total: toNum(row.total_sec), max: toNum(row.max_sec), count: toNum(row.seg_count) },
  ]));
  const useSessionsVc = yearlyVc.totalSeconds > 0;

  return {
    totalVoiceSeconds: useSessionsVc ? yearlyVc.totalSeconds : (vcSegMap.get("join")?.total ?? 0),
    voiceSessionCount: useSessionsVc ? yearlyVc.sessionCount : (vcSegMap.get("join")?.count ?? 0),
    longestVoiceSeconds: useSessionsVc ? yearlyVc.maxSessionSec : (vcSegMap.get("join")?.max ?? 0),
    vcChannelMap: useSessionsVc
      ? yearlyVc.channelSeconds
      : new Map(voiceDetails.channelRows.map((row) => [row.channel_id, toNum(row.total_sec)])),
    vcSegMap,
  };
}

// サーバー内順位を新旧メッセージ合算ベースで算出する。
function computeServerMessageRank(
  legacyRankCounts: Map<string, number>,
  rankRows: Array<{ user_id: string; cnt: string }>,
  userId: string,
): ServerMessageRank {
  const combinedRanks = new Map<string, number>(legacyRankCounts);
  for (const row of rankRows) {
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

  return { combinedRanks, serverRank, totalActiveMembers, topPercentile };
}

// プレゼンスのステータス別時間とゲーム上位を算出する。
function computePresenceTotals(presenceDetails: WrappedPresenceDetails): PresenceTotals {
  let onlineSeconds = 0;
  let idleSeconds = 0;
  let dndSeconds = 0;

  for (const row of presenceDetails.statusRows) {
    const sec = toNum(row.total_sec);
    if (row.status_or_name === "online") {
      onlineSeconds += sec;
    } else if (row.status_or_name === "idle") {
      idleSeconds += sec;
    } else if (row.status_or_name === "dnd") {
      dndSeconds += sec;
    }
  }

  const topGames: RankedEntry[] = presenceDetails.gameRows.map((row) => ({
    key: row.status_or_name,
    label: row.status_or_name,
    count: toNum(row.total_sec),
  }));

  return { onlineSeconds, idleSeconds, dndSeconds, topGames };
}

function buildBuzzMessage(buzzRow: WrappedBuzzMessageRow | undefined): BuzzMessageSummary | null {
  if (!buzzRow) {
    return null;
  }

  return {
    messageId: buzzRow.message_id,
    channelId: buzzRow.channel_id,
    reactionCount: buzzRow.reaction_received_count,
    snippet: buzzRow.content_snippet || "（本文なし・添付など）",
    createdAt: buzzRow.created_at,
  };
}

// 取得・計算済みの値から表示用の WrappedSummary を組み立てる。
function assembleWrappedSummary(input: {
  params: BuildWrappedSummaryParams;
  msgAgg: WrappedMessageAggregateRow | undefined;
  legacyMsg: LegacyMessageMergeResult;
  yearlyVc: YearlyVoiceSessionsResult;
  messageDetails: WrappedMessageDetails;
  voiceDetails: WrappedVoiceDetails;
  reactionDetails: WrappedReactionDetails;
  senryuTimeout: { senryuCount: number; timeoutCount: number };
  archetypeTelemetry: ArchetypeTelemetryValues;
  serverVoiceSeconds: Map<string, number>;
  folded: FoldedWrappedCounters;
  voiceTotals: VoiceTotals;
  rank: ServerMessageRank;
  presence: PresenceTotals;
}): WrappedSummary {
  const {
    params,
    msgAgg,
    legacyMsg,
    yearlyVc,
    messageDetails,
    voiceDetails,
    reactionDetails,
    senryuTimeout,
    archetypeTelemetry,
    serverVoiceSeconds,
    folded,
    voiceTotals,
    rank,
    presence,
  } = input;
  const { guildId, userId, year } = params;

  const totalMessages = toNum(msgAgg?.msg_count) + legacyMsg.messagesMerged;
  const totalChars = toNum(msgAgg?.total_chars) + legacyMsg.charsMerged;
  const lateNightMessages = folded.hourlyMessages.slice(0, 5).reduce((sum, count) => sum + count, 0);
  const streaks = computeDateStreaks([...folded.dailyMessages.keys()]);
  const aiQueryCount = folded.commandMap.get("q") ?? 0;
  const archetype = determineArchetype(userId, {
    ...archetypeTelemetry,
    messageCount: rank.combinedRanks,
    // 表示する VC 時間と同じく sessions を優先し、無い人だけ詳しい VC 記録で補う
    voiceSeconds: new Map([...archetypeTelemetry.voiceSeconds, ...serverVoiceSeconds]),
  });
  const reactAgg = reactionDetails.reactionAgg;

  return {
    guildId,
    userId,
    displayName: params.displayName,
    avatarUrl: params.avatarUrl,
    year,
    totalMessages,
    totalVoiceSeconds: voiceTotals.totalVoiceSeconds,
    activeDays: streaks.activeDays,
    longestStreakDays: streaks.longestStreakDays,
    longestSilenceDays: streaks.longestSilenceDays,
    serverRank: rank.serverRank,
    totalActiveMembers: rank.totalActiveMembers,
    topPercentile: rank.topPercentile,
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
    peakHourJst: folded.hourlyMessages.some((v) => v > 0)
      ? folded.hourlyMessages.indexOf(Math.max(...folded.hourlyMessages))
      : null,
    peakWeekdayJst: folded.weekdayCounts.some((v) => v > 0)
      ? folded.weekdayCounts.indexOf(Math.max(...folded.weekdayCounts))
      : null,
    topChannels: toTopEntries(folded.channelMap, 3, (id) => `<#${id}>`),
    topWords: toTopEntries(folded.wordMap, 5),
    topDomains: toTopEntries(folded.domainMap, 5),
    buzzMessage: buildBuzzMessage(messageDetails.buzzRow),
    voiceSessionCount: voiceTotals.voiceSessionCount,
    longestVoiceSeconds: voiceTotals.longestVoiceSeconds,
    selfMuteSeconds: voiceTotals.vcSegMap.get("self_mute")?.total ?? 0,
    selfDeafSeconds: voiceTotals.vcSegMap.get("self_deaf")?.total ?? 0,
    streamSeconds: voiceTotals.vcSegMap.get("streaming")?.total ?? 0,
    cameraSeconds: voiceTotals.vcSegMap.get("self_video")?.total ?? 0,
    soloVoiceSeconds: voiceTotals.vcSegMap.get("solo")?.total ?? 0,
    voiceMoveCount: folded.voiceMoveCount,
    voiceDisconnectCount: folded.voiceDisconnectCount,
    topVoiceChannels: toTopEntries(voiceTotals.vcChannelMap, 3, (id) => `<#${id}>`),
    topVoicePartners: voiceDetails.coPresenceRows.map((row) => ({
      key: row.partner_user_id,
      label: `<@${row.partner_user_id}>`,
      count: toNum(row.total_sec),
    })),
    reactionsGiven: toNum(reactAgg?.given_count),
    reactionsReceived: toNum(reactionDetails.reactionReceivedCount),
    reactionsRemoved: toNum(reactAgg?.removed_count),
    fastestReactionSec: reactAgg?.fastest_sec !== null && reactAgg?.fastest_sec !== undefined
      ? toNum(reactAgg.fastest_sec)
      : null,
    repliesSent: folded.repliesSent,
    repliesReceived: folded.repliesReceived,
    mentionsSent: folded.mentionsSent,
    mentionsReceived: folded.mentionsReceived,
    topEmojis: toTopEntries(folded.emojiMap, 5, formatEmojiKey),
    topSocialPartners: toTopEntries(folded.socialMap, 3, (id) => `<@${id}>`),
    onlineSeconds: presence.onlineSeconds,
    idleSeconds: presence.idleSeconds,
    dndSeconds: presence.dndSeconds,
    customStatusChanges: folded.customStatusChanges,
    topGames: presence.topGames,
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
    distinctMetricDimensions: messageDetails.counterRows.length,
    rawEventCount: toNum(messageDetails.rawEventCount),
    legacyMessagesMerged: legacyMsg.messagesMerged,
    legacyVoiceSecondsMerged: yearlyVc.totalSeconds,
  };
}

// ユーザーの年間まとめデータを新テレメトリ＋既存ログ（message_logs / VC sessions）から合算生成する。
export async function buildWrappedSummary(
  deps: WrappedDeps,
  params: BuildWrappedSummaryParams,
): Promise<WrappedSummary> {
  const { mainPgPool, messageLogPgPool, vcTimePgPool, log, wrappedLegacyQueries } = deps;
  const { guildId, userId, year } = params;
  const { startIso, endIso } = yearRangeIso(year);
  const scope = { guildId, userId, year };

  // 1. DB の読み取り: 切り替え基準時刻と新規メッセージ統計を取得し、続けて過去ログと詳細集計を並列取得する
  const initialBatch = await loadWrappedInitialMessageBatch(mainPgPool, scope);
  const cutoffIso = initialBatch.cutoffIso ?? endIso;

  const [
    legacyMsg,
    legacyRankCounts,
    yearlyVc,
    messageDetails,
    voiceDetails,
    reactionDetails,
    presenceDetails,
    senryuTimeout,
    archetypeTelemetry,
    serverVoiceSeconds,
  ] = await Promise.all([
    loadLegacyMessageStats({ messageLogPgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, cutoffIso }),
    loadLegacyMessageRankCounts({ messageLogPgPool, queries: wrappedLegacyQueries, log, guildId, year, startIso, cutoffIso }),
    loadYearlyVoiceSessionsStats({ vcTimePgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, endIso }),
    loadWrappedMessageDetails(mainPgPool, scope),
    loadWrappedVoiceDetails(mainPgPool, scope),
    loadWrappedReactionDetails(mainPgPool, scope),
    loadWrappedPresenceDetails(mainPgPool, scope),
    loadLegacySenryuAndTimeoutCounts({ mainPgPool, queries: wrappedLegacyQueries, log, guildId, userId, year, startIso, endIso }),
    loadArchetypeTelemetryValues(mainPgPool, guildId, year),
    loadServerVoiceSeconds({ vcTimePgPool, queries: wrappedLegacyQueries, log, guildId, year, startIso, endIso }),
  ]);

  // 2. 集計・順位計算: 各種カウンタとリアクション・頻出語を統合し、空の絵文字のみ stamp_usage で補完する
  const folded = foldWrappedCounters(messageDetails.counterRows, legacyMsg);
  for (const row of reactionDetails.emojiRows) {
    folded.emojiMap.set(row.emoji_key, (folded.emojiMap.get(row.emoji_key) ?? 0) + toNum(row.cnt));
  }
  for (const row of reactionDetails.socialRows) {
    folded.socialMap.set(row.partner_id, (folded.socialMap.get(row.partner_id) ?? 0) + toNum(row.cnt));
  }
  for (const row of messageDetails.topWordsRows) {
    folded.wordMap.set(row.token, toNum(row.cnt));
  }
  if (folded.emojiMap.size === 0) {
    const fallbackStamps = await loadLegacyStampFallback(mainPgPool, wrappedLegacyQueries, guildId, userId);
    for (const [key, count] of fallbackStamps.entries()) {
      folded.emojiMap.set(key, count);
    }
  }

  const voiceTotals = computeVoiceTotals(yearlyVc, voiceDetails);
  const rank = computeServerMessageRank(legacyRankCounts, messageDetails.rankRows, userId);
  const presence = computePresenceTotals(presenceDetails);

  // 3. WrappedSummary の組み立て
  return assembleWrappedSummary({
    params,
    msgAgg: initialBatch.messageAggregate,
    legacyMsg,
    yearlyVc,
    messageDetails,
    voiceDetails,
    reactionDetails,
    senryuTimeout,
    archetypeTelemetry,
    serverVoiceSeconds,
    folded,
    voiceTotals,
    rank,
    presence,
  });
}
