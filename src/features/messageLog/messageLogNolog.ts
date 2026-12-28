import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import type { Channel, Message } from "discord.js";

import type { Kysely } from "kysely";
import type pino from "pino";
import type { Database } from "../../core/db/types.js";
import type { CoreDeps } from "../../core/deps.js";
import { updateGuildSettingsData } from "../../core/guildSettings.js";
import { isAdmin } from "../../core/permission.js";

// タイトルは「ログ対象切り替え」（Embed 見出しとして大きく表示）。チャンネル・実行者は <#…> / <@…> でリンク表示。括弧は使わない

export function buildNologToggleEmbed(opts: {
  nowExcluded: boolean;
  channelId: string;
  executorUserId: string;
}): ComponentCardBuilder {
  const channelMention = `<#${opts.channelId}>`;
  const executorMention = `<@${opts.executorUserId}>`;
  const summaryLine = opts.nowExcluded
    ? "このチャンネルはログ記録の対象外に切り替わりました。"
    : "このチャンネルはログ記録の対象として再度有効になりました。";
  return new ComponentCardBuilder()
    .setTitle("ログ対象切り替え")
    .setDescription(
      `${summaryLine}\n\n` + `対象チャンネル：${channelMention}\n` + `実行者：${executorMention}`,
    );
}

// message_log_excluded_channel_ids をトグル。戻り値の nowExcluded はトグル後に当該チャンネルが除外リストに含まれるか。

export async function toggleMessageLogExcludedForChannel(
  db: Kysely<Database>,
  guildId: string,
  channelId: string,
): Promise<{ nowExcluded: boolean }> {
  const saved = await updateGuildSettingsData(db, guildId, (current) => {
    const next = [...(current.message_log_excluded_channel_ids ?? [])];
    const idx = next.indexOf(channelId);
    if (idx >= 0) {
      next.splice(idx, 1);
    } else {
      next.push(channelId);
    }
    return { message_log_excluded_channel_ids: next };
  });
  const next = saved.message_log_excluded_channel_ids ?? [];
  return { nowExcluded: next.includes(channelId) };
}

export async function runNologToggleAndBuildEmbed(
  db: Kysely<Database>,
  guildId: string,
  channelId: string,
  executorUserId: string,
): Promise<ComponentCardBuilder> {
  const { nowExcluded } = await toggleMessageLogExcludedForChannel(db, guildId, channelId);
  return buildNologToggleEmbed({ nowExcluded, channelId, executorUserId });
}

// ボイス／テキスト等、send 可能なチャンネルへ Embed を送る

export async function trySendNologEmbedInChannel(
  channel: Channel,
  embed: ComponentCardBuilder,
  log: pino.Logger,
  executorUserId?: string,
): Promise<void> {
  try {
    if (channel.isTextBased() && !channel.isDMBased()) {
      await channel.send({
        ...componentCardsPayload([embed]),
        ...(executorUserId ? { allowedMentions: { users: [executorUserId] } } : {}),
      });
    }
  } catch (e) {
    log.warn({ err: String(e) }, "nolog embed channel.send failed");
  }
}

// !nolog プレフィックスコマンドでチャンネルのログ除外設定を切り替える。
export async function handleNologPrefixCommand(
  message: Message,
  ctx: Pick<CoreDeps, "config" | "db" | "log">,
): Promise<boolean> {
  // 実行場所と管理者権限を確認する。
  if (!message.guildId || !message.channelId) {
    await message.reply("ギルド内のチャンネルでのみ使用できます。");
    return true;
  }
  if (!message.member) {
    await message.reply("メンバー情報を取得できませんでした。");
    return true;
  }
  if (!isAdmin(message.member, ctx.config)) {
    await message.reply("このコマンドは管理者のみ使用できます。");
    ctx.log.info(
      { command: "nolog", userId: message.author.id, outcome: "not_admin" },
      "prefix command",
    );
    return true;
  }

  // ログ除外設定を切り替え、結果カードを送信して元メッセージを削除する。
  const embed = await runNologToggleAndBuildEmbed(
    ctx.db,
    message.guildId,
    message.channelId,
    message.author.id,
  );
  const channel = message.channel;
  try {
    if (channel.isTextBased() && !channel.isDMBased()) {
      await channel.send({
        ...componentCardsPayload([embed]),
        allowedMentions: { users: [message.author.id] },
      });
    }
    await message.delete().catch((err) => {
      ctx.log.warn({ err: String(err) }, "nolog command message delete failed");
    });
  } catch (e) {
    ctx.log.warn({ err: String(e) }, "nolog embed send failed");
    await message
      .reply("埋め込みの送信に失敗しました。設定は反映済みの場合があります。")
      .catch(() => undefined);
  }
  ctx.log.info(
    { command: "nolog", userId: message.author.id, channelId: message.channelId },
    "prefix command",
  );
  return true;
}
