import type { Message, SendableChannels } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import {
  isDiscordReplyWithoutHistoryError,
  isDiscordUnknownChannelOrNotFound,
} from "../../core/discordErrors.js";
import { buildNewModelsMessage, type NewModelGroup } from "./modelTrackerCards.js";
import type {
  ModelTrackerSetting,
  PostgresModelTrackerRepository,
} from "./modelTrackerRepository.js";
import { roleVendorId } from "./modelTrackerVendors.js";

// 通知先チャンネルを探した結果。deleted は送り直しても届かないので、通知をあきらめる。
type ChannelLookup =
  | { status: "found"; channel: SendableChannels }
  | { status: "deleted" }
  | { status: "unavailable"; error?: unknown };

async function fetchSendableChannel(
  ctx: Pick<CoreDeps, "client">,
  channelId: string,
): Promise<ChannelLookup> {
  let channel;
  try {
    channel = await ctx.client.channels.fetch(channelId);
  } catch (error) {
    // 権限不足や通信エラーは直る見込みがあるため、削除だけを見分ける
    if (isDiscordUnknownChannelOrNotFound(error)) {
      return { status: "deleted" };
    }
    return { status: "unavailable", error };
  }
  if (!channel || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable()) {
    return { status: "unavailable" };
  }
  return { status: "found", channel };
}

/** 設定された通知先チャンネルを探す。見つからないときは、理由をログに残す。 */
export async function findNotificationChannel(
  ctx: Pick<CoreDeps, "client" | "log">,
  { guildId, channelId }: ModelTrackerSetting,
): Promise<ChannelLookup> {
  const lookup = await fetchSendableChannel(ctx, channelId);
  if (lookup.status === "deleted") {
    ctx.log.warn(
      { guildId, channelId },
      "model tracker channel was deleted; notification skipped",
    );
  }
  if (lookup.status === "unavailable") {
    ctx.log.warn({ guildId, channelId, err: lookup.error }, "model tracker channel unavailable");
  }
  return lookup;
}

/**
 * LEAK の投稿への返信として、カードを送る。投稿が削除されていたら、Discord が普通の投稿として送る。
 * 通知先の設定後に「メッセージ履歴を読む」権限が外されると、返信だけが拒否され続ける。
 * 正式公開の通知が届かなくならないよう、そのときは返信をやめて1回だけ送り直す。
 */
async function sendReply(
  ctx: Pick<CoreDeps, "log">,
  channel: SendableChannels,
  message: ReturnType<typeof buildNewModelsMessage>,
  leakMessageId: string,
): Promise<Message> {
  try {
    const reply = { messageReference: leakMessageId, failIfNotExists: false };
    return await channel.send({ ...message, reply });
  } catch (error) {
    if (!isDiscordReplyWithoutHistoryError(error)) {
      throw error;
    }
    ctx.log.warn(
      { channelId: channel.id },
      "model tracker cannot reply without message history permission",
    );
    return channel.send(message);
  }
}

/**
 * 1社分の通知カード（設定があればロールのメンション付き）を1通送る。
 * 正式公開は、もとの LEAK の投稿への返信にする（投稿が無いか、返信の権限が無ければ、普通に送る）。
 * 返信先の読み書きに失敗しても、通知そのものは止めない。
 */
export async function sendGroup(
  ctx: Pick<CoreDeps, "log">,
  repo: PostgresModelTrackerRepository,
  setting: ModelTrackerSetting,
  channel: SendableChannels,
  group: NewModelGroup,
  discoveredAt: Date,
): Promise<"sent" | "failed" | "channelDeleted"> {
  const logBindings = { guildId: setting.guildId, channelId: setting.channelId };

  // ロールのメンションは、カードと同じメッセージに入れる（片方だけ届くことが無いように）
  const roleId = setting.vendorRoles.get(roleVendorId(group.vendor)) ?? null;
  const message = buildNewModelsMessage(group, discoveredAt, roleId);
  let leakMessageId: string | null = null;
  if (group.kind === "release") {
    try {
      leakMessageId = await repo.findLeakMessageId(setting, group.leakKeys);
    } catch (err) {
      ctx.log.warn({ ...logBindings, err }, "model tracker leak message lookup failed");
    }
  }

  let sentMessage;
  try {
    sentMessage = leakMessageId
      ? await sendReply(ctx, channel, message, leakMessageId)
      : await channel.send(message);
  } catch (sendError) {
    if (isDiscordUnknownChannelOrNotFound(sendError)) {
      ctx.log.warn(logBindings, "model tracker channel was deleted; notification skipped");
      return "channelDeleted";
    }
    ctx.log.warn({ ...logBindings, err: sendError }, "model tracker notification send failed");
    return "failed";
  }

  // 後で正式公開を返信できるように、LEAK の投稿を覚える
  if (group.kind === "leak") {
    const modelKeys = group.models.map((model) => model.key);
    try {
      await repo.saveLeakMessage(setting, sentMessage.id, modelKeys);
    } catch (err) {
      ctx.log.warn({ ...logBindings, err }, "model tracker leak message save failed");
    }
  }
  return "sent";
}
