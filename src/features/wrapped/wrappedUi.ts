import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  escapeMarkdown,
} from "discord.js";
import {
  ComponentCardBuilder,
  componentCardsPayload,
  type ComponentCardsPayload,
} from "../../core/componentCard.js";
import { formatBytesJa, formatDurationJa } from "./wrappedStatsMath.js";
import { WRAPPED_PAGE_COUNT, type RankedEntry, type WrappedPageIndex, type WrappedSummary } from "./wrappedTypes.js";

const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"] as const;

const PAGE_TITLES: readonly { label: string; description: string }[] = [
  { label: "1. 総合サマリー＆タイプ診断", description: "1年間の総まとめと活動タイプ" },
  { label: "2. チャット詳細", description: "発言数・推しチャンネル・口癖・バズ投稿" },
  { label: "3. VC・通話詳細", description: "通話時間・配信/ミュート・一緒に話した相手" },
  { label: "4. 交流・スタンプ", description: "絵文字・リアクション・一番絡んだ相手" },
  { label: "5. ゲーム・オンライン", description: "プレイしたゲーム・Spotify・オンライン時間" },
  { label: "6. L4 Bot & おもしろ記録", description: "コマンド・入力キャンセル・プロフ変化" },
  { label: "7. 深掘りデータ", description: "時間帯・月別推移・収集指標数" },
];

export const WRAPPED_OPEN_PREFIX = "wrapped:open:";
export const WRAPPED_PAGE_PREFIX = "wrapped:page:";
export const WRAPPED_SELECT_PREFIX = "wrapped:select:";
export const WRAPPED_SHARE_PREFIX = "wrapped:share:";

function formatRankList(
  entries: readonly RankedEntry[],
  unit: string,
  formatter?: (value: number) => string,
  escapeLabel = false,
): string {
  if (entries.length === 0) {
    return "記録なし";
  }
  return entries
    .map((entry, index) => {
      const displayValue = formatter ? formatter(entry.count) : `${entry.count.toLocaleString("ja-JP")}${unit}`;
      const label = escapeLabel ? escapeMarkdown(entry.label, { maskedLink: true }) : entry.label;
      return `${index + 1}. ${label} — **${displayValue}**`;
    })
    .join("\n");
}

function buildMiniBarChart(values: readonly number[], labels: readonly string[]): string {
  const max = Math.max(...values, 1);
  return values
    .map((value, index) => {
      const filled = Math.round((value / max) * 8);
      const bar = "█".repeat(filled) + "░".repeat(8 - filled);
      return `\`${labels[index]}\` ${bar} ${value.toLocaleString("ja-JP")}`;
    })
    .join("\n");
}

// 管理者が /show で送信する Components v2 パネルを生成する。
export function buildWrappedLauncherPanelPayload(year: number): ComponentCardsPayload {
  const card = new ComponentCardBuilder()
    .setTitle(`${year}年まとめ`)
    .setDescription("あなたのL4サーバーでの1年間のまとめ")
    .setFooter({ text: `L4 Server Wrapped ${year}` });

  const openButton = new ButtonBuilder()
    .setCustomId(`${WRAPPED_OPEN_PREFIX}${year}`)
    .setLabel("まとめを見る")
    .setStyle(ButtonStyle.Primary);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(openButton);
  return componentCardsPayload([card], [row]);
}

function buildSummaryPageCard(summary: WrappedSummary, page: WrappedPageIndex): ComponentCardBuilder {
  const safeDisplayName = escapeMarkdown(summary.displayName, { maskedLink: true });
  const card = new ComponentCardBuilder()
    .setAuthor({ name: `${safeDisplayName} さんの ${summary.year}年まとめ` })
    .setTitle(PAGE_TITLES[page]!.label)
    .setFooter({ text: `ページ ${page + 1} / ${WRAPPED_PAGE_COUNT} • L4 Server Wrapped ${summary.year}` });

  if (summary.avatarUrl) {
    card.setThumbnail(summary.avatarUrl);
  }

  if (page === 0) {
    const rankText = summary.serverRank !== null
      ? `**#${summary.serverRank}** / ${summary.totalActiveMembers}人（上位 ${summary.topPercentile}%）`
      : "集計対象外";
    card
      .setDescription(`**あなたのタイプ：「${summary.archetypeTitle}」**\n${summary.archetypeReason}`)
      .addFields(
        { name: "総メッセージ数", value: `**${summary.totalMessages.toLocaleString("ja-JP")}** 件` },
        { name: "総VC滞在時間", value: `**${formatDurationJa(summary.totalVoiceSeconds)}**` },
        {
          name: "活動日数・ストリーク",
          value: `活動日数 **${summary.activeDays}日** / 最長連続 **${summary.longestStreakDays}日** / 最長無言 **${summary.longestSilenceDays}日**`,
        },
        { name: "サーバー内順位（発言数）", value: rankText },
      );
    return card;
  }

  if (page === 1) {
    const peakHourText = summary.peakHourJst !== null ? `${summary.peakHourJst}時台` : "記録なし";
    const peakWeekdayText = summary.peakWeekdayJst !== null ? `${WEEKDAY_LABELS[summary.peakWeekdayJst]}曜日` : "記録なし";
    const buzzText = summary.buzzMessage
      ? `リアクション **${summary.buzzMessage.reactionCount}件**\n> ${escapeMarkdown(summary.buzzMessage.snippet, { maskedLink: true })}\nhttps://discord.com/channels/${summary.guildId}/${summary.buzzMessage.channelId}/${summary.buzzMessage.messageId}`
      : "まだリアクション付きの投稿記録がありません";

    card.addFields(
      {
        name: "文字数・ボリューム",
        value: `合計 **${summary.totalChars.toLocaleString("ja-JP")}文字**（平均 ${summary.avgChars}文字 / 最長 ${summary.maxChars}文字）\n編集 ${summary.editCount}回 / 削除 ${summary.deleteCount}回`,
      },
      {
        name: "活動ピーク・深夜率",
        value: `最も活発：**${peakHourText}**・**${peakWeekdayText}** / 深夜(0-5時)発言：**${summary.lateNightMessages.toLocaleString("ja-JP")}件**`,
      },
      { name: "推しチャンネル TOP3", value: formatRankList(summary.topChannels, "件") },
      { name: "口癖・頻出ワード TOP5", value: formatRankList(summary.topWords, "回", undefined, true) },
      { name: "年間バズ発言", value: buzzText },
    );
    return card;
  }

  if (page === 2) {
    card.addFields(
      {
        name: "通話ボリューム",
        value: `合計 **${formatDurationJa(summary.totalVoiceSeconds)}**（参加 ${summary.voiceSessionCount}回 / 最長連続 ${formatDurationJa(summary.longestVoiceSeconds)}）`,
      },
      {
        name: "VC詳細ステータス",
        value: `画面共有 **${formatDurationJa(summary.streamSeconds)}** / カメラ **${formatDurationJa(summary.cameraSeconds)}**\nマイクミュート **${formatDurationJa(summary.selfMuteSeconds)}** / スピーカーミュート **${formatDurationJa(summary.selfDeafSeconds)}**\nぼっちVC **${formatDurationJa(summary.soloVoiceSeconds)}** / 移動 ${summary.voiceMoveCount}回`,
      },
      { name: "一番いたVCチャンネル TOP3", value: formatRankList(summary.topVoiceChannels, "", formatDurationJa) },
      { name: "一番長く一緒に通話した相手 TOP5", value: formatRankList(summary.topVoicePartners, "", formatDurationJa) },
    );
    return card;
  }

  if (page === 3) {
    const fastestText = summary.fastestReactionSec !== null ? `${summary.fastestReactionSec}秒` : "記録なし";
    card.addFields(
      {
        name: "リアクション記録",
        value: `付けた：**${summary.reactionsGiven.toLocaleString("ja-JP")}回** / もらった：**${summary.reactionsReceived.toLocaleString("ja-JP")}回** / 外した：${summary.reactionsRemoved}回\n最速リアクション：**${fastestText}**`,
      },
      {
        name: "リプライ・メンション",
        value: `リプライ送信 ${summary.repliesSent}回（被 ${summary.repliesReceived}回） / メンション送信 ${summary.mentionsSent}回（被 ${summary.mentionsReceived}回）`,
      },
      { name: "よく使った絵文字・スタンプ TOP5", value: formatRankList(summary.topEmojis, "回") },
      { name: "一番絡んだ相手 TOP3", value: formatRankList(summary.topSocialPartners, "pt") },
    );
    return card;
  }

  if (page === 4) {
    card.addFields(
      {
        name: "オンライン状態（Presence）",
        value: `オンライン **${formatDurationJa(summary.onlineSeconds)}** / 退席中 **${formatDurationJa(summary.idleSeconds)}** / 取り込み中 **${formatDurationJa(summary.dndSeconds)}**\nカスタムステータス変更：${summary.customStatusChanges}回`,
      },
      { name: "一番遊んだゲーム・アプリ TOP5", value: formatRankList(summary.topGames, "", formatDurationJa, true) },
      { name: "Spotify よく聴いたアーティスト TOP5", value: formatRankList(summary.topSpotifyArtists, "回", undefined, true) },
      { name: "Spotify よく聴いた曲 TOP5", value: formatRankList(summary.topSpotifyTracks, "回", undefined, true) },
    );
    return card;
  }

  if (page === 5) {
    card.addFields(
      {
        name: "Bot操作・コマンド",
        value: `総操作 **${summary.totalInteractions.toLocaleString("ja-JP")}回**（スラッシュ ${summary.slashCommandCount}回 / ボタン ${summary.buttonClickCount}回）\nAI(/q)：${summary.aiQueryCount}回 / 川柳：**${summary.senryuCount}句** / /afk：${summary.afkCount}回 / /bokeru：${summary.bokeruCount}回 / 人狼：${summary.werewolfCount}回 / 処刑投票：${summary.executionVoteCount}回`,
      },
      { name: "よく使ったコマンド TOP5", value: formatRankList(summary.topCommands, "回") },
      {
        name: "おもしろ・裏行動記録",
        value: `入力中表示：**${summary.typingStartedCount}回**（送らず消した：**${summary.typingAbandonedCount}回**）\nニックネーム変更：${summary.nicknameChangeCount}回 / ロール変動：${summary.roleChangeCount}回 / タイムアウト：**${summary.timeoutCount}回**\nスレッド作成：${summary.threadCreatedCount}回 / 投票：${summary.pollVoteCount}回 / 招待作成：${summary.inviteCreatedCount}回`,
      },
    );
    return card;
  }

  // Page 6: 深掘りデータ
  const hourBuckets = [0, 0, 0, 0, 0, 0];
  for (let hour = 0; hour < 24; hour += 1) {
    hourBuckets[Math.floor(hour / 4)]! += summary.hourlyMessages[hour] ?? 0;
  }
  const hourChart = buildMiniBarChart(hourBuckets, ["00-03", "04-07", "08-11", "12-15", "16-19", "20-23"]);
  const monthChart = buildMiniBarChart(
    summary.monthlyMessages,
    ["01月", "02月", "03月", "04月", "05月", "06月", "07月", "08月", "09月", "10月", "11月", "12月"],
  );

  card.addFields(
    { name: "時間帯別メッセージ分布（JST）", value: hourChart },
    { name: "月別メッセージ推移", value: monthChart },
    {
      name: "添付・共有メディア",
      value: `添付合計 **${summary.attachmentCount}件（${formatBytesJa(summary.attachmentBytes)}）** / 画像 ${summary.imageCount} / 動画 ${summary.videoCount} / 音声 ${summary.audioCount} / GIF ${summary.gifCount} / ステッカー ${summary.stickerCount} / URL ${summary.urlCount}`,
    },
    { name: "よく共有したドメイン TOP5", value: formatRankList(summary.topDomains, "回", undefined, true) },
    {
      name: "テレメトリ記録ボリューム",
      value: `記録イベント総数 **${summary.rawEventCount.toLocaleString("ja-JP")}件** / 集計ディメンション数 **${summary.distinctMetricDimensions.toLocaleString("ja-JP")}種**\n過去ログ合算：メッセージ ${summary.legacyMessagesMerged.toLocaleString("ja-JP")}件 / VC ${formatDurationJa(summary.legacyVoiceSecondsMerged)}`,
    },
  );
  return card;
}

// ユーザー本人向けの Components v2 ページめくりまとめを生成する（deferReply(Ephemeral) 後の editReply 用）。
export function buildWrappedPersonalReplyPayload(
  summary: WrappedSummary,
  page: WrappedPageIndex,
): ComponentCardsPayload {
  const card = buildSummaryPageCard(summary, page);
  const prevPage = ((page - 1 + WRAPPED_PAGE_COUNT) % WRAPPED_PAGE_COUNT) as WrappedPageIndex;
  const nextPage = ((page + 1) % WRAPPED_PAGE_COUNT) as WrappedPageIndex;

  const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${WRAPPED_PAGE_PREFIX}${summary.year}:${prevPage}`)
      .setLabel("◀ 前へ")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${WRAPPED_PAGE_PREFIX}${summary.year}:${nextPage}`)
      .setLabel("次へ ▶")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${WRAPPED_SHARE_PREFIX}${summary.year}`)
      .setLabel("チャンネルにシェア")
      .setStyle(ButtonStyle.Success),
  );

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(`${WRAPPED_SELECT_PREFIX}${summary.year}`)
    .setPlaceholder("見たいページを直接選ぶ")
    .addOptions(
      PAGE_TITLES.map((item, index) => ({
        label: item.label,
        description: item.description,
        value: String(index),
        default: index === page,
      })),
    );
  const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

  return componentCardsPayload([card], [navRow, selectRow]);
}

// チャンネルに公開シェアするハイライトカード（Components v2）を生成する。
export function buildWrappedSharePayload(summary: WrappedSummary): ComponentCardsPayload {
  const safeDisplayName = escapeMarkdown(summary.displayName, { maskedLink: true });
  const topChannel = summary.topChannels[0]?.label ?? "記録なし";
  const topGame = summary.topGames[0]
    ? `${escapeMarkdown(summary.topGames[0].label, { maskedLink: true })}（${formatDurationJa(summary.topGames[0].count)}）`
    : "記録なし";
  const topPartner = summary.topVoicePartners[0]?.label ?? summary.topSocialPartners[0]?.label ?? "記録なし";

  const card = new ComponentCardBuilder()
    .setTitle(`${safeDisplayName} さんの ${summary.year}年まとめ`)
    .setDescription(`**タイプ：「${summary.archetypeTitle}」**\n${summary.archetypeReason}`)
    .addFields(
      {
        name: "ハイライト",
        value: [
          `メッセージ：**${summary.totalMessages.toLocaleString("ja-JP")}件**（${summary.totalChars.toLocaleString("ja-JP")}文字）`,
          `VC滞在：**${formatDurationJa(summary.totalVoiceSeconds)}**`,
          `活動日数：**${summary.activeDays}日**（最長連続 ${summary.longestStreakDays}日）`,
          `推しチャンネル：${topChannel} / 一番絡んだ相手：${topPartner}`,
          `推しゲーム：${topGame}`,
        ].join("\n"),
      },
    )
    .setFooter({ text: `L4 Server Wrapped ${summary.year} • 公開シェア` });

  if (summary.avatarUrl) {
    card.setThumbnail(summary.avatarUrl);
  }

  return componentCardsPayload([card]);
}
