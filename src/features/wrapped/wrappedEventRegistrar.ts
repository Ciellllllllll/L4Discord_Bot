import { analyzeDiscordMessage, getJstDateParts } from "./wrappedMessageAnalyzer.js";
import {
  isWrappedChannelExcluded,
  recordInteractionTelemetry,
  recordMessageCreateTelemetry,
} from "./wrappedMessageCollector.js";
import {
  adjustWrappedMessageReactionCount,
  incrementWrappedMetricCounters,
  insertWrappedRawEvent,
  insertWrappedReactionEvent,
  markWrappedMessagesDeleted,
  resetWrappedMessageReactionCount,
  updateWrappedMessageOnEdit,
} from "./wrappedRepository.js";
import { WrappedSessionTracker } from "./wrappedSessionTracker.js";
import { runWrappedTransaction } from "./wrappedTransaction.js";
import type { MetricCounterDelta, WrappedDeps } from "./wrappedTypes.js";

export type WrappedTelemetryHandle = {
  tracker: WrappedSessionTracker;
  stop: () => void;
  flush: () => Promise<void>;
};

// Discord 全イベントのテレメトリ収集ハンドラを登録し、安全停止・フラッシュ用ハンドルを返す。
export function registerWrappedTelemetryHandlers(deps: WrappedDeps): WrappedTelemetryHandle {
  const { client, config, log, mainPgPool } = deps;
  const targetGuildId = config.GUILD_ID;
  const tracker = new WrappedSessionTracker(mainPgPool, targetGuildId, log);
  const pendingWrites = new Set<Promise<void>>();
  let stopped = false;
  let initialSeedCompleted = false;
  let disconnectedAt: Date | null = null;
  const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

  const safeRun = (label: string, fn: () => Promise<void>) => {
    if (stopped) {
      return;
    }
    const task = fn().catch((err) => {
      log.warn({ err, label }, "wrapped telemetry handler failed");
    });
    pendingWrites.add(task);
    void task.finally(() => {
      pendingWrites.delete(task);
    });
  };

  // 進行中の VC/Presence セッションを5分ごとに UPSERT 保存する（切断中は加算しない）。
  const checkpointTimer = setInterval(() => {
    if (disconnectedAt) {
      return;
    }
    safeRun("periodicCheckpoint", () => tracker.checkpointOpenSessions());
  }, CHECKPOINT_INTERVAL_MS);
  checkpointTimer.unref();

  client.on("messageCreate", (message) => {
    safeRun("messageCreate", () => recordMessageCreateTelemetry(deps, tracker, message));
  });

  client.on("messageUpdate", (oldMsg, newMsg) => {
    safeRun("messageUpdate", async () => {
      const full = newMsg.partial ? await newMsg.fetch().catch(() => null) : newMsg;
      if (!full || full.guildId !== targetGuildId || full.author?.bot) {
        return;
      }
      // 埋め込み展開やピン留めを除外し、実際の本文編集のみをカウントする。
      if (full.editedTimestamp === null || oldMsg.editedTimestamp === full.editedTimestamp) {
        return;
      }
      const parentId = full.channel.isThread() ? full.channel.parentId : ("parentId" in full.channel ? full.channel.parentId : null);
      const excluded = await isWrappedChannelExcluded(deps, targetGuildId, full.channelId, parentId);
      if (excluded) {
        return;
      }
      const analysis = analyzeDiscordMessage(full, full.createdAt);
      await runWrappedTransaction(mainPgPool, async (client) => {
        await updateWrappedMessageOnEdit(client, {
          messageId: full.id,
          charCount: analysis.charCount,
          wordCount: analysis.wordCount,
          contentSnippet: full.content ?? "",
          tokens: analysis.tokens,
        });
        await insertWrappedRawEvent(client, {
          guildId: targetGuildId,
          year: getJstDateParts(new Date()).year,
          eventType: "message_update",
          userId: full.author.id,
          channelId: full.channelId,
          messageId: full.id,
          payload: { charCount: analysis.charCount },
        });
      });
    });
  });

  client.on("messageDelete", (message) => {
    safeRun("messageDelete", async () => {
      if (message.guildId !== targetGuildId) {
        return;
      }
      // 除外設定より前に保存されていた本文・語句も確実に消去するため、削除マークは常に実行する。
      await markWrappedMessagesDeleted(mainPgPool, [message.id]);
      const parentId = message.channel.isThread() ? message.channel.parentId : ("parentId" in message.channel ? message.channel.parentId : null);
      if (await isWrappedChannelExcluded(deps, targetGuildId, message.channelId, parentId)) {
        return;
      }
      const jst = getJstDateParts(new Date());
      await insertWrappedRawEvent(mainPgPool, {
        guildId: targetGuildId,
        year: jst.year,
        eventType: "message_delete",
        userId: message.author?.id ?? null,
        channelId: message.channelId,
        messageId: message.id,
      });
    });
  });

  client.on("messageDeleteBulk", (messages, channel) => {
    const guildId = channel?.guildId ?? [...messages.values()][0]?.guildId;
    if (guildId !== targetGuildId) {
      return;
    }
    safeRun("messageDeleteBulk", async () => {
      await markWrappedMessagesDeleted(mainPgPool, [...messages.keys()]);
    });
  });

  const handleReaction = (
    action: "add" | "remove",
    reaction: Parameters<Parameters<typeof client.on<"messageReactionAdd">>[1]>[0],
    user: Parameters<Parameters<typeof client.on<"messageReactionAdd">>[1]>[1],
  ) => {
    safeRun(`messageReaction:${action}`, async () => {
      if (user.bot || reaction.message.guildId !== targetGuildId) {
        return;
      }
      const message = reaction.message.partial ? await reaction.message.fetch().catch(() => reaction.message) : reaction.message;
      if (message.guildId !== targetGuildId) {
        return;
      }
      const parentId = message.channel.isThread() ? message.channel.parentId : ("parentId" in message.channel ? message.channel.parentId : null);
      if (await isWrappedChannelExcluded(deps, targetGuildId, message.channelId, parentId)) {
        return;
      }
      const now = new Date();
      const jst = getJstDateParts(now);
      const isCustom = Boolean(reaction.emoji.id);
      const emojiName = reaction.emoji.name ?? "unknown";
      const emojiKey = isCustom ? `custom:${reaction.emoji.id}:${emojiName}` : `unicode:${emojiName}`;
      const messageAuthorId = message.author?.id ?? null;
      const latencySec = message.createdTimestamp
        ? Math.max(0, Math.floor((now.getTime() - message.createdTimestamp) / 1000))
        : null;

      await runWrappedTransaction(mainPgPool, async (client) => {
        await insertWrappedReactionEvent(client, {
          guildId: targetGuildId,
          year: jst.year,
          userId: user.id,
          messageAuthorId,
          channelId: message.channelId,
          messageId: message.id,
          emojiKey,
          emojiName,
          isCustom,
          action,
          latencySec,
          occurredAt: now,
        });
        if (messageAuthorId !== user.id) {
          await adjustWrappedMessageReactionCount(client, message.id, action === "add" ? 1 : -1);
        }
      });
    });
  };

  client.on("messageReactionAdd", (reaction, user) => handleReaction("add", reaction, user));
  client.on("messageReactionRemove", (reaction, user) => handleReaction("remove", reaction, user));
  client.on("messageReactionRemoveAll", (message) => {
    if (message.guildId !== targetGuildId) {
      return;
    }
    safeRun("messageReactionRemoveAll", () => resetWrappedMessageReactionCount(mainPgPool, message.id));
  });
  client.on("messageReactionRemoveEmoji", (reaction) => {
    if (reaction.message.guildId !== targetGuildId) {
      return;
    }
    const removedCount = reaction.count ?? 0;
    if (removedCount > 0) {
      safeRun("messageReactionRemoveEmoji", () =>
        adjustWrappedMessageReactionCount(mainPgPool, reaction.message.id, -removedCount),
      );
    }
  });

  client.on("voiceStateUpdate", (oldState, newState) => {
    if (newState.guild.id !== targetGuildId && oldState.guild.id !== targetGuildId) {
      return;
    }
    safeRun("voiceStateUpdate", () => tracker.handleVoiceStateUpdate(oldState, newState));
  });

  client.on("presenceUpdate", (_oldPresence, newPresence) => {
    if (newPresence.guild?.id !== targetGuildId) {
      return;
    }
    safeRun("presenceUpdate", () => tracker.handlePresenceUpdate(newPresence));
  });

  client.on("typingStart", (typing) => {
    if (stopped || typing.guild?.id !== targetGuildId || typing.user.bot) {
      return;
    }
    safeRun("typingStart", async () => {
      const parentId = typing.channel.isThread() ? typing.channel.parentId : ("parentId" in typing.channel ? typing.channel.parentId : null);
      if (await isWrappedChannelExcluded(deps, targetGuildId, typing.channel.id, parentId)) {
        return;
      }
      tracker.handleTypingStart(typing.user.id, typing.channel.id);
    });
  });

  client.once("clientReady", () => {
    const guild = client.guilds.cache.get(targetGuildId);
    if (guild && !initialSeedCompleted) {
      tracker.seedFromGuild(guild);
      initialSeedCompleted = true;
    }
  });

  client.on("shardReconnecting", () => {
    // 通常の通信切断時刻を記録する（RESUME 成功時は shardResume で取り消す）。
    if (!disconnectedAt) {
      disconnectedAt = new Date();
    }
  });

  client.on("shardResume", () => {
    // RESUME 成功時は取りこぼしイベントが再送されるため切断時刻を解除する。
    disconnectedAt = null;
  });

  client.on("raw", (packet: { t?: string | null }) => {
    // 新規セッションの READY 受信時に古い Presence キャッシュを空にし、切断中のオフライン化を正確に反映する。
    if (packet?.t !== "READY" || !initialSeedCompleted) {
      return;
    }
    const guild = client.guilds.cache.get(targetGuildId);
    if (guild) {
      guild.presences.cache.clear();
    }
  });

  client.on("guildUnavailable", (guild) => {
    if (guild.id === targetGuildId && !disconnectedAt) {
      disconnectedAt = new Date();
    }
  });

  client.on("guildAvailable", (guild) => {
    if (guild.id !== targetGuildId) {
      return;
    }
    if (!initialSeedCompleted) {
      tracker.seedFromGuild(guild);
      initialSeedCompleted = true;
      disconnectedAt = null;
      return;
    }
    const closeAt = disconnectedAt ?? new Date();
    const seedAt = new Date();
    disconnectedAt = null;
    safeRun("guildAvailableReconcile", () => tracker.reconcileFromGuild(guild, closeAt, seedAt));
  });

  client.on("shardReady", () => {
    const guild = client.guilds.cache.get(targetGuildId);
    if (!guild || !initialSeedCompleted || !disconnectedAt) {
      return;
    }
    const closeAt = disconnectedAt;
    const seedAt = new Date();
    disconnectedAt = null;
    safeRun("shardReadyReconcile", () => tracker.reconcileFromGuild(guild, closeAt, seedAt));
  });

  client.on("guildMemberRemove", (member) => {
    if (member.guild.id !== targetGuildId) {
      return;
    }
    safeRun("guildMemberRemove", () => tracker.handleMemberRemove(member.id));
  });

  client.on("interactionCreate", (interaction) => {
    if (interaction.guildId !== targetGuildId || interaction.user.bot) {
      return;
    }
    safeRun("interactionCreate", () => recordInteractionTelemetry(deps, interaction));
  });

  client.on("guildMemberUpdate", (oldMember, newMember) => {
    if (newMember.guild.id !== targetGuildId || newMember.user.bot || oldMember.partial) {
      return;
    }
    safeRun("guildMemberUpdate", async () => {
      const now = new Date();
      const jst = getJstDateParts(now);
      const deltas: MetricCounterDelta[] = [];
      const nicknameChanged = oldMember.nickname !== newMember.nickname;

      if (nicknameChanged) {
        deltas.push({ guildId: targetGuildId, year: jst.year, userId: newMember.id, metricKey: "member:nick_change", dimensionKey: "total" });
      }

      const oldRoles = new Set(oldMember.roles.cache.keys());
      const newRoles = new Set(newMember.roles.cache.keys());
      for (const roleId of newRoles) {
        if (!oldRoles.has(roleId)) {
          deltas.push({ guildId: targetGuildId, year: jst.year, userId: newMember.id, metricKey: "member:role_add", dimensionKey: roleId });
        }
      }
      for (const roleId of oldRoles) {
        if (!newRoles.has(roleId)) {
          deltas.push({ guildId: targetGuildId, year: jst.year, userId: newMember.id, metricKey: "member:role_remove", dimensionKey: roleId });
        }
      }

      if (!oldMember.premiumSince && newMember.premiumSince) {
        deltas.push({ guildId: targetGuildId, year: jst.year, userId: newMember.id, metricKey: "member:boost_start", dimensionKey: "total" });
      }

      if (deltas.length === 0) {
        return;
      }
      await runWrappedTransaction(mainPgPool, async (client) => {
        if (nicknameChanged) {
          await insertWrappedRawEvent(client, {
            guildId: targetGuildId,
            year: jst.year,
            eventType: "member_nick_change",
            userId: newMember.id,
            occurredAt: now,
            payload: { before: oldMember.nickname, after: newMember.nickname },
          });
        }
        await incrementWrappedMetricCounters(client, deltas);
      });
    });
  });

  client.on("threadCreate", (thread, newlyCreated) => {
    if (!newlyCreated || thread.guildId !== targetGuildId || !thread.ownerId) {
      return;
    }
    safeRun("threadCreate", async () => {
      if (await isWrappedChannelExcluded(deps, targetGuildId, thread.id, thread.parentId)) {
        return;
      }
      const jst = getJstDateParts(new Date());
      await incrementWrappedMetricCounters(mainPgPool, [{
        guildId: targetGuildId,
        year: jst.year,
        userId: thread.ownerId!,
        metricKey: "thread:create",
        dimensionKey: thread.parentId ?? thread.id,
      }]);
    });
  });

  client.on("inviteCreate", (invite) => {
    if (invite.guild?.id !== targetGuildId || !invite.inviterId) {
      return;
    }
    safeRun("inviteCreate", async () => {
      const jst = getJstDateParts(new Date());
      await incrementWrappedMetricCounters(mainPgPool, [{
        guildId: targetGuildId,
        year: jst.year,
        userId: invite.inviterId!,
        metricKey: "invite:create",
        dimensionKey: invite.channelId ?? "guild",
      }]);
    });
  });

  client.on("messagePollVoteAdd", (answer, userId) => {
    if (answer.poll.message.guildId !== targetGuildId) {
      return;
    }
    safeRun("messagePollVoteAdd", async () => {
      const ch = answer.poll.message.channel;
      const parentId = ch.isThread() ? ch.parentId : ("parentId" in ch ? ch.parentId : null);
      if (await isWrappedChannelExcluded(deps, targetGuildId, answer.poll.message.channelId, parentId)) {
        return;
      }
      const jst = getJstDateParts(new Date());
      await incrementWrappedMetricCounters(mainPgPool, [{
        guildId: targetGuildId,
        year: jst.year,
        userId,
        metricKey: "poll:vote",
        dimensionKey: answer.poll.message.channelId,
      }]);
    });
  });

  client.on("guildScheduledEventUserAdd", (event, user) => {
    if (event.guildId !== targetGuildId || user.bot) {
      return;
    }
    safeRun("guildScheduledEventUserAdd", async () => {
      const jst = getJstDateParts(new Date());
      await incrementWrappedMetricCounters(mainPgPool, [{
        guildId: targetGuildId,
        year: jst.year,
        userId: user.id,
        metricKey: "event:rsvp",
        dimensionKey: event.id,
      }]);
    });
  });

  return {
    tracker,
    stop: () => {
      stopped = true;
      clearInterval(checkpointTimer);
    },
    flush: async () => {
      stopped = true;
      clearInterval(checkpointTimer);
      await Promise.allSettled([...pendingWrites]);
      await tracker.flushAllOpenSessions(disconnectedAt ?? new Date());
    },
  };
}
