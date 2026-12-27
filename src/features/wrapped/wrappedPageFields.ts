import { escapeMarkdown } from "discord.js";
import { formatBytesJa, formatDurationJa } from "./wrappedStatsMath.js";
import type { RankedEntry, WrappedPageIndex, WrappedSummary } from "./wrappedTypes.js";

const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"] as const;

// 発言数の順位は、上位半分に入っているときだけ表示する（「上位 100%」などは見せない）。
const MAX_VISIBLE_RANK_PERCENTILE = 50;
// 発言が少ないと活動ピークは偶然で決まるため、この件数に届くまでは表示しない。
export const MIN_MESSAGES_FOR_PEAK = 100;

type CardStat = { amount: number; text: string };

export type SummaryField = { name: string; value: string };

function countStat(label: string, amount: number, unit = "回"): CardStat {
  return { amount, text: `${label} **${amount.toLocaleString("ja-JP")}${unit}**` };
}

function durationStat(label: string, seconds: number): CardStat {
  return { amount: seconds, text: `${label} **${formatDurationJa(seconds)}**` };
}

// 0 の項目を除いて1行にまとめる。すべて 0 なら空文字を返す。
function joinStats(...stats: readonly CardStat[]): string {
  return stats
    .filter((stat) => stat.amount > 0)
    .map((stat) => stat.text)
    .join(" / ");
}

// 空の行を除いて改行でつなぐ。
export function joinLines(...lines: readonly string[]): string {
  return lines.filter((line) => line !== "").join("\n");
}

function formatRankList(
  entries: readonly RankedEntry[],
  unit: string,
  formatter?: (value: number) => string,
  escapeLabel = false,
): string {
  return entries
    .filter((entry) => entry.count > 0)
    .map((entry, index) => {
      const displayValue = formatter ? formatter(entry.count) : `${entry.count.toLocaleString("ja-JP")}${unit}`;
      const label = escapeLabel ? escapeMarkdown(entry.label, { maskedLink: true }) : entry.label;
      return `${index + 1}. ${label} — **${displayValue}**`;
    })
    .join("\n");
}

// すべて 0 のグラフは空文字を返し、欄ごと隠せるようにする。
function buildMiniBarChart(values: readonly number[], labels: readonly string[]): string {
  if (values.every((value) => value === 0)) {
    return "";
  }
  const max = Math.max(...values, 1);
  return values
    .map((value, index) => {
      const filled = Math.round((value / max) * 8);
      const bar = "█".repeat(filled) + "░".repeat(8 - filled);
      return `\`${labels[index]}\` ${bar} ${value.toLocaleString("ja-JP")}`;
    })
    .join("\n");
}

function formatServerRank(summary: WrappedSummary): string {
  if (summary.serverRank === null || summary.topPercentile === null) {
    return "";
  }
  if (summary.topPercentile > MAX_VISIBLE_RANK_PERCENTILE) {
    return "";
  }
  return `**#${summary.serverRank}** / ${summary.totalActiveMembers}人（上位 ${summary.topPercentile}%）`;
}

function buildOverviewFields(summary: WrappedSummary): SummaryField[] {
  return [
    {
      name: "総メッセージ数",
      value: summary.totalMessages > 0 ? `**${summary.totalMessages.toLocaleString("ja-JP")}** 件` : "",
    },
    {
      name: "総VC滞在時間",
      value: summary.totalVoiceSeconds > 0 ? `**${formatDurationJa(summary.totalVoiceSeconds)}**` : "",
    },
    {
      name: "活動日数・ストリーク",
      value: joinStats(
        countStat("活動日数", summary.activeDays, "日"),
        countStat("最長連続", summary.longestStreakDays, "日"),
        countStat("最長無言", summary.longestSilenceDays, "日"),
      ),
    },
    { name: "サーバー内順位（発言数）", value: formatServerRank(summary) },
  ];
}

function formatPeakActivity(summary: WrappedSummary): string {
  if (summary.totalMessages < MIN_MESSAGES_FOR_PEAK) {
    return "";
  }
  if (summary.peakHourJst === null || summary.peakWeekdayJst === null) {
    return "";
  }
  return `最も活発：**${summary.peakHourJst}時台**・**${WEEKDAY_LABELS[summary.peakWeekdayJst]}曜日**`;
}

function formatBuzzMessage(summary: WrappedSummary): string {
  const buzz = summary.buzzMessage;
  if (!buzz) {
    return "";
  }
  return [
    `リアクション **${buzz.reactionCount}件**`,
    `> ${escapeMarkdown(buzz.snippet, { maskedLink: true })}`,
    `https://discord.com/channels/${summary.guildId}/${buzz.channelId}/${buzz.messageId}`,
  ].join("\n");
}

function buildChatFields(summary: WrappedSummary): SummaryField[] {
  const volumeText = summary.totalChars > 0
    ? `合計 **${summary.totalChars.toLocaleString("ja-JP")}文字**（平均 ${summary.avgChars}文字 / 最長 ${summary.maxChars}文字）`
    : "";
  return [
    {
      name: "文字数・ボリューム",
      value: joinLines(
        volumeText,
        joinStats(countStat("編集", summary.editCount), countStat("削除", summary.deleteCount)),
      ),
    },
    {
      name: "活動ピーク・深夜の発言",
      value: joinLines(
        formatPeakActivity(summary),
        joinStats(countStat("深夜(0-5時)発言", summary.lateNightMessages, "件")),
      ),
    },
    { name: "推しチャンネル TOP3", value: formatRankList(summary.topChannels, "件") },
    { name: "口癖・頻出ワード TOP5", value: formatRankList(summary.topWords, "回", undefined, true) },
    { name: "年間バズ発言", value: formatBuzzMessage(summary) },
  ];
}

function buildVoiceFields(summary: WrappedSummary): SummaryField[] {
  return [
    {
      name: "通話ボリューム",
      value: joinStats(
        durationStat("合計", summary.totalVoiceSeconds),
        countStat("参加", summary.voiceSessionCount),
        durationStat("最長連続", summary.longestVoiceSeconds),
      ),
    },
    {
      name: "VC詳細ステータス",
      value: joinLines(
        joinStats(
          durationStat("画面共有", summary.streamSeconds),
          durationStat("カメラ", summary.cameraSeconds),
        ),
        joinStats(
          durationStat("マイクミュート", summary.selfMuteSeconds),
          durationStat("スピーカーミュート", summary.selfDeafSeconds),
        ),
        joinStats(
          durationStat("ぼっちVC", summary.soloVoiceSeconds),
          countStat("移動", summary.voiceMoveCount),
        ),
      ),
    },
    {
      name: "一番いたVCチャンネル TOP3",
      value: formatRankList(summary.topVoiceChannels, "", formatDurationJa),
    },
    {
      name: "一番長く一緒に通話した相手 TOP5",
      value: formatRankList(summary.topVoicePartners, "", formatDurationJa),
    },
  ];
}

function buildSocialFields(summary: WrappedSummary): SummaryField[] {
  // 0秒は「即リアクション」の有効な記録なので、null のときだけ隠す。
  const fastestText = summary.fastestReactionSec !== null
    ? `最速リアクション：**${summary.fastestReactionSec}秒**`
    : "";
  return [
    {
      name: "リアクション記録",
      value: joinLines(
        joinStats(
          countStat("付けた", summary.reactionsGiven),
          countStat("もらった", summary.reactionsReceived),
          countStat("外した", summary.reactionsRemoved),
        ),
        fastestText,
      ),
    },
    {
      name: "リプライ・メンション",
      value: joinLines(
        joinStats(
          countStat("リプライ送信", summary.repliesSent),
          countStat("リプライ受信", summary.repliesReceived),
        ),
        joinStats(
          countStat("メンション送信", summary.mentionsSent),
          countStat("メンション受信", summary.mentionsReceived),
        ),
      ),
    },
    { name: "よく使った絵文字・スタンプ TOP5", value: formatRankList(summary.topEmojis, "回") },
    { name: "一番絡んだ相手 TOP3", value: formatRankList(summary.topSocialPartners, "pt") },
  ];
}

function buildPresenceFields(summary: WrappedSummary): SummaryField[] {
  return [
    {
      name: "オンライン状態（Presence）",
      value: joinLines(
        joinStats(
          durationStat("オンライン", summary.onlineSeconds),
          durationStat("退席中", summary.idleSeconds),
          durationStat("取り込み中", summary.dndSeconds),
        ),
        joinStats(countStat("カスタムステータス変更", summary.customStatusChanges)),
      ),
    },
    {
      name: "一番遊んだゲーム・アプリ TOP5",
      value: formatRankList(summary.topGames, "", formatDurationJa, true),
    },
    {
      name: "Spotify よく聴いたアーティスト TOP5",
      value: formatRankList(summary.topSpotifyArtists, "回", undefined, true),
    },
    {
      name: "Spotify よく聴いた曲 TOP5",
      value: formatRankList(summary.topSpotifyTracks, "回", undefined, true),
    },
  ];
}

function buildBotFields(summary: WrappedSummary): SummaryField[] {
  return [
    {
      name: "Bot操作・コマンド",
      value: joinLines(
        joinStats(
          countStat("総操作", summary.totalInteractions),
          countStat("スラッシュ", summary.slashCommandCount),
          countStat("ボタン", summary.buttonClickCount),
        ),
        joinStats(
          countStat("AI(/q)", summary.aiQueryCount),
          countStat("川柳", summary.senryuCount, "句"),
          countStat("/afk", summary.afkCount),
          countStat("/bokeru", summary.bokeruCount),
          countStat("人狼", summary.werewolfCount),
          countStat("処刑投票", summary.executionVoteCount),
        ),
      ),
    },
    { name: "よく使ったコマンド TOP5", value: formatRankList(summary.topCommands, "回") },
    {
      name: "おもしろ・裏行動記録",
      value: joinLines(
        joinStats(
          countStat("入力中表示", summary.typingStartedCount),
          countStat("送らず消した", summary.typingAbandonedCount),
        ),
        joinStats(
          countStat("ニックネーム変更", summary.nicknameChangeCount),
          countStat("ロール変動", summary.roleChangeCount),
          countStat("タイムアウト", summary.timeoutCount),
        ),
        joinStats(
          countStat("スレッド作成", summary.threadCreatedCount),
          countStat("投票", summary.pollVoteCount),
          countStat("招待作成", summary.inviteCreatedCount),
        ),
      ),
    },
  ];
}

function buildDeepDiveFields(summary: WrappedSummary): SummaryField[] {
  const hourBuckets = [0, 0, 0, 0, 0, 0];
  for (let hour = 0; hour < 24; hour += 1) {
    hourBuckets[Math.floor(hour / 4)]! += summary.hourlyMessages[hour] ?? 0;
  }
  const attachmentText = `添付合計 **${summary.attachmentCount}件（${formatBytesJa(summary.attachmentBytes)}）**`;

  return [
    {
      name: "時間帯別メッセージ分布（JST）",
      value: buildMiniBarChart(hourBuckets, ["00-03", "04-07", "08-11", "12-15", "16-19", "20-23"]),
    },
    {
      name: "月別メッセージ推移",
      value: buildMiniBarChart(
        summary.monthlyMessages,
        ["01月", "02月", "03月", "04月", "05月", "06月", "07月", "08月", "09月", "10月", "11月", "12月"],
      ),
    },
    {
      name: "添付・共有メディア",
      value: joinStats(
        { amount: summary.attachmentCount, text: attachmentText },
        countStat("画像", summary.imageCount, "件"),
        countStat("動画", summary.videoCount, "件"),
        countStat("音声", summary.audioCount, "件"),
        countStat("GIF", summary.gifCount, "件"),
        countStat("ステッカー", summary.stickerCount, "件"),
        countStat("URL", summary.urlCount, "件"),
      ),
    },
    { name: "よく共有したドメイン TOP5", value: formatRankList(summary.topDomains, "回", undefined, true) },
    {
      name: "テレメトリ記録ボリューム",
      value: joinLines(
        joinStats(
          countStat("記録イベント総数", summary.rawEventCount, "件"),
          countStat("集計ディメンション数", summary.distinctMetricDimensions, "種"),
        ),
        joinStats(
          countStat("過去ログ合算 メッセージ", summary.legacyMessagesMerged, "件"),
          durationStat("過去ログ合算 VC", summary.legacyVoiceSecondsMerged),
        ),
      ),
    },
  ];
}

// 年間まとめの各ページに載せる欄を作る。記録が無い欄は、値を空文字にして返す。
export function buildPageFields(summary: WrappedSummary, page: WrappedPageIndex): SummaryField[] {
  switch (page) {
    case 0:
      return buildOverviewFields(summary);
    case 1:
      return buildChatFields(summary);
    case 2:
      return buildVoiceFields(summary);
    case 3:
      return buildSocialFields(summary);
    case 4:
      return buildPresenceFields(summary);
    case 5:
      return buildBotFields(summary);
    case 6:
      return buildDeepDiveFields(summary);
  }
}
