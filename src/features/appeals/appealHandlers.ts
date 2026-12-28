import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import type { Selectable } from "kysely";
import type { AppealsRow } from "../../core/db/types.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import { isAdmin } from "../../core/permission.js";
import {
  APPEAL_REASON_FIELD,
  APPEAL_START_PREFIX,
  APPEAL_SUBMIT_PREFIX,
} from "./appealConstants.js";
import {
  deletePendingAppealStartContext,
  getPendingAppealStartContext,
  type PendingAppealStartCtx,
} from "./appealPending.js";
import { createAppealRecord, getAppealById, patchAppeal } from "./appealRepo.js";
import {
  buildAppealReviewEmbed,
  buildThreadJumpRows,
  extractAppealReviewContextFromMessage,
  formatUserRequesterInfo,
  parseAppealReviewCustomId,
} from "./appealReviewUi.js";
import {
  applyAppealApproveRemoveTimeout,
  clearAppealStartButton,
  closeAppealReviewThread,
  createAppealHoldThread,
  notifyAppealUserResult,
  sendAppealReviewMessage,
} from "./appealService.js";
import { safeText } from "./appealText.js";

/**
 * modmail の cancelPendingRepliesByAppeal と同じシグネチャ。
 * appeals は modmail を直接 import せず、組み立て時に実装を受け取る。
 */
export type CancelPendingModmailReplies = (
  ctx: Pick<CoreDeps, "config" | "ticketDb" | "log" | "client">,
  appealId: string,
) => Promise<void>;

/**
 * 異議申し立てを、処罰の検知記録へ結び付ける実装。
 * appeals は detecter を直接 import せず、組み立て時に実装を受け取る。
 */
export type LinkAppealToDetecterIncident = (
  ctx: Pick<CoreDeps, "db">,
  incidentId: string,
  appealId: string,
) => Promise<void>;

// 異議申し立てのボタン・モーダル処理が使う依存。呼び出し先 (appealService と
// cancelPendingModmailReplies) も同じ項目を使うため、この型を使う関数は全項目を使う。
type AppealHandlerDeps =
  & Pick<CoreDeps, "config" | "db" | "log" | "client" | "ticketDb">
  & {
    cancelPendingModmailReplies: CancelPendingModmailReplies;
    linkAppealToDetecterIncident: LinkAppealToDetecterIncident;
  };

const reviewActionLocks = new Set<string>();

async function deferReplyGuildEphemeral(interaction: ButtonInteraction | ModalSubmitInteraction): Promise<boolean> {
  if (interaction.deferred || interaction.replied) return true;
  try {
    if (interaction.guildId) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } else {
      await interaction.deferReply();
    }
    return true;
  } catch {
    return false;
  }
}

async function respondEphemeralOrEdit(
  interaction: ModalSubmitInteraction,
  payload: { content: string },
): Promise<void> {
  const ephemeral = Boolean(interaction.guildId);
  const flags = ephemeral ? MessageFlags.Ephemeral : undefined;
  try {
    if (interaction.deferred) {
      await interaction.editReply({ content: payload.content });
      return;
    }
    if (interaction.replied) {
      await interaction.followUp({ ...payload, ...(flags !== undefined ? { flags } : {}) });
      return;
    }
    await interaction.reply({ ...payload, ...(flags !== undefined ? { flags } : {}) });
  } catch {}
}

async function respondReviewEphemeral(interaction: ButtonInteraction, content: string): Promise<void> {
  try {
    if (interaction.deferred) {
      await interaction.editReply({ content });
      return;
    }
    if (interaction.replied) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  } catch {}
}

export async function handleAppealStartButton(interaction: ButtonInteraction, ctx: Pick<CoreDeps, "log">): Promise<boolean> {
  const ctxId = getCustomIdSuffix(interaction.customId, APPEAL_START_PREFIX);
  if (ctxId === null) {
    return false;
  }
  const pending = getPendingAppealStartContext(ctxId);
  if (!pending) {
    await interaction.reply({
      content: "この異議申し立てボタンは期限切れです。",
      ...(interaction.guildId ? { flags: MessageFlags.Ephemeral } : {}),
    });
    return true;
  }
  if (interaction.user.id !== pending.userId) {
    await interaction.reply({
      content: "このボタンは対象ユーザーのみ利用できます。",
      ...(interaction.guildId ? { flags: MessageFlags.Ephemeral } : {}),
    });
    return true;
  }
  if (pending.buttonFired) {
    await interaction.message?.edit({ components: [] }).catch(() => undefined);
    await interaction.reply({
      content: "この異議申し立てボタンはすでに使用済みです。",
      ...(interaction.guildId ? { flags: MessageFlags.Ephemeral } : {}),
    });
    return true;
  }

  pending.sourceChannelId = interaction.channelId;
  pending.sourceMessageId = interaction.message?.id ?? null;

  const modal = new ModalBuilder()
    .setCustomId(`${APPEAL_SUBMIT_PREFIX}${ctxId}`)
    .setTitle("異議申し立て")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(APPEAL_REASON_FIELD)
          .setLabel("申請理由")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(1000)
          .setPlaceholder("処罰の見直しを希望する理由を記入してください。"),
      ),
    );

  try {
    await interaction.showModal(modal);
  } catch (e) {
    ctx.log.warn({ err: e }, "appeal: show modal failed");
    await interaction.reply({
      content: "モーダルの表示に失敗しました。時間をおいて再試行してください。",
      ...(interaction.guildId ? { flags: MessageFlags.Ephemeral } : {}),
    });
  }
  return true;
}

// 申請の保存後に別スキーマへの更新や Discord 投稿で失敗しても、再試行で二重の申請を作らない。
async function ensureAppealRecord(
  ctx: AppealHandlerDeps,
  pending: PendingAppealStartCtx,
  reason: string,
): Promise<{ id: string; code: string }> {
  if (pending.appealId) {
    const existing = await getAppealById(ctx, pending.appealId);
    if (existing) {
      // 審査メッセージを投稿済みなら、審査者が見ている内容とずれるため理由は更新しない。
      if (!existing.review_message_id && !pending.reviewMessageId) {
        await patchAppeal(ctx, existing.id, { appeal_reason: reason });
      }
      return { id: existing.id, code: existing.code };
    }
  }

  const created = await createAppealRecord(ctx, pending, reason);
  pending.appealId = created.id;
  return created;
}

export async function handleAppealSubmitModal(interaction: ModalSubmitInteraction, ctx: AppealHandlerDeps): Promise<boolean> {
  const ctxId = getCustomIdSuffix(interaction.customId, APPEAL_SUBMIT_PREFIX);
  if (ctxId === null) {
    return false;
  }
  const pending = getPendingAppealStartContext(ctxId);
  if (!pending) {
    await respondEphemeralOrEdit(interaction, { content: "異議申し立て情報が期限切れです。" });
    return true;
  }
  if (interaction.user.id !== pending.userId) {
    await respondEphemeralOrEdit(interaction, { content: "このフォームは対象ユーザーのみ送信できます。" });
    return true;
  }
  if (pending.buttonFired) {
    await respondEphemeralOrEdit(interaction, { content: "この異議申し立てフォームはすでに送信済みです。" });
    return true;
  }

  pending.buttonFired = true;

  const deferred = await deferReplyGuildEphemeral(interaction);
  if (!deferred && !interaction.deferred && !interaction.replied) {
    pending.buttonFired = false;
    return true;
  }

  try {
    const reason = safeText(interaction.fields.getTextInputValue(APPEAL_REASON_FIELD), "-");
    const created = await ensureAppealRecord(ctx, pending, reason);

    if (pending.detecterIncidentId) {
      await ctx.linkAppealToDetecterIncident(ctx, pending.detecterIncidentId, created.id);
    }

    const appeal = await getAppealById(ctx, created.id);
    if (!appeal) {
      throw new Error("appeal row missing after insert");
    }

    if (!appeal.review_message_id) {
      if (pending.reviewMessageId) {
        await patchAppeal(ctx, appeal.id, { review_message_id: pending.reviewMessageId });
      } else {
        const requester = formatUserRequesterInfo(interaction.user, pending.guildId);
        const reviewMsg = await sendAppealReviewMessage(ctx, appeal, requester);
        if (reviewMsg) {
          pending.reviewMessageId = reviewMsg.id;
          await patchAppeal(ctx, appeal.id, { review_message_id: reviewMsg.id });
        } else {
          ctx.log.warn({ appealId: created.id }, "appeal: review channel message not sent (check APPEAL_REVIEW_CHANNEL_ID)");
        }
      }
    }

    await clearAppealStartButton(ctx, pending);
    deletePendingAppealStartContext(ctxId);
    await respondEphemeralOrEdit(interaction, {
      content: `異議申し立てを受け付けました。受付番号: ${created.code}`,
    });
  } catch (e) {
    pending.buttonFired = false;
    ctx.log.warn({ err: e }, "appeal: submit failed");
    await respondEphemeralOrEdit(interaction, {
      content: "異議申し立ての作成に失敗しました。時間をおいて再試行してください。",
    });
  }
  return true;
}

// 異議申し立ての審査: 申請者の表示情報を用意する。ユーザーを取得できないときは ID で代用する。
async function resolveAppealRequester(interaction: ButtonInteraction, appeal: Selectable<AppealsRow>) {
  const applicant = await interaction.client.users.fetch(appeal.user_id).catch(() => null);
  if (applicant) {
    return formatUserRequesterInfo(applicant, appeal.guild_id);
  }
  return {
    tag: appeal.user_id,
    displayName: appeal.user_id,
    userId: appeal.user_id,
    guildId: appeal.guild_id,
  };
}

// 異議申し立ての審査: 申請を保留にし、審査用スレッドを作って申請者へ知らせる。
async function holdAppeal(
  interaction: ButtonInteraction,
  ctx: AppealHandlerDeps,
  appeal: Selectable<AppealsRow>,
  reviewContext: { userId: string; guildId: string },
  note: string,
): Promise<void> {
  if (appeal.status !== "pending") {
    await respondReviewEphemeral(interaction, `この申請は既に ${appeal.status} です。`);
    return;
  }

  const holdThreadResult = await createAppealHoldThread(interaction, ctx, appeal, {
    userId: reviewContext.userId || appeal.user_id,
    guildId: reviewContext.guildId || interaction.guildId || appeal.guild_id,
  });
  if (!holdThreadResult?.thread) {
    await respondReviewEphemeral(interaction, "保留スレッドの作成に失敗しました。");
    return;
  }

  await patchAppeal(ctx, appeal.id, {
    status: "hold",
    reviewer_id: interaction.user.id,
    review_note: `${note} (hold)`,
    hold_thread_id: holdThreadResult.thread.id,
  });
  const fresh = await getAppealById(ctx, appeal.id);
  if (!fresh) {
    await respondReviewEphemeral(interaction, "申請の更新に失敗しました。");
    return;
  }

  // 審査画面を更新し、申請者と審査者へ結果を知らせる。
  const requester = await resolveAppealRequester(interaction, fresh);
  const jumpRows = buildThreadJumpRows(
    interaction.guildId || reviewContext.guildId || appeal.guild_id,
    holdThreadResult.thread.id,
  );
  await interaction.message
    ?.edit({
      ...componentCardsPayload([buildAppealReviewEmbed(fresh, requester)], jumpRows),
    })
    .catch(() => undefined);
  await notifyAppealUserResult(ctx, fresh, "hold", "審査は保留となり、スタッフが継続審査します。");
  await respondReviewEphemeral(interaction, `保留に変更しました。審査スレッド: <#${holdThreadResult.thread.id}>`);
}

// 異議申し立ての審査: 申請を承認または却下し、申請者へ知らせる。
async function resolveAppeal(
  interaction: ButtonInteraction,
  ctx: AppealHandlerDeps,
  appeal: Selectable<AppealsRow>,
  reviewContext: { userId: string; guildId: string },
  nextStatus: "approved" | "rejected",
  isThreadPanel: boolean,
  note: string,
): Promise<void> {
  if (!["pending", "hold"].includes(appeal.status)) {
    await respondReviewEphemeral(interaction, `この申請は既に ${appeal.status} です。`);
    return;
  }

  // タイムアウトの処罰を承認したときは、状態を保存する前に解除する。
  if (nextStatus === "approved" && appeal.punishment_type === "timeout") {
    const guildId = reviewContext.guildId || interaction.guildId || appeal.guild_id;
    const userId = reviewContext.userId || appeal.user_id;
    const untimeoutApplied = await applyAppealApproveRemoveTimeout(ctx, appeal, guildId, userId);
    if (!untimeoutApplied) {
      await respondReviewEphemeral(interaction, "処罰解除に失敗しました。BOT の権限と対象ユーザー状態を確認してください。");
      return;
    }
  }

  await ctx.cancelPendingModmailReplies(ctx, appeal.id);
  await patchAppeal(ctx, appeal.id, {
    status: nextStatus,
    reviewer_id: interaction.user.id,
    review_note: note,
  });
  const fresh = await getAppealById(ctx, appeal.id);
  if (!fresh) {
    await respondReviewEphemeral(interaction, "申請の更新に失敗しました。");
    return;
  }

  // 審査画面を更新し、申請者と審査者へ結果を知らせる。
  const requester = await resolveAppealRequester(interaction, fresh);
  await interaction.message
    ?.edit({
      ...componentCardsPayload([buildAppealReviewEmbed(fresh, requester)], []),
    })
    .catch(() => undefined);
  await notifyAppealUserResult(ctx, fresh, nextStatus, note);
  if (isThreadPanel && interaction.channel?.isThread()) {
    await closeAppealReviewThread(interaction.channel, `appeal ${appeal.code} ${nextStatus}`);
  }
  await respondReviewEphemeral(interaction, `申請 ${appeal.code} を ${nextStatus} に更新しました。`);
}

// 異議申し立ての審査: 申請を読み、押されたボタンに応じて保留・承認・却下へ振り分ける。
async function reviewAppeal(
  interaction: ButtonInteraction,
  ctx: AppealHandlerDeps,
  parsed: { appealId: string; action: string; isThreadPanel: boolean },
): Promise<void> {
  const appeal = await getAppealById(ctx, parsed.appealId);
  if (!appeal) {
    await respondReviewEphemeral(interaction, "申請が見つかりません。");
    return;
  }

  const reviewContext = extractAppealReviewContextFromMessage(interaction.message);
  const note = `reviewed by ${interaction.user.id}`;
  if (!parsed.isThreadPanel && parsed.action === "hold") {
    await holdAppeal(interaction, ctx, appeal, reviewContext, note);
    return;
  }
  if (parsed.action !== "reject" && parsed.action !== "approve") {
    await respondReviewEphemeral(interaction, "無効な操作です。");
    return;
  }
  const nextStatus = parsed.action === "approve" ? "approved" : "rejected";
  await resolveAppeal(interaction, ctx, appeal, reviewContext, nextStatus, parsed.isThreadPanel, note);
}

// 異議申し立ての審査ボタンの入口。権限と二重操作を確認してから審査を行う。
export async function handleAppealReviewButton(interaction: ButtonInteraction, ctx: AppealHandlerDeps): Promise<boolean> {
  const parsed = parseAppealReviewCustomId(interaction.customId);
  if (!parsed) return false;

  if (!interaction.guildId || !interaction.member) {
    await interaction.reply({ content: "ギルド内でのみ利用できます。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const member = await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "審査操作を行う権限がありません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const reviewLockKey = `${interaction.customId}:${interaction.message?.id ?? ""}`;
  if (reviewActionLocks.has(reviewLockKey)) {
    await interaction.reply({ content: "この審査操作は現在処理中です。", flags: MessageFlags.Ephemeral });
    return true;
  }
  reviewActionLocks.add(reviewLockKey);

  const deferred = await deferReplyGuildEphemeral(interaction);
  if (!deferred && !interaction.deferred && !interaction.replied) {
    reviewActionLocks.delete(reviewLockKey);
    return true;
  }

  try {
    await reviewAppeal(interaction, ctx, parsed);
  } catch (e) {
    ctx.log.warn({ err: e }, "appeal: review failed");
    await respondReviewEphemeral(interaction, "申請の審査中にエラーが発生しました。");
  } finally {
    reviewActionLocks.delete(reviewLockKey);
  }
  return true;
}
