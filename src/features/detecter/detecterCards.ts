import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { ComponentCardBuilder } from "../../core/componentCard.js";
import type { TimeoutRecordStatus } from "../../core/db/types.js";
import type { TimeoutRecord } from "./detecterTimeoutRecordRepo.js";

export type PunishmentType = "ban" | "kick" | "timeout";

export type PunishmentEvent = {
  eventId: string;
  punishmentType: PunishmentType;
  guildId: string;
  targetUserId: string;
  actorUserId: string;
  detectedReason: string;
  timeoutStart: number;
  timeoutEnd: number;
  promptChannelId: string;
  promptMessageId: string;
  reasonButtonFired: boolean;
  createdAt: Date;
  auditId: string;
};

// 処罰の記録: カードに表示する内容。reason が null のときは理由が未入力。
export type PunishmentCardView = {
  punishmentType: PunishmentType;
  targetUserId: string;
  actorUserId: string;
  reason: string | null;
  status: TimeoutRecordStatus;
  timeoutEnd: Date;
  endedAt: Date | null;
};

// 投票で決まった処罰の理由の末尾に付く、承認者を表す機械用の文字。
const APPROVER_SUFFIX_PATTERN = /\s*approved_by=\d+\s*$/;

export function viewFromEvent(event: PunishmentEvent, reason: string | null): PunishmentCardView {
  return {
    punishmentType: event.punishmentType,
    targetUserId: event.targetUserId,
    actorUserId: event.actorUserId,
    reason,
    status: "active",
    timeoutEnd: new Date(event.timeoutEnd * 1000),
    endedAt: null,
  };
}

export function viewFromTimeoutRecord(record: TimeoutRecord): PunishmentCardView {
  return {
    punishmentType: "timeout",
    targetUserId: record.target_id,
    actorUserId: record.actor_id,
    reason: record.reason,
    status: record.status,
    timeoutEnd: record.timeout_end,
    endedAt: record.ended_at,
  };
}

function titleOf(view: PunishmentCardView): string {
  if (view.punishmentType === "ban") {
    return "🔨 BAN";
  }
  if (view.punishmentType === "kick") {
    return "👢 キック";
  }
  switch (view.status) {
    case "active":
      return "🔴 タイムアウト中";
    case "released":
      return "🔓 タイムアウト解除済み";
    case "expired":
      return "✅ タイムアウト終了";
    case "banned":
      return "🔨 BANにより終了";
  }
}

function endLabelOf(status: Exclude<TimeoutRecordStatus, "active">): string {
  switch (status) {
    case "released":
      return "解除を確認";
    case "expired":
      return "終了";
    case "banned":
      return "BANを確認";
  }
}

// 残り時間（<t:...:R>）は、Discord の画面が自動で更新する。
function timeoutTimeLine(view: PunishmentCardView): string {
  const endSeconds = Math.floor(view.timeoutEnd.getTime() / 1000);
  if (view.status === "active") {
    return `**終了予定** <t:${endSeconds}:f>（<t:${endSeconds}:R>）`;
  }
  const endedSeconds = Math.floor((view.endedAt ?? view.timeoutEnd).getTime() / 1000);
  return `**${endLabelOf(view.status)}** <t:${endedSeconds}:f>`;
}

function readableReason(reason: string): string {
  return reason.replace(APPROVER_SUFFIX_PATTERN, "");
}

// 処罰の記録: モデレーター用のログカードを作る。理由の入力待ちのときだけ、依頼文を足す。
export function buildPunishmentLogCard(
  view: PunishmentCardView,
  isWaitingForReason: boolean,
): ComponentCardBuilder {
  const lines = [
    `**対象** <@${view.targetUserId}>`,
    `**実行者** <@${view.actorUserId}>`,
    `**理由** ${view.reason === null ? "未入力" : readableReason(view.reason)}`,
  ];
  if (view.punishmentType === "timeout") {
    lines.push(timeoutTimeLine(view));
  }
  if (isWaitingForReason) {
    lines.push("", `<@${view.actorUserId}> 理由を入力すると、本人に通知されます。`);
  }
  return new ComponentCardBuilder().setTitle(titleOf(view)).setDescription(lines.join("\n"));
}

// 処罰の記録: 理由を入力するボタン。customId は投稿済みのボタンと同じ形式を保つ。
export function buildReasonButtonRow(eventId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`detecter:reasonPrompt:${eventId}`)
      .setLabel("理由を入力")
      .setStyle(ButtonStyle.Primary),
  );
}

// 処罰の記録: 本人に DM で送るカードを作る。異議申し立てのボタンがあるときだけ、案内文を足す。
export function buildTargetPunishmentDmCard(
  view: PunishmentCardView,
  options: { guildName: string; defaultReasonText: string; canAppeal: boolean; appealUrl?: string },
): ComponentCardBuilder {
  const reason = view.reason === null ? options.defaultReasonText : readableReason(view.reason);
  const lines = [`**サーバー** ${options.guildName}`, `**理由** ${reason}`];
  if (view.punishmentType === "timeout") {
    lines.push(timeoutTimeLine(view));
  }
  if (options.canAppeal) {
    lines.push("", "納得できない場合は、下のボタンから異議を送れます。");
    if (options.appealUrl) {
      lines.push(options.appealUrl.slice(0, 1000));
    }
  }
  return new ComponentCardBuilder().setTitle(titleOf(view)).setDescription(lines.join("\n"));
}
