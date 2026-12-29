import type { Message, PartialMessage } from "discord.js";
import type { BotContext } from "./context.js";
import type { createRuntimeResourceLifecycle } from "./runtimeLifecycle.js";
import type { RuntimeHandlerHandle } from "./runtimeLifecycle.js";
import type { UtilitiesMessageBundle } from "../features/utilities/utilitiesMessage.js";
import { respondToInteractionError } from "./interactionErrors.js";
import { initializeJapaneseRuntime } from "./clientReadyServices.js";
import { handleSlashCommand } from "../commands/slashHandlers.js";
import { getGuildSettingsData } from "../core/guildSettings.js";
import { getDetecterService } from "../features/detecter/detecterService.js";
import { cancelPendingRepliesBySource, isStaffInActiveModmailThread, routeModmailGuildThreadMessage } from "../features/modmail/modmailStaffFlow.js";
import { handleModmailDmMessage } from "../features/modmail/modmailService.js";
import { handleAutoModerationMessage } from "../features/moderation/autoModerationMessage.js";
import { handleEmojiGuardMessage, handleEmojiGuardReaction } from "../features/moderation/emojiGuard.js";
import { consumeRaidKickedMember, handleRaidMemberAdd } from "../features/moderation/raidMode.js";
import { handlePacchiMessage } from "../features/pacchi/pacchiMessageHandler.js";
import { handleSenryuMessage } from "../features/senryu/senryuMessageHandler.js";
import {
  initKuromojiTokenizer,
  shouldLoadKuromojiAtStartup,
} from "../features/senryu/senryuKuromoji.js";
import { trackStampMessage, trackStampReaction } from "../features/stamps/trackReaction.js";
import { runUtilitiesMessageChain, runUtilitiesMessageUpdate } from "../features/utilities/utilitiesMessage.js";
import { sendMemberLeaveEmbed } from "../features/utilities/leaveNotifier.js";
import { endOpenVcSessionForMemberPostgres, trackVoiceStateUpdatePostgres } from "../features/vc/voiceSessionTracker.js";
import { handleZigAutoReply } from "../features/zig/zigAutoReply.js";
import { routeButton, routeChannelSelectMenu, routeModal, routeStringSelectMenu } from "../interactions/handleComponents.js";
import { handlePrefixMessage } from "../message/prefixHandlers.js";
import { handleAiChatMonitorMessage } from "../features/ai/aiQueryHandlers.js";
import { hydrateMessageIfPartial, ingestMessageCreatePostgres, ingestMessageDeletePostgres, ingestMessageUpdatePostgres, isRealMessageEdit } from "../features/messageLog/messageLogsCore.js";
import { scheduleArchiveMessageAttachmentsPostgres } from "../features/messageLog/messageAttachmentArchive.js";
import { registerWrappedTelemetryHandlers } from "../features/wrapped/wrappedEventRegistrar.js";

// 編集の検査には本文と投稿者が揃ったメッセージが要る。partial のままなら取得し、取れなければ検査をあきらめる。
async function hydrateEditedMessageForModeration(
  message: Message | PartialMessage,
  log: BotContext["log"],
): Promise<Message | null> {
  if (!message.partial && message.author && typeof message.content === "string") {
    return message as Message;
  }
  try {
    return await message.fetch();
  } catch (err) {
    log.warn(
      { err, messageId: message.id },
      "messageUpdate moderation check skipped: failed to fetch partial message",
    );
    return null;
  }
}

// message.fetch() の結果は member が null のことがある。管理者の除外を落とさないよう補ってから検査する。
async function ensureEditedMessageMemberForModeration(
  message: Message,
  log: BotContext["log"],
): Promise<boolean> {
  if (message.member) return true;
  if (!message.guild) {
    log.warn(
      { messageId: message.id, authorId: message.author.id },
      "messageUpdate moderation check skipped: message guild is unavailable",
    );
    return false;
  }
  try {
    const member = await message.guild.members.fetch(message.author.id);
    if (!member) {
      log.warn(
        { messageId: message.id, authorId: message.author.id },
        "messageUpdate moderation check skipped: failed to fetch message member",
      );
      return false;
    }
    return true;
  } catch (err) {
    log.warn(
      { err, messageId: message.id, authorId: message.author.id },
      "messageUpdate moderation check skipped: failed to fetch message member",
    );
    return false;
  }
}

// 投稿・編集の違反検査。新しい機能の検査が例外を出しても既存の AutoMod と絵文字制限は実行し、
// どちらも処理しなければ例外を再送出して返信段階へ進ませない。
async function runModerationChecks(
  ctx: BotContext,
  message: Message,
  isEdit: boolean,
): Promise<boolean> {
  let moderationError: unknown;
  let hasModerationError = false;
  try {
    if (await ctx.features.dispatchMessageStage("moderation", message, { isEdit })) {
      return true;
    }
  } catch (err) {
    moderationError = err;
    hasModerationError = true;
  }

  if (await handleAutoModerationMessage(message, ctx, { isEdit })) {
    return true;
  }

  if (await handleEmojiGuardMessage(message, ctx)) {
    return true;
  }

  if (hasModerationError) {
    throw moderationError;
  }

  return false;
}

// Discord のイベントハンドラ登録。

export async function registerClientEventHandlers(
  ctx: BotContext,
  lifecycle: ReturnType<typeof createRuntimeResourceLifecycle>,
  utilitiesBundle: UtilitiesMessageBundle,
): Promise<RuntimeHandlerHandle> {
  const { config, log, client, db, messageLogPgPool, messageAttachmentPgPool, vcTimePgPool } = ctx;

  client.on("interactionCreate", async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        const command = interaction.commandName;
        const userId = interaction.user.id;
        log.info({ command, userId, interactionId: interaction.id }, "slash command received");
        try {
          await handleSlashCommand(interaction, ctx);
          log.info({ command, userId, interactionId: interaction.id }, "slash command completed");
        } catch (cmdErr) {
          log.error({ err: cmdErr, command, userId, interactionId: interaction.id }, "slash command failed");
          throw cmdErr;
        }
        return;
      }
      if (interaction.isButton()) {
        log.debug(
          { customId: interaction.customId, userId: interaction.user.id, interactionId: interaction.id },
          "button interaction",
        );
        await routeButton(interaction, ctx);
        log.debug({ customId: interaction.customId }, "button interaction completed");
        return;
      }
      if (interaction.isModalSubmit()) {
        log.debug(
          { customId: interaction.customId, userId: interaction.user.id, interactionId: interaction.id },
          "modal submit",
        );
        await routeModal(interaction, ctx);
        log.debug({ customId: interaction.customId }, "modal submit completed");
        return;
      }
      if (interaction.isStringSelectMenu()) {
        log.debug(
          { customId: interaction.customId, userId: interaction.user.id, interactionId: interaction.id },
          "string select menu",
        );
        await routeStringSelectMenu(interaction, ctx);
        log.debug({ customId: interaction.customId }, "string select menu completed");
        return;
      }
      if (interaction.isChannelSelectMenu()) {
        log.debug(
          { customId: interaction.customId, userId: interaction.user.id, interactionId: interaction.id },
          "channel select menu",
        );
        await routeChannelSelectMenu(interaction, ctx);
        log.debug({ customId: interaction.customId }, "channel select menu completed");
        return;
      }
    } catch (err) {
      log.error(
        { err, id: interaction.id, type: interaction.type },
        "interaction handler error",
      );
      if (interaction.isRepliable()) {
        await respondToInteractionError(interaction, (error, method) => {
          log.warn({ err: error, interactionId: interaction.id, method }, "interaction error response failed");
        });
      }
    }
  });

  const getMessageLogOptions = async (guildId: string) => {
    const s = await getGuildSettingsData(db, guildId);
    return {
      targetGuildId: config.GUILD_ID,
      excludedChannelIds: s.message_log_excluded_channel_ids ?? [],
      botUserId: client.user?.id ?? "",
    };
  };

  const archiveAttachmentsIfEnabled = (message: Parameters<typeof scheduleArchiveMessageAttachmentsPostgres>[2]) => {
    if (!config.MESSAGE_ATTACHMENT_ARCHIVE_ENABLED) return;
    scheduleArchiveMessageAttachmentsPostgres(
      messageAttachmentPgPool,
      config.MESSAGE_ATTACHMENT_FILES_DIR,
      message,
      log,
    );
  };

  client.on("messageCreate", async (message) => {
    try {
      if (!message.guild && !message.author.bot) {
        if (await handleModmailDmMessage(ctx, message)) return;
      }
      const isTargetGuildHumanMessage = message.guildId === config.GUILD_ID && !message.author.bot;
      if (isTargetGuildHumanMessage && message.guildId !== null) {
        // メッセージログ・添付保存予約・スタンプ集計の失敗で、後続の転送や自動モデレーションを止めない。
        try {
          const messageLogOptions = await getMessageLogOptions(message.guildId);
          await ingestMessageCreatePostgres(messageLogPgPool, message, messageLogOptions);
        } catch (err) {
          log.error({ err, messageId: message.id }, "messageCreate message log failed");
        }
        try {
          archiveAttachmentsIfEnabled(message);
        } catch (err) {
          log.error({ err, messageId: message.id }, "messageCreate attachment archive failed");
        }
        try {
          await trackStampMessage(message, ctx);
        } catch (err) {
          log.error({ err, messageId: message.id }, "messageCreate stamp tracking failed");
        }
      }
      await ctx.features.dispatchMessageStage("record", message);
      if (isTargetGuildHumanMessage) {
        if (await routeModmailGuildThreadMessage(message, ctx)) return;
      }

      // 違反投稿の検査: 返信系の機能が反応した投稿も検査を通すため、必ず先に実行する。
      if (await runModerationChecks(ctx, message, false)) {
        return;
      }

      if (await handlePrefixMessage(message, ctx)) return;
      if (await ctx.features.dispatchMessageStage("reply", message)) {
        return;
      }
      if (await handleZigAutoReply(message, ctx)) return;
      if (await handlePacchiMessage(ctx, message)) return;
      await runUtilitiesMessageChain(utilitiesBundle, message);
      if (await handleSenryuMessage(ctx, message)) return;
      await handleAiChatMonitorMessage(message, ctx);
    } catch (err) {
      log.error({ err }, "messageCreate");
    }
  });

  client.on("messageUpdate", async (oldMessage, newMessage) => {
    void runUtilitiesMessageUpdate(utilitiesBundle, oldMessage, newMessage);
    try {
      const message = newMessage;
      const isRealEdit = isRealMessageEdit(oldMessage, message);
      if (message.guildId && message.guildId === config.GUILD_ID && !message.author?.bot) {
        if (isRealEdit) {
          // モデレーションで削除される前に、編集後の内容をメッセージログへ残す。
          try {
            const messageLogOptions = await getMessageLogOptions(message.guildId);
            await ingestMessageUpdatePostgres(messageLogPgPool, message, messageLogOptions);
          } catch (err) {
            log.error({ err }, "messageUpdate message log failed");
          }
        }
        try {
          archiveAttachmentsIfEnabled(message);
        } catch (err) {
          log.error({ err }, "messageUpdate attachment archive failed");
        }
      }

      // DM と Bot の投稿は検査対象外。参加者の取得まで進むと、編集のたびに無意味な警告が出るため先に抜ける。
      if (!isRealEdit || !message.guildId || message.author?.bot) return;

      // 無害な投稿を編集して招待リンクや絵文字を足す抜け道を塞ぐため、投稿時と同じ検査をやり直す。
      try {
        const target = await hydrateEditedMessageForModeration(message, log);
        // partial は取得するまで投稿者が分からないので、取得後にも Bot を除く。
        if (!target || target.author.bot) return;
        if (!(await ensureEditedMessageMemberForModeration(target, log))) return;
        // 対応中の modmail / 異議申し立てスレッドの担当者の投稿は、投稿時と同じ条件で検査しない。
        // 対象サーバー以外では、この判定のための DB 問い合わせをしない。
        if (target.guildId === config.GUILD_ID && (await isStaffInActiveModmailThread(target, ctx))) return;
        await runModerationChecks(ctx, target, true);
      } catch (err) {
        log.error({ err, messageId: message.id }, "messageUpdate moderation check failed");
      }
    } catch (err) {
      log.error({ err }, "messageUpdate");
    }
  });

  // 削除された1件分の後処理。リンク展開は対象サーバー以外でも動くため、ログや返信予約の前に必ず実行する。
  // 1件の失敗を記録して終えることで、一括削除の残りのメッセージの処理を止めない。
  const handleDeletedMessage = async (message: Message | PartialMessage): Promise<void> => {
    void utilitiesBundle.expansions.onDelete(message).catch((err) => {
      log.warn({ err }, "link expansion delete failed");
    });
    try {
      if (!message.guildId || message.guildId !== config.GUILD_ID) return;
      const messageLogOptions = await getMessageLogOptions(message.guildId);
      const target = await hydrateMessageIfPartial(message);
      await cancelPendingRepliesBySource(ctx, target.id);
      await ingestMessageDeletePostgres(messageLogPgPool, target, messageLogOptions);
      archiveAttachmentsIfEnabled(target);
    } catch (err) {
      log.error({ err, messageId: message.id }, "messageDelete");
    }
  };

  client.on("messageDelete", async (message) => {
    await handleDeletedMessage(message);
  });

  client.on("messageDeleteBulk", async (messages) => {
    // 最大100件をまとめて処理すると DB 接続を使い切るため、1件ずつ順番に処理する。
    for (const message of messages.values()) {
      await handleDeletedMessage(message);
    }
  });

  client.on("messageReactionAdd", async (reaction, user) => {
    try {
      const u = user.partial ? await user.fetch() : user;
      await handleEmojiGuardReaction(reaction, u, ctx);
      await trackStampReaction(reaction, u, ctx);
    } catch (err) {
      log.error({ err }, "messageReactionAdd");
    }
  });

  client.on("voiceStateUpdate", (oldS, newS) => {
    try {
      void trackVoiceStateUpdatePostgres(vcTimePgPool, oldS, newS, config.GUILD_ID).catch((err) => {
        log.error({ err }, "voiceStateUpdate postgres tracking");
      });
      ctx.vcTemp.onVoiceStateUpdate(oldS, newS);
    } catch (err) {
      log.error({ err }, "voiceStateUpdate");
    }
  });

  client.on("guildBanAdd", async (ban) => {
    try {
      await getDetecterService(ctx).onGuildBanAdd(ban);
    } catch (err) {
      log.error({ err }, "guildBanAdd");
    }
  });

  client.on("guildMemberUpdate", async (before, after) => {
    try {
      await getDetecterService(ctx).onGuildMemberUpdate(before, after);
    } catch (err) {
      log.error({ err }, "guildMemberUpdate");
    }
  });

  client.on("guildMemberAdd", async (member) => {
    try {
      if (member.guild.id !== config.GUILD_ID) return;
      await handleRaidMemberAdd(member, ctx);
    } catch (err) {
      log.error({ err }, "guildMemberAdd");
    }
  });

  client.on("guildMemberRemove", async (member) => {
    try {
      if (member.guild.id !== config.GUILD_ID) return;
      const wasRaidKicked = consumeRaidKickedMember(member.guild.id, member.id);
      if (!wasRaidKicked) {
        await getDetecterService(ctx).onGuildMemberRemove(member);
      }
      await endOpenVcSessionForMemberPostgres(vcTimePgPool, member.guild.id, member.id);
      if (!wasRaidKicked) {
        await sendMemberLeaveEmbed(ctx, member);
      }
    } catch (err) {
      log.error({ err }, "guildMemberRemove");
    }
  });

  const wrappedTelemetry = registerWrappedTelemetryHandlers(ctx);

  try {
    await initializeJapaneseRuntime({
      lifecycle,
      initTokenizer: async () => {
        if (config.SENRYU_ENABLED && shouldLoadKuromojiAtStartup(config)) {
          await initKuromojiTokenizer(config.SENRYU_KUROMOJI_DICT_PATH, log);
        }
      },
      logError: (error, message) => log.error({ err: error }, message),
    });
  } catch (err) {
    wrappedTelemetry.stop();
    await wrappedTelemetry.flush().catch((flushErr) => {
      log.warn({ err: flushErr }, "wrapped telemetry cleanup flush failed");
    });
    throw err;
  }

  // 新しいセッション (shardReady) では切断中のイベントが失われるため、全件を確認し直す。
  // resume 成功 (shardResume) は取りこぼしが再送されるので確認しない。
  // 起動直後の1回目は起動時の確認と重なるので飛ばす。
  let initialShardReadySeen = false;
  const onShardReady = () => {
    if (!initialShardReadySeen) {
      initialShardReadySeen = true;
      return;
    }
    void utilitiesBundle.expansions.reconcile().catch((err) => log.warn({ err }, "link expansion reconciliation failed"));
  };
  client.on("shardReady", onShardReady);

  return {
    shutdown: async () => {
      client.off("shardReady", onShardReady);
      wrappedTelemetry.stop();
      const WRAPPED_FLUSH_TIMEOUT_MS = 5_000;
      let flushTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          wrappedTelemetry.flush().catch((err) => {
            log.warn({ err }, "wrapped telemetry shutdown flush failed");
          }),
          new Promise<void>((resolve) => {
            flushTimeout = setTimeout(() => {
              log.warn("wrapped telemetry shutdown flush timed out");
              resolve();
            }, WRAPPED_FLUSH_TIMEOUT_MS);
            flushTimeout.unref();
          }),
        ]);
      } finally {
        if (flushTimeout) {
          clearTimeout(flushTimeout);
        }
      }
      await lifecycle.shutdown();
    },
  };
}
