import {
  type ButtonInteraction,
  type Guild,
  type Message,
  type NewsChannel,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import type { Selectable } from "kysely";
import type { AppealsRow } from "../../core/db/types.js";
import {
  attachmentMetaToJson,
  buildForwardDmFiles,
  type AttachmentMeta,
} from "../../core/discordAttachments.js";
import { trimMax } from "../../core/text.js";
import { resolveAppealReviewChannelId } from "./appealConstants.js";
import type { PendingAppealStartCtx } from "./appealPending.js";
import {
  buildAppealHoldCard,
  buildAppealRelayCard,
  buildAppealResultCard,
  buildAppealReviewEmbed,
  buildAppealReviewRows,
  buildAppealThreadReviewRows,
} from "./appealReviewUi.js";
import { safeText } from "./appealText.js";

// 異議申し立ての Discord への送信と操作。

export async function clearAppealStartButton(ctx: Pick<CoreDeps, "client">, pending: PendingAppealStartCtx): Promise<void> {
  if (!pending.sourceChannelId || !pending.sourceMessageId) return;
  let channel = ctx.client.channels.cache.get(pending.sourceChannelId);
  if (!channel) {
    channel = (await ctx.client.channels.fetch(pending.sourceChannelId).catch(() => null)) ?? undefined;
  }
  if (!channel?.isTextBased()) return;
  const msg = await (channel as TextChannel).messages.fetch(pending.sourceMessageId).catch(() => null);
  if (!msg) return;
  await msg.edit({ components: [] }).catch(() => undefined);
}

export async function sendAppealReviewMessage(
  ctx: Pick<CoreDeps, "config" | "log" | "client">,
  appeal: Selectable<AppealsRow>,
  requester: { tag: string; displayName: string; userId: string; guildId: string },
): Promise<Message | null> {
  const chId = resolveAppealReviewChannelId(ctx.config);
  if (!chId) {
    ctx.log.warn({}, "appeal: APPEAL_REVIEW_CHANNEL_ID (or fallback log channel) is not set");
    return null;
  }

  let channel = ctx.client.channels.cache.get(chId);
  if (!channel) {
    channel = (await ctx.client.channels.fetch(chId).catch(() => null)) ?? undefined;
  }
  if (!channel?.isTextBased()) {
    ctx.log.warn({ chId }, "appeal: review channel not found or not text-based");
    return null;
  }

  const embed = buildAppealReviewEmbed(appeal, requester);

  const rows = buildAppealReviewRows(appeal.id);
  return (channel as TextChannel).send(componentCardsPayload([embed], rows));
}

export async function notifyAppealUserResult(
  ctx: Pick<CoreDeps, "client">,
  appeal: Selectable<AppealsRow>,
  result: string,
  note: string,
): Promise<void> {
  const user = await ctx.client.users.fetch(appeal.user_id).catch(() => null);
  if (!user) return;

  const embed = buildAppealResultCard(appeal, result, note);
  await user.send({ ...componentCardsPayload([embed]) }).catch(() => undefined);
}

async function forceAddRoleMembersToThread(guild: Guild, thread: ThreadChannel, roleId: string): Promise<void> {
  const role = guild.roles.cache.get(roleId);
  if (!role) return;
  for (const memberId of role.members.keys()) {
    await thread.members.add(memberId).catch(() => undefined);
  }
}

export async function applyAppealApproveRemoveTimeout(
  ctx: Pick<CoreDeps, "log" | "client">,
  appeal: Selectable<AppealsRow>,
  guildId: string,
  userId: string,
): Promise<boolean> {
  if (appeal.punishment_type !== "timeout") return false;

  let guild = ctx.client.guilds.cache.get(guildId);
  if (!guild) guild = (await ctx.client.guilds.fetch(guildId).catch(() => null)) ?? undefined;
  if (!guild) return false;

  const member =
    guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null)) ?? null;
  if (!member) return false;

  try {
    await member.timeout(null, `appeal approved ${appeal.code}`);
    return true;
  } catch (e) {
    ctx.log.warn({ err: e }, "appeal: failed to remove timeout on approve");
    return false;
  }
}

export async function createAppealHoldThread(
  interaction: ButtonInteraction,
  ctx: Pick<CoreDeps, "config" | "log">,
  appeal: Selectable<AppealsRow>,
  reviewContext: { userId: string; guildId: string },
): Promise<{ thread: ThreadChannel; panel: Message } | null> {
  const parent = interaction.channel;
  const guild = interaction.guild;
  if (!parent?.isTextBased() || !guild) return null;

  const textParent = parent as TextChannel | NewsChannel;

  let thread: ThreadChannel | null = null;
  try {
    const seed = await textParent.send({
      content: `Appeal Hold #${appeal.code}`,
      allowedMentions: { parse: [] },
    });
    thread = await seed.startThread({
      name: `appeal-${appeal.code}-hold`,
      autoArchiveDuration: 1440,
      reason: `appeal hold ${appeal.code}`,
    });
    await seed.delete().catch(() => undefined);
  } catch (e) {
    ctx.log.warn({ err: e }, "appeal: failed to create hold thread from seed");
    if (textParent.threads?.create) {
      thread = await textParent.threads
        .create({
          name: `appeal-${appeal.code}-hold`,
          autoArchiveDuration: 1440,
          reason: `appeal hold ${appeal.code}`,
        })
        .catch(() => null);
    }
  }

  if (!thread?.isTextBased()) return null;

  const adminRoleId = ctx.config.ADMIN_ROLE_ID?.trim();
  if (adminRoleId) {
    await thread
      .send({
        content: `<@&${adminRoleId}>`,
        allowedMentions: { roles: [adminRoleId], parse: [] },
      })
      .catch(() => undefined);
    await forceAddRoleMembersToThread(guild, thread, adminRoleId);
  }

  const holdEmbed = buildAppealHoldCard(appeal, reviewContext, guild.id);
  const panel = await thread
    .send({
      ...componentCardsPayload([holdEmbed], buildAppealThreadReviewRows(appeal.id)),
      allowedMentions: { parse: [] },
    })
    .catch(() => null);
  if (!panel) return null;

  return { thread, panel };
}

export async function closeAppealReviewThread(channel: ThreadChannel, reason: string): Promise<void> {
  const closeReason = safeText(reason, "appeal review closed");
  await channel.setArchived(true, closeReason).catch(() => undefined);
  await channel.setLocked(true, closeReason).catch(() => undefined);
}

/** 保留スレッドへユーザー返信を転送（Modmail の relay と同様） */
export async function relayUserPayloadToAppealHoldThread(
  ctx: Pick<CoreDeps, "log" | "client">,
  appeal: Selectable<AppealsRow>,
  kind: "User Reply" | "User Reply Attachment",
  body: string,
  attach: AttachmentMeta[],
): Promise<boolean> {
  const threadId = appeal.hold_thread_id;
  if (!threadId) {
    return false;
  }
  const guild = await ctx.client.guilds.fetch(appeal.guild_id).catch(() => null);
  if (!guild) {
    return false;
  }
  const thread = await guild.channels.fetch(threadId).catch(() => null);
  if (!thread || !thread.isTextBased()) {
    return false;
  }
  const relayCh = thread as TextChannel | NewsChannel | ThreadChannel;
  const cleaned = trimMax(body.trim() || "(本文なし)", 4000);
  const embed = buildAppealRelayCard(kind, cleaned);
  try {
    await relayCh.send({ ...componentCardsPayload([embed]), allowedMentions: { parse: [] } });
  } catch (e) {
    ctx.log.warn({ err: e, appealId: appeal.id }, "appeal hold relay failed");
    return false;
  }
  if (attach.length > 0) {
    const fwd = await buildForwardDmFiles(attachmentMetaToJson(attach));
    if (fwd.files.length > 0) {
      await relayCh.send({ files: fwd.files, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
    if (fwd.failed.length > 0) {
      const lines = ["添付の一部転送に失敗しました。", ...fwd.failed.slice(0, 8).map((u) => `- ${u}`)];
      await sendLongAppealRelay(relayCh, lines.join("\n")).catch(() => undefined);
    }
  }
  return true;
}

async function sendLongAppealRelay(
  ch: TextChannel | NewsChannel | ThreadChannel,
  text: string,
): Promise<void> {
  const n = 1900;
  let left = text.trim();
  while (left.length > 0) {
    const chunk = left.length <= n ? left : left.slice(0, n);
    await ch.send({ content: chunk || " ", allowedMentions: { parse: [] } }).catch(() => undefined);
    left = left.length <= n ? "" : left.slice(n).replace(/^\n+/, "");
  }
}
