import { ephemeralComponentPayload } from "../../core/componentCard.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import type { ButtonInteraction, Guild } from "discord.js";

import { withReminderDispatchLock } from "./reminderDispatchLock.js";
import {
  clearPendingDispatchUpdate,
  clearRecurringPermanentSkipWarned,
  clearReminderRetryState,
  hasPendingDispatchUpdate,
  recordPendingDispatchUpdate,
} from "./reminderDispatchState.js";
import {
  applyDispatchResult,
  cancelReminderForAuthor,
  computeNextFireAtForRow,
  getActiveForAuthor,
  getReminderRowForAuthor,
  listActiveByType,
  reminderRowStoredData,
} from "./reminderHubRepo.js";
import {
  buildCreateChannelPayload,
  buildCreateModal,
  buildEditModal,
  buildManageDetailPayload,
  buildManageListPayload,
} from "./reminderHubPayload.js";
import { sendReminderHubMessage, type ReminderSendResult } from "./reminderHubSend.js";
import {
  normalizeEventType,
  type ReminderEvType,
} from "./reminderHubTypes.js";

import {
  buildManageListForUser,
  checkSendableGuildChannel,
  formatChannelSendabilityError,
  handleDeferredPanelError,
  isBotSideSendabilityError,
  isReminderSystemButtonId,
  replyReminderInfo,
  type ReminderHubButtonDeps,
  type ReminderHubHandlerDeps,
} from "./reminderHubCommon.js";

type ReminderRow = NonNullable<Awaited<ReturnType<typeof getReminderRowForAuthor>>>;

const CREATE_BUTTON_KINDS: Record<string, ReminderEvType> = {
  reminder_create: "reminder",
  todo_create: "todo",
  notice_create: "notice",
};

// 管理画面の「編集」ボタン: 編集モーダルを開く。
async function openEditModal(
  interaction: ButtonInteraction,
  guild: Guild,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubButtonDeps,
): Promise<void> {
  const getActive = deps.getActiveForAuthor ?? getActiveForAuthor;
  const rowId = interaction.customId.slice("rem_manage_edit:".length);
  const row = await getActive(ctx, guild.id, interaction.user.id, rowId);
  if (!row) {
    await replyReminderInfo(interaction, "エラー", "対象が見つからないか、すでに無効です。");
    return;
  }
  const modal = buildEditModal(row);
  if (!modal) {
    ctx.log.error(
      { reminderId: row.id, fireAt: row.fire_at },
      "failed to build reminder edit modal customId",
    );
    await replyReminderInfo(interaction, "エラー", "編集画面を開けませんでした。時間をおいて再度お試しください。");
    return;
  }
  await interaction.showModal(modal);
}

// 管理画面の「削除」ボタン: リマインダーを取り消し、一覧を表示し直す。
async function deleteReminder(
  interaction: ButtonInteraction,
  guild: Guild,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubButtonDeps,
): Promise<void> {
  const getActive = deps.getActiveForAuthor ?? getActiveForAuthor;
  const cancelReminder = deps.cancelReminderForAuthor ?? cancelReminderForAuthor;
  const listActive = deps.listActiveByType ?? listActiveByType;

  const rowId = interaction.customId.slice("rem_manage_delete:".length);
  const guildId = guild.id;
  const userId = interaction.user.id;
  const current = await getActive(ctx, guildId, userId, rowId);
  if (!current) {
    await replyReminderInfo(interaction, "エラー", "対象が見つからないか、すでに無効です。");
    return;
  }
  await interaction.deferUpdate();
  try {
    const updated = await withReminderDispatchLock(rowId, async () => {
      const count = await cancelReminder(ctx, guildId, userId, rowId);
      clearReminderRetryState(rowId);
      clearRecurringPermanentSkipWarned(rowId);
      clearPendingDispatchUpdate(rowId);
      return count;
    });
    const notice =
      updated > 0
        ? `#${rowId} を削除しました。`
        : `#${rowId} はすでに送信済みか、他の処理で更新されました。`;
    const rows = await listActive(ctx, guildId, userId, current.ev_type);
    await interaction.editReply(buildManageListPayload(current.ev_type, rows, notice));
  } catch (err) {
    await handleDeferredPanelError(interaction, ctx, err, {
      action: "delete",
      rowId,
      evType: current.ev_type,
      guildId,
      userId,
      listActive,
    });
  }
}

// リマインダーをすぐに送る。定期実行と重ならないよう、dispatch lock を持った状態で呼ぶ。
async function postReminderNow(
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubButtonDeps,
  guildId: string,
  userId: string,
  initial: ReminderRow,
) {
  const getRow = deps.getReminderRowForAuthor ?? getReminderRowForAuthor;
  const applyDispatch = deps.applyDispatchResult ?? applyDispatchResult;
  const sendReminder = deps.sendReminderHubMessage ?? sendReminderHubMessage;
  const nowFn = deps.now ?? Date.now;

  const fresh = await getRow(ctx, guildId, userId, initial.id);
  if (!fresh || fresh.status !== "pending" || fresh.fire_at !== initial.fire_at) {
    return { kind: "already_processed" as const, row: fresh ?? initial };
  }
  if (hasPendingDispatchUpdate(fresh.id, fresh.fire_at)) {
    return { kind: "already_processed" as const, row: fresh };
  }
  let sendResult: ReminderSendResult;
  try {
    sendResult = await sendReminder(ctx, fresh);
  } catch (err) {
    sendResult = { delivered: false, channelError: err, dmError: undefined, permanent: false };
  }
  if (!sendResult.delivered) {
    ctx.log.error(
      {
        channelError: sendResult.channelError,
        dmError: sendResult.dmError,
        permanent: sendResult.permanent,
        reminderId: fresh.id,
        channelId: fresh.channel_id,
      },
      "manual reminder delivery failed",
    );
    return { kind: "failed" as const, row: fresh };
  }
  clearReminderRetryState(fresh.id);
  clearRecurringPermanentSkipWarned(fresh.id);
  const nextFireAt = computeNextFireAtForRow(fresh, true, nowFn());
  try {
    await applyDispatch(ctx, fresh, true, undefined, nextFireAt);
  } catch (err) {
    recordPendingDispatchUpdate(fresh, true, "delivered", nextFireAt);
    ctx.log.error(
      { err, reminderId: fresh.id, channelId: fresh.channel_id },
      "manual reminder delivered but DB update failed; queued for retry",
    );
  }
  return { kind: "delivered" as const, row: fresh };
}

// 管理画面の「今すぐ投稿」ボタン: リマインダーを送り、結果を表示する。
async function postReminder(
  interaction: ButtonInteraction,
  guild: Guild,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubButtonDeps,
): Promise<void> {
  const getRow = deps.getReminderRowForAuthor ?? getReminderRowForAuthor;
  const getActive = deps.getActiveForAuthor ?? getActiveForAuthor;
  const listActive = deps.listActiveByType ?? listActiveByType;

  const rowId = interaction.customId.slice("rem_manage_post:".length);
  const guildId = guild.id;
  const userId = interaction.user.id;
  const initial = await getRow(ctx, guildId, userId, rowId);
  if (!initial) {
    await replyReminderInfo(interaction, "エラー", "対象が見つからないか、すでに無効です。");
    return;
  }
  await interaction.deferUpdate();
  try {
    // Bot 側の理由で投稿できないときは止めない。送信処理が本人への DM に切り替える。
    const sendability = await checkSendableGuildChannel(guild, initial.channel_id, ctx.log, userId);
    if (!sendability.ok && !isBotSideSendabilityError(sendability)) {
      const notice = formatChannelSendabilityError(sendability);
      const refreshed = await getActive(ctx, guildId, userId, rowId);
      if (refreshed) {
        await interaction.editReply(buildManageDetailPayload(refreshed, notice));
      } else {
        const kindFromRow = reminderRowStoredData(initial).ev_type;
        const rows = await listActive(ctx, guildId, userId, kindFromRow);
        await interaction.editReply(buildManageListPayload(kindFromRow, rows, notice));
      }
      return;
    }
    const outcome = await withReminderDispatchLock(rowId, () => postReminderNow(ctx, deps, guildId, userId, initial));

    const notice =
      outcome.kind === "already_processed"
        ? `#${rowId} はすでに送信済みか、他の処理で更新されました。`
        : outcome.kind === "failed"
          ? `#${rowId} の送信に失敗しました。`
          : `#${rowId} を即時投稿しました。`;

    const refreshed = await getActive(ctx, guildId, userId, rowId);
    if (refreshed) {
      await interaction.editReply(buildManageDetailPayload(refreshed, notice));
    } else {
      const kindFromRow = reminderRowStoredData(outcome.row).ev_type;
      const rows = await listActive(ctx, guildId, userId, kindFromRow);
      await interaction.editReply(buildManageListPayload(kindFromRow, rows, notice));
    }
  } catch (err) {
    await handleDeferredPanelError(interaction, ctx, err, {
      action: "post",
      rowId,
      evType: reminderRowStoredData(initial).ev_type,
      guildId,
      userId,
      listActive,
    });
  }
}

// リマインダーのボタンを、それぞれの処理へ振り分ける。
export async function handleReminderHubButton(
  interaction: ButtonInteraction,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubButtonDeps = {},
): Promise<boolean> {
  if (!isReminderSystemButtonId(interaction.customId)) return false;

  const id = interaction.customId;
  const createChannelKind = getCustomIdSuffix(id, "rem_create_channel_id:");
  const createKind = CREATE_BUTTON_KINDS[id];
  const isOpenList = id === "reminder_manage" || id === "reminder_list";
  const isShowList =
    id.startsWith("rem_manage_tab:")
    || id.startsWith("rem_manage_back:")
    || id.startsWith("rem_manage_refresh:");
  const manageAction = id.startsWith("rem_manage_edit:")
    ? openEditModal
    : id.startsWith("rem_manage_delete:")
      ? deleteReminder
      : id.startsWith("rem_manage_post:")
        ? postReminder
        : null;
  if (createChannelKind === null && !createKind && !isOpenList && !isShowList && !manageAction) {
    return false;
  }

  const guild = interaction.guild;
  if (!guild) {
    await replyReminderInfo(interaction, "エラー", "サーバー内でのみ利用できます。");
    return true;
  }

  if (createChannelKind !== null) {
    const kind = normalizeEventType(createChannelKind);
    await interaction.showModal(buildCreateModal(kind));
  } else if (createKind) {
    await interaction.reply(ephemeralComponentPayload(buildCreateChannelPayload(createKind)));
  } else if (isOpenList) {
    const payload = await buildManageListForUser(ctx, guild.id, interaction.user.id, "reminder");
    await interaction.reply(ephemeralComponentPayload(payload));
  } else if (isShowList) {
    const kind = normalizeEventType(id.split(":")[1] ?? "reminder");
    const payload = await buildManageListForUser(ctx, guild.id, interaction.user.id, kind);
    await interaction.update(payload);
  } else if (manageAction) {
    await manageAction(interaction, guild, ctx, deps);
  }
  return true;
}
