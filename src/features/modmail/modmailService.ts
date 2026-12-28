import { ComponentCardBuilder, componentCardsPayload, type ComponentCardsPayload } from "../../core/componentCard.js";
import { trimMax } from "../../core/text.js";
import {
  ChannelType,
  type Guild,
  type Message,
  type ThreadChannel,
  type User,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { summarizeErrorForLog } from "../../core/logSafeError.js";
import {
  serializeAttachmentsFromMessage,
  type AttachmentMeta,
} from "../../core/discordAttachments.js";
import { resolveModmailParentChannelId } from "./modmailConstants.js";
import { logModmailEvent } from "./modmailEventsLog.js";
import { MODMAIL_USER_SEND_COMMAND } from "./modmailIds.js";
import { buildModmailCloseRow, buildModmailIntakeCancelRow, buildModmailThreadLinkRow } from "./modmailUi.js";
import {
  insertModmailSkeleton,
  parseModmailRowData,
  ticketDisplayCode,
  updateModmailThreadMetaRow,
  type ModmailThreadRow,
} from "./modmailRepository.js";
import {
  activeIntakeByGuildUser,
  activeIntakeByUser,
  anyOpenModmailByUser,
  consumeModmailIntake,
  deleteModmailSkeletonBestEffort,
  getModmailTicketRow,
  openModmailByGuildUser,
} from "./modmailTicketDb.js";
import {
  relayModalIntakeToThread,
  relayUserPayloadToThread,
  type RelayChannel,
} from "./modmailThreadRelay.js";
import {
  buildModmailStartDmPayload,
  buildModmailThreadSummaryEmbed,
  buildParentTicketCard,
} from "./modmailCards.js";

type StaffThreadResult = { threadId: string; summaryMessageId: string; thread: ThreadChannel };
export type CreateTicketFromIntakeFormResult = { ok: boolean; message: string };

async function forceAddRoleMembersToThread(guild: Guild, threadId: string, roleId: string): Promise<void> {
  const role = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
  if (!role) return;
  if (role.members.size === 0) await guild.members.fetch().catch(() => undefined);
  const ch = await guild.channels.fetch(threadId).catch(() => null);
  if (!ch?.isThread()) return;
  for (const memberId of role.members.keys()) {
    await ch.members.add(String(memberId)).catch(() => undefined);
  }
}

async function compensateStaffThread(
  ctx: Pick<CoreDeps, "log">,
  thread: { id: string; delete(reason?: string): Promise<unknown> },
): Promise<void> {
  await thread.delete("modmail ticket creation failed; compensation cleanup").catch((err) => {
    ctx.log.warn({ err, threadId: thread.id }, "modmail staff thread compensation delete failed");
  });
}

export async function createStaffThread(
  ctx: Pick<CoreDeps, "config" | "log">,
  guild: Guild,
  row: ModmailThreadRow,
): Promise<StaffThreadResult | null> {
  const parentId = resolveModmailParentChannelId(ctx.config);
  if (!parentId) return null;

  const logFailure = (stage: string) => (err: unknown): null => {
    ctx.log.warn({ err: summarizeErrorForLog(err), modmailId: row.id, guildId: guild.id, stage }, `modmail staff thread ${stage} failed`);
    return null;
  };
  const parent = guild.channels.cache.get(parentId) ?? (await guild.channels.fetch(parentId).catch(logFailure("parent_channel_fetch")));
  if (!parent) return null;

  const data = parseModmailRowData(row.data);
  const code = ticketDisplayCode(row.id);
  const tname = `お問い合わせ-${code}_対応中`.slice(0, 100);
  const summaryEmbed = buildModmailThreadSummaryEmbed(row, data);
  const summaryPayload = {
    ...componentCardsPayload([summaryEmbed], [buildModmailCloseRow(row.id)]),
    allowedMentions: { parse: [] } as const,
  };
  const adminRoleId = ctx.config.ADMIN_ROLE_ID?.trim();

  if (parent.type === ChannelType.GuildText || parent.type === ChannelType.GuildAnnouncement) {
    if (!parent.isTextBased()) return null;
    const seed = await parent.send({ content: `お問い合わせ #${code}`, allowedMentions: { parse: [] } }).catch(logFailure("seed_send"));
    if (!seed) return null;

    const thread = await seed.startThread({ name: tname, autoArchiveDuration: 1440, reason: "modmail ticket" }).catch(logFailure("start_thread"));
    await seed.delete().catch(() => undefined);
    if (!thread?.isTextBased()) {
      if (thread) await compensateStaffThread(ctx, thread);
      return null;
    }
    const summaryMessage = await (thread as RelayChannel).send(summaryPayload).catch(logFailure("summary_send"));
    if (!summaryMessage) {
      await compensateStaffThread(ctx, thread);
      return null;
    }

    const noticePayload: ComponentCardsPayload & { allowedMentions: { parse: [] } } = {
      ...componentCardsPayload([buildParentTicketCard(row, data)], [buildModmailThreadLinkRow(guild.id, thread.id)]),
      allowedMentions: { parse: [] as [] },
    };
    if (adminRoleId) {
      await parent.send({ content: `<@&${adminRoleId}>`, allowedMentions: { roles: [adminRoleId], parse: [] } }).catch(() => undefined);
    }
    await parent.send(noticePayload).catch(() => undefined);
    if (adminRoleId) await forceAddRoleMembersToThread(guild, thread.id, adminRoleId);
    return { threadId: thread.id, summaryMessageId: summaryMessage.id, thread };
  }

  if (parent.type === ChannelType.GuildForum) {
    const thread = await parent.threads.create({ name: tname, autoArchiveDuration: 1440, reason: "modmail ticket", message: summaryPayload }).catch(logFailure("forum_thread_create"));
    if (!thread?.isTextBased()) {
      if (thread) await compensateStaffThread(ctx, thread);
      return null;
    }
    const starter = await thread.fetchStarterMessage().catch(logFailure("starter_message_fetch"));
    if (!starter) {
      await compensateStaffThread(ctx, thread);
      return null;
    }
    if (adminRoleId) {
      await thread.send({ content: `<@&${adminRoleId}>`, allowedMentions: { roles: [adminRoleId], parse: [] } }).catch(() => undefined);
      await forceAddRoleMembersToThread(guild, thread.id, adminRoleId);
    }
    return { threadId: thread.id, summaryMessageId: starter.id, thread };
  }

  return null;
}

export async function createTicketFromIntakeForm(
  ctx: Pick<CoreDeps, "config" | "ticketDb" | "log" | "client">,
  params: { guildId: string; userId: string; title: string; body: string; attachments: AttachmentMeta[] },
): Promise<CreateTicketFromIntakeFormResult> {
  const gid = params.guildId.trim();
  const uid = params.userId.trim();
  const normalizedTitle = trimMax(params.title.trim(), 120);
  const normalizedBody = trimMax(params.body.trim(), 2000);
  const normalizedAttachments = params.attachments.slice(0, 8);

  if (!gid || !uid || !normalizedTitle || !normalizedBody) {
    return { ok: false, message: "タイトルと相談内容を入力してください。" };
  }
  if (await openModmailByGuildUser(ctx, gid, uid)) {
    return { ok: false, message: "現在対応中のチケットがあります。新規作成はできません。" };
  }
  if (!(await activeIntakeByGuildUser(ctx, gid, uid))) {
    return { ok: false, message: "サーバー内の「お問い合わせを始める」から相談を開始してください。" };
  }

  const guild = await ctx.client.guilds.fetch(gid).catch((err) => {
    ctx.log.warn({ err: summarizeErrorForLog(err), guildId: gid, userId: uid }, "modmail guild fetch failed for modal intake");
    return null;
  });
  if (!guild) {
    void logModmailEvent(ctx, "ERROR", { guild_id: gid, user_id: uid, content: normalizedBody, failure_reason: "guild_not_found_for_modal_intake" });
    return { ok: false, message: "サーバー情報の取得に失敗しました。時間をおいて再度お試しください。" };
  }

  let mmId: string;
  try {
    mmId = await insertModmailSkeleton(ctx.ticketDb, {
      guildId: gid,
      userId: uid,
      body: normalizedBody,
      subject: normalizedTitle,
      firstDmMessageId: null,
      source: "modal_intake",
    });
  } catch (err) {
    ctx.log.warn({ err: summarizeErrorForLog(err), guildId: gid, userId: uid }, "modmail ticket skeleton insert failed");
    return { ok: false, message: "チケット作成に失敗しました。時間をおいて再度お試しください。" };
  }

  const row = await getModmailTicketRow(ctx, mmId);
  if (!row) {
    await deleteModmailSkeletonBestEffort(ctx, mmId);
    return { ok: false, message: "チケット作成に失敗しました。時間をおいて再度お試しください。" };
  }

  const created = await createStaffThread(ctx, guild, row).catch((err) => {
    ctx.log.warn({ err: summarizeErrorForLog(err), modmailId: mmId, guildId: gid, userId: uid }, "modmail staff thread creation failed");
    return null;
  });
  if (!created) {
    await deleteModmailSkeletonBestEffort(ctx, mmId);
    void logModmailEvent(ctx, "ERROR", { ticket_id: mmId, guild_id: gid, user_id: uid, content: normalizedBody, failure_reason: "create_staff_thread_failed" });
    return { ok: false, message: "チケット作成に失敗しました。時間をおいて再度お試しください。" };
  }

  let full: ModmailThreadRow | null;
  try {
    const parentId = resolveModmailParentChannelId(ctx.config);
    if (!parentId) throw new Error("modmail parent channel is not configured");
    await updateModmailThreadMetaRow(ctx.ticketDb, mmId, parentId, created.threadId, {
      panel_message_id: created.summaryMessageId,
      info_message_id: created.summaryMessageId,
      body: normalizedBody,
      subject: normalizedTitle,
    });
    full = (await getModmailTicketRow(ctx, mmId)) ?? null;
    if (!full) throw new Error("modmail row missing after staff thread metadata update");
  } catch (err) {
    await compensateStaffThread(ctx, created.thread);
    await deleteModmailSkeletonBestEffort(ctx, mmId, created.threadId);
    ctx.log.warn({ err: summarizeErrorForLog(err), modmailId: mmId, threadId: created.threadId }, "modmail ticket persistence failed after staff thread creation");
    return { ok: false, message: "チケット作成に失敗しました。時間をおいて再度お試しください。" };
  }

  await consumeModmailIntake(ctx, gid, uid);
  await relayModalIntakeToThread(ctx, full, normalizedTitle, normalizedBody, normalizedAttachments).catch(() => undefined);

  void logModmailEvent(ctx, "TICKET_CREATED", {
    ticket_id: full.id,
    guild_id: full.guild_id,
    user_id: full.user_id,
    thread_id: full.thread_id,
    status: full.status,
    content: normalizedBody,
    extra_json: { source: "modal", title: normalizedTitle, attachment_count: normalizedAttachments.length },
  });

  return { ok: true, message: `チケットを作成しました。受付番号: ${ticketDisplayCode(full.id)}` };
}

function parseUserSendCommand(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith(MODMAIL_USER_SEND_COMMAND)) return null;
  const rest = trimmed.slice(MODMAIL_USER_SEND_COMMAND.length);
  if (rest && !/^\s/.test(rest)) return null;
  return rest.trim();
}

// 相談者へ案内カードを DM する。DM を閉じている人には届かないため、失敗は無視する。
async function sendDmNoticeCard(
  user: User,
  title: string,
  description: string,
  rows: Parameters<typeof componentCardsPayload>[1] = [],
): Promise<void> {
  const card = new ComponentCardBuilder().setTitle(title).setDescription(description).setTimestamp(new Date());
  await user.send(componentCardsPayload([card], rows)).catch(() => undefined);
}

export async function handleModmailDmMessage(ctx: Pick<CoreDeps, "ticketDb" | "log" | "client">, message: Message): Promise<boolean> {
  if (message.author.bot) return false;
  const hasBody = Boolean(message.content?.trim());
  const hasAttach = message.attachments.size > 0;
  if (!hasBody && !hasAttach) return false;

  const open = await anyOpenModmailByUser(ctx, message.author.id);
  if (open) {
    const body = parseUserSendCommand(message.content ?? "");
    if (body === null) {
      await sendDmNoticeCard(
        message.author,
        "お問い合わせ返信方法",
        "管理者側へ送信するには、管理者から届いた返信メッセージの「返信する」ボタンを押すか、`!send 本文` を送信してください。添付を送る場合も `!send` と一緒に送信してください。",
      );
      return true;
    }

    const attach = serializeAttachmentsFromMessage(message);
    if (!body && attach.length === 0) {
      await sendDmNoticeCard(
        message.author,
        "お問い合わせ返信方法",
        "`!send 本文` の形式で送信してください。添付だけ送る場合は、添付と一緒に `!send` と入力してください。",
      );
      return true;
    }

    const relayed = await relayUserPayloadToThread(
      ctx,
      open,
      "User DM 受信",
      hasAttach ? body || "(添付)" : body,
      hasAttach ? attach : [],
    );
    if (!relayed) {
      await sendDmNoticeCard(
        message.author,
        "返信の送信に失敗しました",
        "スタッフ側へ返信を届けられませんでした。時間をおいて再度お試しください。",
      );
    }
    return true;
  }

  const intake = await activeIntakeByUser(ctx, message.author.id);
  if (!intake) {
    await sendDmNoticeCard(
      message.author,
      "お問い合わせのご案内",
      "サーバー内の「お問い合わせを始める」から DM 案内を受け取り、「チケットを作成」ボタンから相談を開始してください。",
    );
    return true;
  }

  await sendDmNoticeCard(
    message.author,
    "お問い合わせ受付待機中",
    "まだチケットは作成されていません。先ほど送信した受付メッセージの「チケットを作成」ボタンから内容を入力してください。",
    [buildModmailIntakeCancelRow(intake.guild_id, message.author.id)],
  );
  return true;
}

export async function sendModmailStartDm(user: User, rows: unknown[]): Promise<void> {
  await user.send(buildModmailStartDmPayload(rows));
}
