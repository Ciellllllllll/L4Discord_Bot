import {
  ActionRowBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonBuilder,
  type ButtonInteraction,
  type GuildMember,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import { isAdmin } from "../../core/permission.js";
import { TtlStore } from "../../core/ttlStore.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import { buildWrappedSummary } from "./wrappedAggregator.js";
import { getJstDateParts } from "./wrappedMessageAnalyzer.js";
import {
  WRAPPED_OPEN_PREFIX,
  WRAPPED_PAGE_PREFIX,
  WRAPPED_SELECT_PREFIX,
  WRAPPED_SHARE_PREFIX,
  buildWrappedLauncherPanelPayload,
  buildWrappedPersonalReplyPayload,
  buildWrappedShareButton,
} from "./wrappedUi.js";
import { buildWrappedShareMessage } from "./wrappedShareMessage.js";
import { WRAPPED_PAGE_COUNT, type WrappedDeps, type WrappedPageIndex, type WrappedSummary } from "./wrappedTypes.js";

const MIN_WRAPPED_YEAR = 2020;
const MAX_WRAPPED_YEAR = 2100;
// 最後の操作からこの時間が過ぎるまでは、同じ集計結果を見せ続ける。
const SUMMARY_CACHE_TTL_MS = 30 * 60 * 1000;
const SHARE_COOLDOWN_MS = 30 * 1000;
// 詳しい記録を年末に始めた年なので、空欄の多いページは見せず、画像とシェアボタンだけを返す。
const IMAGE_ONLY_YEAR = 2026;

const summaryCache = new TtlStore<WrappedSummary>(SUMMARY_CACHE_TTL_MS, () => Date.now());
const shareCooldown = new TtlStore<true>(SHARE_COOLDOWN_MS);

// 閲覧の途中で数字が変わらないよう、最初に開いたときの集計結果をページ切替とシェアでも使う。
async function getOrBuildWrappedSummary(
  deps: WrappedDeps,
  params: { guildId: string; userId: string; displayName: string; avatarUrl: string | null; year: number },
): Promise<WrappedSummary> {
  const cacheKey = `${params.guildId}:${params.userId}:${params.year}`;
  const cached = summaryCache.get(cacheKey);
  if (cached) {
    summaryCache.touch(cacheKey);
    return { ...cached, displayName: params.displayName, avatarUrl: params.avatarUrl };
  }
  const fresh = await buildWrappedSummary(deps, params);
  summaryCache.set(cacheKey, fresh);
  return fresh;
}

function parseYear(raw: string | undefined): number {
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= MIN_WRAPPED_YEAR && parsed <= MAX_WRAPPED_YEAR) {
    return parsed;
  }
  return getJstDateParts(new Date()).year;
}

function parsePageIndex(raw: string | undefined): WrappedPageIndex {
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed < WRAPPED_PAGE_COUNT) {
    return parsed as WrappedPageIndex;
  }
  return 0;
}

// 管理者用 /show コマンド：Components v2 の年間まとめパネルをチャンネルへ送信する。
export async function handleShowCommand(
  interaction: SlashCommandInteraction,
  deps: WrappedDeps,
  member: GuildMember | null,
): Promise<void> {
  if (!isAdmin(member, deps.config)) {
    await interaction.reply({
      content: "このコマンドは管理者のみ実行できます。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const requestedYear = interaction.options.getInteger("year");
  const year = requestedYear ?? getJstDateParts(new Date()).year;
  const payload = buildWrappedLauncherPanelPayload(year);

  const channel = interaction.channel;
  if (!channel || !("send" in channel)) {
    await interaction.reply(payload);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await channel.send(payload);
  await interaction.editReply({
    content: `${year}年まとめパネルを送信しました。`,
  });
}

// まとめを見る・ページ切替・チャンネルシェアの各ボタンを処理する。
export async function handleWrappedButton(
  interaction: ButtonInteraction,
  deps: WrappedDeps,
): Promise<boolean> {
  const { customId } = interaction;
  const openSuffix = getCustomIdSuffix(customId, WRAPPED_OPEN_PREFIX);
  const pageSuffix = getCustomIdSuffix(customId, WRAPPED_PAGE_PREFIX);
  const shareSuffix = getCustomIdSuffix(customId, WRAPPED_SHARE_PREFIX);

  if (openSuffix === null && pageSuffix === null && shareSuffix === null) {
    return false;
  }

  if (!interaction.guildId || interaction.guildId !== deps.config.GUILD_ID) {
    await interaction.reply({ content: "このサーバーでは利用できません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const displayName = interaction.member && "displayName" in interaction.member
    ? String(interaction.member.displayName)
    : interaction.user.displayName;
  const avatarUrl = interaction.user.displayAvatarURL({ size: 256 });

  if (openSuffix !== null) {
    const year = parseYear(openSuffix);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const summary = await getOrBuildWrappedSummary(deps, {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      displayName,
      avatarUrl,
      year,
    });
    if (year === IMAGE_ONLY_YEAR) {
      const { files } = await buildWrappedShareMessage(deps, {
        guild: interaction.guild,
        summary,
        avatarUrl,
        canAttachFiles: interaction.appPermissions.has(PermissionFlagsBits.AttachFiles),
      });
      // 画像を作れなかったときは files が無いので、下の通常のページ表示に切り替える
      if (files) {
        const shareRow = new ActionRowBuilder<ButtonBuilder>().addComponents(buildWrappedShareButton(year));
        await interaction.editReply({ files, components: [shareRow] });
        return true;
      }
    }
    await interaction.editReply(buildWrappedPersonalReplyPayload(summary, 0));
    return true;
  }

  if (pageSuffix !== null) {
    const [yearRaw, pageRaw] = pageSuffix.split(":");
    const year = parseYear(yearRaw);
    const page = parsePageIndex(pageRaw);
    await interaction.deferUpdate();
    const summary = await getOrBuildWrappedSummary(deps, {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      displayName,
      avatarUrl,
      year,
    });
    await interaction.editReply(buildWrappedPersonalReplyPayload(summary, page));
    return true;
  }

  if (shareSuffix === null) {
    return false;
  }

  // シェアボタン：送信権限と連投クールダウンを確認してから公開ハイライトカードを送信する。
  const channel = interaction.channel;
  const requiredPerm = channel?.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (!interaction.memberPermissions?.has(requiredPerm)) {
    await interaction.reply({
      content: "このチャンネルでメッセージ送信権限がないためシェアできません。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const cooldownKey = `${interaction.guildId}:${interaction.user.id}`;
  if (shareCooldown.get(cooldownKey)) {
    await interaction.reply({
      content: "シェアは30秒に1回までです。少し待ってから再度お試しください。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  // 連打によるすり抜けを防ぐため、最初の await より前にクールダウンを記録する。
  shareCooldown.set(cooldownKey, true);

  const year = parseYear(shareSuffix);
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const summary = await getOrBuildWrappedSummary(deps, {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      displayName,
      avatarUrl,
      year,
    });
    if (!channel || !("send" in channel)) {
      shareCooldown.delete(cooldownKey);
      await interaction.editReply({ content: "このチャンネルにはシェアできませんでした。" });
      return true;
    }
    const shareMessage = await buildWrappedShareMessage(deps, {
      guild: interaction.guild,
      summary,
      avatarUrl,
      canAttachFiles: interaction.appPermissions.has(PermissionFlagsBits.AttachFiles),
    });
    await channel.send({
      ...shareMessage,
      allowedMentions: { parse: [] },
    });
    await interaction.editReply({ content: `${year}年まとめをチャンネルにシェアしました！` });
    return true;
  } catch (err) {
    shareCooldown.delete(cooldownKey);
    throw err;
  }
}

// ページ選択セレクトメニューを処理する。
export async function handleWrappedStringSelect(
  interaction: StringSelectMenuInteraction,
  deps: WrappedDeps,
): Promise<boolean> {
  const yearSuffix = getCustomIdSuffix(interaction.customId, WRAPPED_SELECT_PREFIX);
  if (yearSuffix === null) {
    return false;
  }
  if (!interaction.guildId || interaction.guildId !== deps.config.GUILD_ID) {
    await interaction.reply({ content: "このサーバーでは利用できません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const year = parseYear(yearSuffix);
  const page = parsePageIndex(interaction.values[0]);
  const displayName = interaction.member && "displayName" in interaction.member
    ? String(interaction.member.displayName)
    : interaction.user.displayName;
  const avatarUrl = interaction.user.displayAvatarURL({ size: 256 });

  await interaction.deferUpdate();
  const summary = await getOrBuildWrappedSummary(deps, {
    guildId: interaction.guildId,
    userId: interaction.user.id,
    displayName,
    avatarUrl,
    year,
  });
  await interaction.editReply(buildWrappedPersonalReplyPayload(summary, page));
  return true;
}
