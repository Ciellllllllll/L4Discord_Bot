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
import { buildPageFields, joinLines, type SummaryField } from "./wrappedPageFields.js";
import { formatDurationJa } from "./wrappedStatsMath.js";
import { WRAPPED_PAGE_COUNT, type WrappedPageIndex, type WrappedSummary } from "./wrappedTypes.js";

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

// 値が空の欄を除いてカードへ追加する。1つも残らないページには、記録が無いことを表示する。
function addVisibleFields(card: ComponentCardBuilder, fields: readonly SummaryField[]): void {
  const visibleFields = fields.filter((field) => field.value !== "");
  if (visibleFields.length === 0) {
    card.setDescription("このページに表示できる記録はまだありません。");
    return;
  }
  card.addFields(...visibleFields);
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

  addVisibleFields(card, buildPageFields(summary, page));
  // 表紙はタイプ診断が主役なので、記録の有無にかかわらず説明欄に出す。
  if (page === 0) {
    card.setDescription(`**あなたのタイプ：「${summary.archetypeTitle}」**\n${summary.archetypeReason}`);
  }
  return card;
}

// ページ表示と画像だけの返信で共通に使う、チャンネルへのシェアボタンを作る。
export function buildWrappedShareButton(year: number): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(`${WRAPPED_SHARE_PREFIX}${year}`)
    .setLabel("チャンネルにシェア")
    .setStyle(ButtonStyle.Success);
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
    buildWrappedShareButton(summary.year),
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

// チャンネルに公開シェアする画像カードを生成する。数字は画像の中にあるため、文字は題名とタイプだけにする。
export function buildWrappedImageSharePayload(
  summary: WrappedSummary,
  imageUrl: string,
): ComponentCardsPayload {
  const safeDisplayName = escapeMarkdown(summary.displayName, { maskedLink: true });
  const card = new ComponentCardBuilder()
    .setTitle(`${safeDisplayName} さんの ${summary.year}年まとめ`)
    .setDescription(`タイプ：「${summary.archetypeTitle}」`)
    .setImage(imageUrl);
  return componentCardsPayload([card]);
}

// 画像を作れなかったときに公開シェアする、文字だけのハイライトカード（Components v2）を生成する。
export function buildWrappedSharePayload(summary: WrappedSummary): ComponentCardsPayload {
  const safeDisplayName = escapeMarkdown(summary.displayName, { maskedLink: true });
  const topChannel = summary.topChannels[0]?.label;
  const topGame = summary.topGames[0]
    ? `${escapeMarkdown(summary.topGames[0].label, { maskedLink: true })}（${formatDurationJa(summary.topGames[0].count)}）`
    : null;
  const topPartner = summary.topVoicePartners[0]?.label ?? summary.topSocialPartners[0]?.label;
  // 記録がある行だけを公開カードに載せる
  const highlights = joinLines(
    summary.totalMessages > 0
      ? `メッセージ：**${summary.totalMessages.toLocaleString("ja-JP")}件**（${summary.totalChars.toLocaleString("ja-JP")}文字）`
      : "",
    summary.totalVoiceSeconds > 0 ? `VC滞在：**${formatDurationJa(summary.totalVoiceSeconds)}**` : "",
    summary.activeDays > 0
      ? `活動日数：**${summary.activeDays}日**（最長連続 ${summary.longestStreakDays}日）`
      : "",
    [
      topChannel ? `推しチャンネル：${topChannel}` : "",
      topPartner ? `一番絡んだ相手：${topPartner}` : "",
    ].filter((text) => text !== "").join(" / "),
    topGame ? `推しゲーム：${topGame}` : "",
  );

  const card = new ComponentCardBuilder()
    .setTitle(`${safeDisplayName} さんの ${summary.year}年まとめ`)
    .setDescription(`**タイプ：「${summary.archetypeTitle}」**\n${summary.archetypeReason}`)
    .setFooter({ text: `L4 Server Wrapped ${summary.year} • 公開シェア` });

  if (highlights !== "") {
    card.addFields({ name: "ハイライト", value: highlights });
  }
  if (summary.avatarUrl) {
    card.setThumbnail(summary.avatarUrl);
  }

  return componentCardsPayload([card]);
}
