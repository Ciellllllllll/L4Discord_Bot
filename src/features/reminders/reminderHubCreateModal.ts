import type { Guild, ModalSubmitInteraction } from "discord.js";
import { MessageFlags } from "discord.js";
import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import {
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
import { createReminderHubEntry } from "./reminderHubRepo.js";
import { EVENT_META, formatDue, normalizeEventType } from "./reminderHubTypes.js";

// リマインダーの作成モーダルが送信されたときの処理。
export async function submitCreateModal(
  interaction: ModalSubmitInteraction,
  guild: Guild,
  ctx: ReminderHubHandlerDeps,
  deps: ReminderHubModalDeps,
): Promise<void> {
  const parts = interaction.customId.split(":");
  if (parts[0] !== "reminder_modal" || parts.length !== 2) {
    await replyReminderInfo(interaction, "エラー", "モーダルIDが不正です。");
    return;
  }
  const createEntry = deps.createReminderHubEntry ?? createReminderHubEntry;
  const kindRaw = parts[1] ?? "reminder";
  const kind = normalizeEventType(kindRaw);
  const channelId = interaction.fields.getTextInputValue("channel_id").trim();
  if (!channelId || !/^\d+$/.test(channelId)) {
    await replyReminderInfo(interaction, "エラー", "チャンネルが不正です。");
    return;
  }

  const { title, body, dueRaw, recRaw } = readReminderModalTexts(interaction);

  const schedule = await parseScheduleOrReply(interaction, dueRaw, recRaw);
  if (!schedule) {
    return;
  }
  const { dueAt, recurrence } = schedule;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    if (!await ensureSendableOrEditReply(interaction, guild, channelId, ctx)) {
      return;
    }

    const newId = await createEntry(ctx, {
      guildId: guild.id,
      authorId: interaction.user.id,
      evType: kind,
      title,
      body,
      channelId,
      fireAt: dueAt,
      recurrence,
    });

    const embed = new ComponentCardBuilder()
      .setTitle(`${EVENT_META[kind].label}を作成しました`)
      .setDescription(`ID: **${newId}**`)
      .addFields(
        { name: "投稿先", value: `<#${channelId}>`, inline: true },
        { name: "期限", value: formatDue(dueAt.toISOString()), inline: true },
        { name: "繰り返し", value: recurrence ? recRaw : "なし", inline: true },
      );
    await interaction.editReply(componentCardsPayload([embed]));
  } catch (err) {
    ctx.log.error(
      { err, guildId: guild.id, channelId, evType: kind, action: "create" },
      "reminder create modal failed after deferReply",
    );
    await editReplySaveFailed(
      interaction,
      ctx,
      { guildId: guild.id, channelId, evType: kind, action: "create" },
      "failed to edit deferred reminder create reply with error payload",
    );
  }
}
