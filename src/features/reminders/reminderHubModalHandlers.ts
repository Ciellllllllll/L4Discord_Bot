import type { ModalSubmitInteraction } from "discord.js";
import {
  replyReminderInfo,
  type ReminderHubHandlerDeps,
  type ReminderHubModalDeps,
} from "./reminderHubCommon.js";
import { submitCreateModal } from "./reminderHubCreateModal.js";
import { submitEditModal } from "./reminderHubEditModal.js";
import { EDIT_MODAL_PREFIX } from "./reminderHubTypes.js";

// リマインダーのモーダルを、作成と編集へ振り分ける。
export async function handleReminderHubModal(
  interaction: ModalSubmitInteraction,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubModalDeps = {},
): Promise<boolean> {
  const isCreate = interaction.customId.startsWith("reminder_modal:");
  if (!isCreate && !interaction.customId.startsWith(`${EDIT_MODAL_PREFIX}:`)) {
    return false;
  }
  if (!interaction.guild) {
    await replyReminderInfo(interaction, "エラー", "サーバー内でのみ利用できます。");
    return true;
  }
  const submit = isCreate ? submitCreateModal : submitEditModal;
  await submit(interaction, interaction.guild, ctx, deps);
  return true;
}
