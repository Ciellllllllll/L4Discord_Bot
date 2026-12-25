import type { Guild, ModalSubmitInteraction } from "discord.js";
import { MessageFlags } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import { withReminderDispatchLock } from "./reminderDispatchLock.js";
import {
  clearRecurringPermanentSkipWarned,
  clearReminderRetryState,
  getPendingDispatchUpdate,
  hasPendingDispatchUpdate,
} from "./reminderDispatchState.js";
import {
  makeInfoEmbed,
  replyReminderInfo,
  type ReminderHubHandlerDeps,
  type ReminderHubModalDeps,
} from "./reminderHubCommon.js";
import {
  editReplySaveFailed,
  ensureSendableOrEditReply,
  parseScheduleOrReply,
  readReminderModalTexts,
} from "./reminderHubModalCommon.js";
import { buildManageDetailPayload, buildManageListPayload } from "./reminderHubPayload.js";
import {
  getActiveForAuthor,
  listActiveByType,
  updateReminderHubContentAndChannel,
} from "./reminderHubRepo.js";
import { applyPendingDispatchUpdate } from "./reminderScheduler.js";
import { dueToInput, parseEditModalCustomId, type ReminderEvType } from "./reminderHubTypes.js";

type EditTarget = {
  guildId: string;
  userId: string;
  rowId: string;
  getActive: typeof getActiveForAuthor;
};

type EditInput = EditTarget & {
  modalFireAtMs: number;
  title: string;
  body: string;
  dueRaw: string;
  dueAt: Date;
  recurrence: { interval_sec: number } | null;
  channelId: string;
};

type EditOutcome =
  | { kind: "updated"; count: number }
  | { kind: "already_sent" }
  | { kind: "cancelled_undeliverable" }
  | { kind: "pending_apply_failed" };

// リマインダーの編集を保存する。送信と重ならないよう、dispatch lock を持った状態で呼ぶ。
async function applyEdit(
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubModalDeps,
  input: EditInput,
): Promise<EditOutcome> {
  const { guildId, userId, rowId } = input;

  // 前回の送信結果が DB に未反映なら、先に反映する。
  const pending = hasPendingDispatchUpdate(rowId) ? getPendingDispatchUpdate(rowId) : undefined;
  if (pending) {
    try {
      await applyPendingDispatchUpdate(ctx, pending, {
        applyDispatchResult: deps.applyDispatchResult,
        cancelUndeliverableReminder: deps.cancelUndeliverableReminder,
        now: deps.now,
      });
    } catch (err) {
      ctx.log.error(
        { err, reminderId: rowId, action: pending.action },
        "failed to apply pending reminder DB update before edit",
      );
      return { kind: "pending_apply_failed" };
    }
  }

  // 反映した結果、もう編集できない状態になっていたら終える。
  const latest = await input.getActive(ctx, guildId, userId, rowId);
  if (!latest || latest.status !== "pending") {
    if (pending) {
      return pending.action === "cancel"
        ? { kind: "cancelled_undeliverable" }
        : { kind: "already_sent" };
    }
    return { kind: "updated", count: 0 };
  }

  // 利用者が期限を変えていなければ、編集中に進んだ最新の期限を残す。
  let effectiveFireAt = input.dueAt;
  if (input.modalFireAtMs !== 0) {
    const latestFireAtMs = Date.parse(latest.fire_at);
    const initialDueInput = dueToInput(new Date(input.modalFireAtMs).toISOString());
    const userChangedDue = input.dueRaw !== initialDueInput;
    if (Number.isFinite(latestFireAtMs) && latestFireAtMs !== input.modalFireAtMs && !userChangedDue) {
      effectiveFireAt = new Date(latestFireAtMs);
    }
  }

  const updateContentAndChannel =
    deps.updateReminderHubContentAndChannel ?? updateReminderHubContentAndChannel;
  const updatedCount = await updateContentAndChannel(ctx, {
    guildId,
    authorId: userId,
    id: rowId,
    title: input.title,
    body: input.body,
    fireAt: effectiveFireAt,
    recurrence: input.recurrence,
    channelId: input.channelId,
  });
  if (updatedCount === 0) return { kind: "updated", count: 0 };
  clearReminderRetryState(rowId);
  clearRecurringPermanentSkipWarned(rowId);
  return { kind: "updated", count: updatedCount };
}

// 編集の結果を画面に表示する。
async function showEditOutcome(
  interaction: ModalSubmitInteraction,
  ctx: ReminderHubHandlerDeps,
  outcome: EditOutcome,
  target: EditTarget & { evType: ReminderEvType; listActive: typeof listActiveByType },
): Promise<void> {
  const { guildId, userId, rowId, evType, getActive, listActive } = target;

  if (outcome.kind === "pending_apply_failed") {
    await interaction.editReply(
      componentCardsPayload([
        makeInfoEmbed("一時エラー", "送信処理の反映中のため、少し待ってから再度お試しください"),
      ]),
    );
    return;
  }

  if (outcome.kind === "already_sent" || outcome.kind === "cancelled_undeliverable") {
    const rows = await listActive(ctx, guildId, userId, evType);
    const notice =
      outcome.kind === "cancelled_undeliverable"
        ? "このリマインダーは送信できなかったため取り消されました"
        : "このリマインダーはすでに送信済みです";
    await interaction.editReply(buildManageListPayload(evType, rows, notice));
    return;
  }

  const updated = outcome.count;
  const refreshed = await getActive(ctx, guildId, userId, rowId);
  if (!refreshed) {
    const rows = await listActive(ctx, guildId, userId, evType);
    await interaction.editReply(
      buildManageListPayload(
        evType,
        rows,
        updated > 0
          ? "更新しましたが一覧の再取得に失敗しました。"
          : `#${rowId} はすでに送信済みか、他の処理で更新されました。`,
      ),
    );
    return;
  }
  await interaction.editReply(buildManageDetailPayload(refreshed, `#${rowId} を更新しました。`));
}

// リマインダーの編集モーダルが送信されたときの処理。
export async function submitEditModal(
  interaction: ModalSubmitInteraction,
  guild: Guild,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubModalDeps,
): Promise<void> {
  const getActive = deps.getActiveForAuthor ?? getActiveForAuthor;
  const listActive = deps.listActiveByType ?? listActiveByType;
  const guildId = guild.id;
  const userId = interaction.user.id;
  const parsedEditId = parseEditModalCustomId(interaction.customId);
  if (!parsedEditId) {
    await replyReminderInfo(interaction, "エラー", "モーダルIDが不正です。");
    return;
  }
  const { rowId, modalFireAtMs } = parsedEditId;
  if (modalFireAtMs === null) {
    await replyReminderInfo(interaction, "エラー", "編集画面が古くなっています。もう一度編集ボタンから開き直してください。");
    return;
  }
  const current = await getActive(ctx, guildId, userId, rowId);
  if (!current) {
    await replyReminderInfo(interaction, "エラー", "対象が見つからないか、すでに無効です。");
    return;
  }

  const { title, body, dueRaw, recRaw } = readReminderModalTexts(interaction);
  const channelId = interaction.fields.getTextInputValue("channel_id").trim();

  if (!/^\d+$/.test(channelId)) {
    await replyReminderInfo(interaction, "入力エラー", "チャンネルIDは数字のみで入力してください。");
    return;
  }

  const schedule = await parseScheduleOrReply(interaction, dueRaw, recRaw);
  if (!schedule) {
    return;
  }
  const { dueAt, recurrence } = schedule;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const isChannelUnchanged = channelId === current.channel_id;
    if (!await ensureSendableOrEditReply(interaction, guild, channelId, ctx, isChannelUnchanged)) {
      return;
    }

    const outcome = await withReminderDispatchLock(rowId, () => applyEdit(ctx, deps, {
      guildId, userId, rowId, modalFireAtMs, title, body, dueRaw, dueAt, recurrence, channelId, getActive,
    }));
    await showEditOutcome(interaction, ctx, outcome, {
      guildId, userId, rowId, evType: current.ev_type, getActive, listActive,
    });
  } catch (err) {
    ctx.log.error(
      { err, reminderId: rowId, action: "edit" },
      "reminder edit modal failed after deferReply",
    );
    await editReplySaveFailed(
      interaction,
      ctx,
      { reminderId: rowId, action: "edit" },
      "failed to edit deferred reminder edit reply with error payload",
    );
  }
}
