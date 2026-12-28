import type { Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import {
  allPendingReplies,
  allSendingReplies,
  REPLY_STATUS,
  setReplyConfirmMessageId,
  updateReplyStatus,
  type ModmailReplyRow,
} from "./modmailRepliesDb.js";
import { confirmReplyTextResolved, editModmailConfirmMessage } from "./modmailStaffFlow.js";
import {
  buildModmailCloseRow,
  buildModmailConfirmRow,
} from "./modmailUi.js";
import { buildModmailThreadSummaryEmbed } from "./modmailCards.js";
import {
  parseModmailRowData,
  type ModmailThreadRow,
} from "./modmailRepository.js";

function asThreadRow(r: Record<string, unknown>): ModmailThreadRow {
  return r as unknown as ModmailThreadRow;
}

function messageHasButtonCustomId(msg: Message, predicate: (customId: string) => boolean): boolean {
  for (const row of msg.components) {
    if (!("components" in row) || !Array.isArray(row.components)) continue;
    for (const c of row.components) {
      if (c && typeof c === "object" && "customId" in c) {
        const id = (c as { customId?: string }).customId;
        if (typeof id === "string" && predicate(id)) return true;
      }
    }
  }
  return false;
}

const INTERRUPTED_SENDING_FAILURE_REASON = "送信中に停止したため、届いたか不明";
const INTERRUPTED_SENDING_CONFIRM_TEXT =
  "送信中に Bot が停止しました。メッセージが届いたか不明なため、必要なら再度送信してください。";

// 起動時に「送信中」のまま残った返信を失敗として閉じる。
// 届いたか分からないので自動では再送せず、二重送信を避ける。
export async function recoverInterruptedModmailReplies(
  ctx: Pick<CoreDeps, "ticketDb" | "client">,
): Promise<void> {
  const sending = await allSendingReplies(ctx);
  for (const row of sending) {
    const failedAt = nowIso();
    const updated = await updateReplyStatus(
      ctx,
      row.id,
      REPLY_STATUS.SENDING,
      REPLY_STATUS.FAILED,
      {
        failed_at: failedAt,
        failure_reason: INTERRUPTED_SENDING_FAILURE_REASON,
      },
    );
    if (updated === 0) continue;
    await editModmailConfirmMessage(ctx, row, INTERRUPTED_SENDING_CONFIRM_TEXT);
  }
}

// 起動時: 未処理の承認パネル・要約パネルを再同期（DiscordBOTv2 registerPersistentUI 相当）

export async function restoreModmailUiState(ctx: Pick<CoreDeps, "ticketDb" | "client">): Promise<void> {
  await recoverInterruptedModmailReplies(ctx);

  const pending = await allPendingReplies(ctx);
  for (const row of pending) {
    const guild = await ctx.client.guilds.fetch(row.guild_id).catch(() => null);
    if (!guild) continue;
    const thread = await guild.channels.fetch(row.thread_id).catch(() => null);
    if (!thread?.isTextBased()) continue;
    const reply = row as ModmailReplyRow;
    const approveId = `mm_yes:${reply.id}`;
    const rejectId = `mm_no:${reply.id}`;
    const attachPrefix = `mm_ratt:${reply.id}.`;
    let msg = null;
    if (reply.confirm_message_id) {
      msg = await thread.messages.fetch(reply.confirm_message_id).catch(() => null);
    }
    if (!msg) {
      const confirmBody = await confirmReplyTextResolved(ctx, reply);
      const sent = await thread
        .send({
          content: confirmBody,
          components: [buildModmailConfirmRow(reply.id, reply.author_staff_id)],
          allowedMentions: { parse: [] },
        })
        .catch(() => null);
      if (sent) await setReplyConfirmMessageId(ctx, reply.id, sent.id);
      continue;
    }
    const needsFix =
      !messageHasButtonCustomId(msg, (id) => id === approveId) ||
      !messageHasButtonCustomId(msg, (id) => id === rejectId) ||
      !messageHasButtonCustomId(msg, (id) => id.startsWith(attachPrefix));
    if (needsFix) {
      const confirmBody = await confirmReplyTextResolved(ctx, reply);
      await msg
        .edit({
          content: confirmBody,
          components: [buildModmailConfirmRow(reply.id, reply.author_staff_id)],
        })
        .catch(() => undefined);
    }
  }

  const openTickets = await ctx.ticketDb
    .selectFrom("modmail_threads")
    .selectAll()
    .where("status", "=", "open")
    .execute();

  for (const raw of openTickets) {
    const t = asThreadRow(raw as Record<string, unknown>);
    if (!t.thread_id) continue;
    const guild = await ctx.client.guilds.fetch(t.guild_id).catch(() => null);
    if (!guild) continue;
    const thread = await guild.channels.fetch(t.thread_id).catch(() => null);
    if (!thread?.isTextBased()) continue;
    const data = parseModmailRowData(t.data);
    const embed = buildModmailThreadSummaryEmbed(t, data);
    const payload = {
      ...componentCardsPayload([embed], [buildModmailCloseRow(t.id)]),
      allowedMentions: { parse: [] as const },
    };
    const panelId = typeof data.panel_message_id === "string" ? data.panel_message_id : null;
    const panel = panelId ? await thread.messages.fetch(panelId).catch(() => null) : null;
    if (!panel) {
      const sent = await thread.send(payload).catch(() => null);
      if (sent) {
        const merged = { ...data, panel_message_id: sent.id, info_message_id: sent.id };
        await ctx.ticketDb
          .updateTable("modmail_threads")
          .set({
            data: JSON.stringify(merged) as unknown as Record<string, unknown>,
          })
          .where("id", "=", t.id)
          .execute();
      }
      continue;
    }
    await panel.edit(payload).catch(() => undefined);
  }
}
