import type { Interaction, Message } from "discord.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { analyzeDiscordMessage, getJstDateParts } from "./wrappedMessageAnalyzer.js";
import {
  incrementWrappedMetricCounters,
  insertWrappedInteractionEvent,
  insertWrappedMessageStats,
  insertWrappedRawEvent,
} from "./wrappedRepository.js";
import type { WrappedSessionTracker } from "./wrappedSessionTracker.js";
import { runWrappedTransaction } from "./wrappedTransaction.js";
import type { MetricCounterDelta, WrappedDeps } from "./wrappedTypes.js";

// メッセージログ除外チャンネル設定を確認する。
export async function isWrappedChannelExcluded(
  deps: WrappedDeps,
  guildId: string,
  channelId: string,
  parentId: string | null,
): Promise<boolean> {
  const settings = await getGuildSettingsData(deps.db, guildId);
  const excluded = settings.message_log_excluded_channel_ids ?? [];
  return excluded.includes(channelId) || (parentId !== null && excluded.includes(parentId));
}

// messageCreate の全特徴量・多次元カウンタ・生イベントを記録する。
export async function recordMessageCreateTelemetry(
  deps: WrappedDeps,
  tracker: WrappedSessionTracker,
  message: Message,
): Promise<void> {
  if (message.guildId !== deps.config.GUILD_ID || message.author.bot || message.system) {
    return;
  }

  tracker.clearTypingForMessage(message.author.id, message.channelId);

  const isThread = message.channel.isThread();
  const parentChannelId = isThread
    ? message.channel.parentId
    : ("parentId" in message.channel ? message.channel.parentId : null);
  const excluded = await isWrappedChannelExcluded(deps, message.guildId, message.channelId, parentChannelId);
  if (excluded) {
    // 除外チャンネルは message_logs と基準を揃え、本文由来データを含め記録しない。
    return;
  }

  const analysis = analyzeDiscordMessage(message);
  const year = analysis.yearJst;
  const userId = message.author.id;
  const guildId = message.guildId;
  const safeAnalysis = analysis;
  const safeSnippet = message.content ?? "";

  let replyToUserId: string | null = message.mentions.repliedUser?.id ?? null;
  let replyLatencySec: number | null = null;
  const replyToMessageId = message.reference?.messageId ?? null;
  if (replyToMessageId) {
    const referenced = message.channel.messages.cache.get(replyToMessageId);
    if (referenced) {
      if (!replyToUserId) {
        replyToUserId = referenced.author.id;
      }
      replyLatencySec = Math.max(0, Math.floor((message.createdTimestamp - referenced.createdTimestamp) / 1000));
    }
  }

  const deltas: MetricCounterDelta[] = [
    { guildId, year, userId, metricKey: "msg:channel", dimensionKey: message.channelId, countDelta: 1, valueDelta: safeAnalysis.charCount },
    { guildId, year, userId, metricKey: "msg:hour", dimensionKey: String(safeAnalysis.hourJst) },
    { guildId, year, userId, metricKey: "msg:weekday", dimensionKey: String(safeAnalysis.weekdayJst) },
    { guildId, year, userId, metricKey: "msg:month", dimensionKey: String(safeAnalysis.monthJst) },
    { guildId, year, userId, metricKey: "msg:date", dimensionKey: safeAnalysis.dateJst },
  ];

  if (parentChannelId) {
    deltas.push({ guildId, year, userId, metricKey: "msg:category_or_parent", dimensionKey: parentChannelId });
  }
  for (const domain of safeAnalysis.domains) {
    deltas.push({ guildId, year, userId, metricKey: "msg:domain", dimensionKey: domain });
  }
  for (const extension of safeAnalysis.attachmentExtensions) {
    deltas.push({ guildId, year, userId, metricKey: "msg:attachment_ext", dimensionKey: extension });
  }
  for (const emoji of safeAnalysis.emojis) {
    deltas.push({ guildId, year, userId, metricKey: "msg:emoji", dimensionKey: emoji });
  }
  for (const mentionedUserId of safeAnalysis.mentionedUserIds) {
    deltas.push({ guildId, year, userId, metricKey: "social:mention_to", dimensionKey: mentionedUserId });
    deltas.push({ guildId, year, userId: mentionedUserId, metricKey: "social:mention_from", dimensionKey: userId });
  }
  if (replyToUserId && replyToUserId !== userId) {
    deltas.push({
      guildId,
      year,
      userId,
      metricKey: "social:reply_to",
      dimensionKey: replyToUserId,
      countDelta: 1,
      valueDelta: replyLatencySec ?? 0,
    });
    deltas.push({ guildId, year, userId: replyToUserId, metricKey: "social:reply_from", dimensionKey: userId });
  }

  // メッセージ行だけ残ると再受信が重複扱いになりカウンターが欠けるため、3つの書き込みを1つにまとめる。
  await runWrappedTransaction(deps.mainPgPool, async (client) => {
    const inserted = await insertWrappedMessageStats(client, {
      messageId: message.id,
      guildId,
      userId,
      channelId: message.channelId,
      parentChannelId,
      isThread,
      messageType: String(message.type),
      contentSnippet: safeSnippet,
      replyToMessageId,
      replyToUserId,
      replyLatencySec,
      createdAt: message.createdAt,
      analysis: safeAnalysis,
    });
    if (!inserted) {
      // 同一メッセージの重複受信時はカウンタの二重加算を防ぐ。
      return;
    }

    await incrementWrappedMetricCounters(client, deltas);
    await insertWrappedRawEvent(client, {
      guildId,
      year,
      eventType: "message_create",
      userId,
      targetUserId: replyToUserId,
      channelId: message.channelId,
      messageId: message.id,
      occurredAt: message.createdAt,
      payload: {
        charCount: safeAnalysis.charCount,
        attachmentCount: safeAnalysis.attachmentCount,
        urlCount: safeAnalysis.urlCount,
        emojiCount: safeAnalysis.emojis.length,
        stickerCount: safeAnalysis.stickerCount,
        isThread,
      },
    });
  });
}

// スラッシュコマンド・ボタン・セレクト・モーダルの操作テレメトリを記録する。
export async function recordInteractionTelemetry(
  deps: WrappedDeps,
  interaction: Interaction,
): Promise<void> {
  const targetGuildId = deps.config.GUILD_ID;
  if (interaction.guildId !== targetGuildId || interaction.user.bot) {
    return;
  }
  if (interaction.channelId) {
    const parentId = interaction.channel && "parentId" in interaction.channel ? interaction.channel.parentId : null;
    if (await isWrappedChannelExcluded(deps, targetGuildId, interaction.channelId, parentId)) {
      return;
    }
  }

  const now = new Date();
  const jst = getJstDateParts(now);
  let kind = "other";
  let commandName = "";
  let subcommandName = "";
  let customId = "";

  if (interaction.isChatInputCommand()) {
    kind = "slash";
    commandName = interaction.commandName;
    try {
      subcommandName = interaction.options.getSubcommand(false) ?? "";
    } catch {
      subcommandName = "";
    }
  } else if (interaction.isButton()) {
    kind = "button";
    customId = interaction.customId;
  } else if (interaction.isAnySelectMenu()) {
    kind = "select";
    customId = interaction.customId;
  } else if (interaction.isModalSubmit()) {
    kind = "modal";
    customId = interaction.customId;
  } else if (interaction.isContextMenuCommand()) {
    kind = "context_menu";
    commandName = interaction.commandName;
  }

  const deltas: MetricCounterDelta[] = [
    { guildId: targetGuildId, year: jst.year, userId: interaction.user.id, metricKey: "interaction:kind", dimensionKey: kind },
  ];
  if (commandName) {
    deltas.push({ guildId: targetGuildId, year: jst.year, userId: interaction.user.id, metricKey: "cmd:name", dimensionKey: commandName });
  }
  if (customId) {
    const prefix = customId.split(":")[0] ?? customId.slice(0, 32);
    deltas.push({ guildId: targetGuildId, year: jst.year, userId: interaction.user.id, metricKey: "component:prefix", dimensionKey: prefix });
  }

  // 生イベントとカウンターの片方だけ残らないよう、2つの書き込みを1つにまとめる。
  await runWrappedTransaction(deps.mainPgPool, async (client) => {
    await insertWrappedInteractionEvent(client, {
      guildId: targetGuildId,
      year: jst.year,
      userId: interaction.user.id,
      channelId: interaction.channelId,
      interactionKind: kind,
      commandName,
      subcommandName,
      customId,
      occurredAt: now,
      meta: {},
    });
    await incrementWrappedMetricCounters(client, deltas);
  });
}
