import type { CoreDeps } from "../../core/deps.js";
import type { WrappedLegacyQueries } from "./wrappedLegacyMerge.js";

export type WrappedDeps = Pick<
  CoreDeps,
  "config" | "db" | "mainPgPool" | "messageLogPgPool" | "vcTimePgPool" | "log" | "client"
> & {
  wrappedLegacyQueries: WrappedLegacyQueries;
};

export type WrappedPageIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WRAPPED_PAGE_COUNT = 7;

export type RankedEntry = {
  key: string;
  label: string;
  count: number;
  totalValue?: number;
};

export type BuzzMessageSummary = {
  messageId: string;
  channelId: string;
  reactionCount: number;
  snippet: string;
  createdAt: string;
};

export type WrappedSummary = {
  guildId: string;
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  year: number;
  // 表紙・総合サマリー
  totalMessages: number;
  totalVoiceSeconds: number;
  activeDays: number;
  longestStreakDays: number;
  longestSilenceDays: number;
  serverRank: number | null;
  totalActiveMembers: number;
  topPercentile: number | null;
  archetypeTitle: string;
  archetypeReason: string;
  // チャット詳細
  totalChars: number;
  avgChars: number;
  maxChars: number;
  totalWords: number;
  totalLines: number;
  editCount: number;
  deleteCount: number;
  pinCount: number;
  attachmentCount: number;
  attachmentBytes: number;
  imageCount: number;
  videoCount: number;
  audioCount: number;
  gifCount: number;
  stickerCount: number;
  urlCount: number;
  lateNightMessages: number;
  peakHourJst: number | null;
  peakWeekdayJst: number | null;
  topChannels: RankedEntry[];
  topWords: RankedEntry[];
  topDomains: RankedEntry[];
  buzzMessage: BuzzMessageSummary | null;
  // VC・通話詳細
  voiceSessionCount: number;
  longestVoiceSeconds: number;
  selfMuteSeconds: number;
  selfDeafSeconds: number;
  streamSeconds: number;
  cameraSeconds: number;
  soloVoiceSeconds: number;
  voiceMoveCount: number;
  voiceDisconnectCount: number;
  topVoiceChannels: RankedEntry[];
  topVoicePartners: RankedEntry[];
  // 交流・リアクション
  reactionsGiven: number;
  reactionsReceived: number;
  reactionsRemoved: number;
  fastestReactionSec: number | null;
  repliesSent: number;
  repliesReceived: number;
  mentionsSent: number;
  mentionsReceived: number;
  topEmojis: RankedEntry[];
  topSocialPartners: RankedEntry[];
  // ゲーム・プレゼンス
  onlineSeconds: number;
  idleSeconds: number;
  dndSeconds: number;
  customStatusChanges: number;
  topGames: RankedEntry[];
  topSpotifyArtists: RankedEntry[];
  topSpotifyTracks: RankedEntry[];
  // L4 Bot・おもしろ記録
  totalInteractions: number;
  slashCommandCount: number;
  buttonClickCount: number;
  topCommands: RankedEntry[];
  aiQueryCount: number;
  senryuCount: number;
  werewolfCount: number;
  afkCount: number;
  bokeruCount: number;
  executionVoteCount: number;
  typingStartedCount: number;
  typingAbandonedCount: number;
  nicknameChangeCount: number;
  roleChangeCount: number;
  threadCreatedCount: number;
  pollVoteCount: number;
  inviteCreatedCount: number;
  timeoutCount: number;
  // 深掘りデータ
  hourlyMessages: number[];
  monthlyMessages: number[];
  // JST の日付（YYYY-MM-DD）→ その日の発言数。シェア画像で毎日の発言量を描くために使う。
  dailyMessages: ReadonlyMap<string, number>;
  distinctMetricDimensions: number;
  rawEventCount: number;
  legacyMessagesMerged: number;
  legacyVoiceSecondsMerged: number;
};

export type MessageAnalysisResult = {
  charCount: number;
  wordCount: number;
  lineCount: number;
  hiraganaCount: number;
  katakanaCount: number;
  kanjiCount: number;
  asciiLetterCount: number;
  digitCount: number;
  symbolCount: number;
  questionMarkCount: number;
  exclamationMarkCount: number;
  urlCount: number;
  domains: string[];
  attachmentCount: number;
  attachmentBytes: number;
  imageCount: number;
  videoCount: number;
  audioCount: number;
  fileCount: number;
  attachmentExtensions: string[];
  stickerCount: number;
  gifCount: number;
  customEmojiCount: number;
  unicodeEmojiCount: number;
  emojis: string[];
  mentionUserCount: number;
  mentionRoleCount: number;
  mentionEveryone: boolean;
  mentionedUserIds: string[];
  hourJst: number;
  weekdayJst: number;
  monthJst: number;
  dateJst: string;
  yearJst: number;
  isLateNight: boolean;
  tokens: string[];
};

export type MetricCounterDelta = {
  guildId: string;
  year: number;
  userId: string;
  metricKey: string;
  dimensionKey: string;
  countDelta?: number;
  valueDelta?: number;
};

export type RawEventInput = {
  guildId: string;
  year: number;
  eventType: string;
  userId?: string | null;
  targetUserId?: string | null;
  channelId?: string | null;
  messageId?: string | null;
  occurredAt?: Date;
  payload?: Record<string, unknown>;
};
