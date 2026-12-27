import type { LegacyMessageMergeResult } from "./wrappedLegacyMerge.js";

export type CounterRow = {
  metric_key: string;
  dimension_key: string;
  count: string;
};

export type FoldedWrappedCounters = {
  channelMap: Map<string, number>;
  dailyMessages: Map<string, number>;
  hourlyMessages: number[];
  monthlyMessages: number[];
  weekdayCounts: number[];
  wordMap: Map<string, number>;
  domainMap: Map<string, number>;
  emojiMap: Map<string, number>;
  socialMap: Map<string, number>;
  commandMap: Map<string, number>;
  spotifyArtistMap: Map<string, number>;
  spotifyTrackMap: Map<string, number>;
  repliesSent: number;
  repliesReceived: number;
  mentionsSent: number;
  mentionsReceived: number;
  voiceMoveCount: number;
  voiceDisconnectCount: number;
  typingStartedCount: number;
  typingAbandonedCount: number;
  nicknameChangeCount: number;
  roleChangeCount: number;
  threadCreatedCount: number;
  pollVoteCount: number;
  inviteCreatedCount: number;
  customStatusChanges: number;
  slashCommandCount: number;
  buttonClickCount: number;
  totalInteractions: number;
};

function toNum(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

// wrapped_metric_counters の全行と既存ログ集計をカテゴリ別のマップ・カウンタへ畳み込む。
export function foldWrappedCounters(
  rows: readonly CounterRow[],
  legacyMsg: LegacyMessageMergeResult,
): FoldedWrappedCounters {
  const folded: FoldedWrappedCounters = {
    channelMap: new Map<string, number>(legacyMsg.channelCounts),
    dailyMessages: new Map<string, number>(legacyMsg.dailyMessages),
    hourlyMessages: [...legacyMsg.hourlyMessages],
    monthlyMessages: [...legacyMsg.monthlyMessages],
    weekdayCounts: [...legacyMsg.weekdayCounts],
    wordMap: new Map<string, number>(),
    domainMap: new Map<string, number>(),
    emojiMap: new Map<string, number>(),
    socialMap: new Map<string, number>(),
    commandMap: new Map<string, number>(),
    spotifyArtistMap: new Map<string, number>(),
    spotifyTrackMap: new Map<string, number>(),
    repliesSent: 0,
    repliesReceived: 0,
    mentionsSent: 0,
    mentionsReceived: 0,
    voiceMoveCount: 0,
    voiceDisconnectCount: 0,
    typingStartedCount: 0,
    typingAbandonedCount: 0,
    nicknameChangeCount: 0,
    roleChangeCount: 0,
    threadCreatedCount: 0,
    pollVoteCount: 0,
    inviteCreatedCount: 0,
    customStatusChanges: 0,
    slashCommandCount: 0,
    buttonClickCount: 0,
    totalInteractions: 0,
  };

  for (const row of rows) {
    const count = toNum(row.count);
    const dim = row.dimension_key;
    switch (row.metric_key) {
      case "msg:channel":
        folded.channelMap.set(dim, (folded.channelMap.get(dim) ?? 0) + count);
        break;
      case "msg:hour": {
        const hour = Number(dim);
        if (hour >= 0 && hour < 24) {
          folded.hourlyMessages[hour]! += count;
        }
        break;
      }
      case "msg:month": {
        const month = Number(dim);
        if (month >= 1 && month <= 12) {
          folded.monthlyMessages[month - 1]! += count;
        }
        break;
      }
      case "msg:weekday": {
        const wd = Number(dim);
        if (wd >= 0 && wd < 7) {
          folded.weekdayCounts[wd]! += count;
        }
        break;
      }
      case "msg:date":
        folded.dailyMessages.set(dim, (folded.dailyMessages.get(dim) ?? 0) + count);
        break;
      case "msg:domain":
        folded.domainMap.set(dim, (folded.domainMap.get(dim) ?? 0) + count);
        break;
      case "msg:emoji":
        folded.emojiMap.set(dim, (folded.emojiMap.get(dim) ?? 0) + count);
        break;
      case "social:reply_to":
        folded.repliesSent += count;
        folded.socialMap.set(dim, (folded.socialMap.get(dim) ?? 0) + count * 3);
        break;
      case "social:reply_from":
        folded.repliesReceived += count;
        folded.socialMap.set(dim, (folded.socialMap.get(dim) ?? 0) + count * 3);
        break;
      case "social:mention_to":
        folded.mentionsSent += count;
        folded.socialMap.set(dim, (folded.socialMap.get(dim) ?? 0) + count * 2);
        break;
      case "social:mention_from":
        folded.mentionsReceived += count;
        folded.socialMap.set(dim, (folded.socialMap.get(dim) ?? 0) + count * 2);
        break;
      case "cmd:name":
        folded.commandMap.set(dim, (folded.commandMap.get(dim) ?? 0) + count);
        break;
      case "interaction:kind":
        folded.totalInteractions += count;
        if (dim === "slash") {
          folded.slashCommandCount += count;
        } else if (dim === "button") {
          folded.buttonClickCount += count;
        }
        break;
      case "vc:move":
        folded.voiceMoveCount += count;
        break;
      case "vc:leave":
        folded.voiceDisconnectCount += count;
        break;
      case "typing:started":
        folded.typingStartedCount += count;
        break;
      case "typing:abandoned":
        folded.typingAbandonedCount += count;
        break;
      case "member:nick_change":
        folded.nicknameChangeCount += count;
        break;
      case "member:role_add":
      case "member:role_remove":
        folded.roleChangeCount += count;
        break;
      case "thread:create":
        folded.threadCreatedCount += count;
        break;
      case "poll:vote":
        folded.pollVoteCount += count;
        break;
      case "invite:create":
        folded.inviteCreatedCount += count;
        break;
      case "presence:custom_status_change":
        folded.customStatusChanges += count;
        break;
      case "presence:spotify_artist":
        folded.spotifyArtistMap.set(dim, (folded.spotifyArtistMap.get(dim) ?? 0) + count);
        break;
      case "presence:spotify_track":
        folded.spotifyTrackMap.set(dim, (folded.spotifyTrackMap.get(dim) ?? 0) + count);
        break;
      default:
        break;
    }
  }

  return folded;
}
