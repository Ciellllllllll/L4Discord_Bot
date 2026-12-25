import type { Guild, ModalSubmitInteraction } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import {
  checkSendableGuildChannel,
  formatChannelSendabilityError,
  isBotSideSendabilityError,
  makeInfoEmbed,
  replyReminderInfo,
  type ReminderHubHandlerDeps,
} from "./reminderHubCommon.js";
import { parseDueAt, parseRecurrenceInput } from "./reminderHubTypes.js";

// リマインダーの作成・編集モーダルに共通の処理。

// 入力欄の文字を読み取る。
export function readReminderModalTexts(interaction: ModalSubmitInteraction) {
  return {
    title: interaction.fields.getTextInputValue("title").trim(),
    body: interaction.fields.getTextInputValue("body").trim(),
    dueRaw: interaction.fields.getTextInputValue("due_at").trim(),
    recRaw: interaction.fields.getTextInputValue("recurrence").trim(),
  };
}

// 期限と繰り返しを読み取る。形式が違うときは、本人に知らせて null を返す。
export async function parseScheduleOrReply(
  interaction: ModalSubmitInteraction,
  dueRaw: string,
  recRaw: string,
) {
  const dueAt = parseDueAt(dueRaw);
  if (!dueAt) {
    await replyReminderInfo(interaction, "入力エラー", "期限の形式が不正か、日時が遠すぎます。");
    return null;
  }
  const recParse = parseRecurrenceInput(recRaw);
  if (!recParse.valid) {
    await replyReminderInfo(interaction, "入力エラー", "繰り返しは `10m` `1h` `1d` 形式で、10年（`3650d`）以内にしてください。");
    return null;
  }
  return { dueAt, recurrence: recParse.value };
}

// 投稿先に送れるかを確認する。送れないときは、理由を表示して false を返す。
export async function ensureSendableOrEditReply(
  interaction: ModalSubmitInteraction,
  guild: Guild,
  channelId: string,
  ctx: ReminderHubHandlerDeps,
  isChannelUnchanged = false,
): Promise<boolean> {
  const sendability = await checkSendableGuildChannel(
    guild,
    channelId,
    ctx.log,
    interaction.user.id,
  );
  // 投稿先を変えない編集は、Bot が今は投稿できなくても保存できるようにする。
  if (sendability.ok || (isChannelUnchanged && isBotSideSendabilityError(sendability))) {
    return true;
  }
  const title = sendability.reason === "temporary_error" ? "一時エラー" : "入力エラー";
  await interaction.editReply(
    componentCardsPayload([makeInfoEmbed(title, formatChannelSendabilityError(sendability))]),
  );
  return false;
}

// 保存に失敗したことを表示する。表示にも失敗したときは、ログに残す。
export async function editReplySaveFailed(
  interaction: ModalSubmitInteraction,
  ctx: ReminderHubHandlerDeps,
  logContext: Record<string, unknown>,
  editFailedMessage: string,
): Promise<void> {
  try {
    await interaction.editReply(
      componentCardsPayload([
        makeInfoEmbed("エラー", "保存に失敗しました。時間をおいて再度お試しください。"),
      ]),
    );
  } catch (editErr) {
    ctx.log.error({ err: editErr, ...logContext }, editFailedMessage);
  }
}
