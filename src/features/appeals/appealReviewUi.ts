import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Message,
  type User,
} from "discord.js";
import { ComponentCardBuilder } from "../../core/componentCard.js";
import type { Selectable } from "kysely";
import type { AppealsRow } from "../../core/db/types.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import { APPEAL_REVIEW_PREFIX, APPEAL_REVIEW_THREAD_PREFIX } from "./appealConstants.js";
import { safeText } from "./appealText.js";

// 異議申し立ての審査画面の部品と、その読み取り。

/** 審査メッセージ・モーダル周りの表示用（承認・却下後は更新しない） */
export function appealStatusLabel(status: string): string {
  if (status === "pending") return "審査待ち";
  if (status === "hold") return "保留中";
  if (status === "approved") return "承認済み";
  if (status === "rejected") return "却下";
  return safeText(status, "-");
}

export function buildAppealReviewEmbed(
  appeal: Selectable<AppealsRow>,
  requester: { tag: string; displayName: string; userId: string; guildId: string },
): ComponentCardBuilder {
  return new ComponentCardBuilder()
    .setTitle(`異議申し立て ${appeal.code}`)
    .setDescription("以下の内容を確認し、ボタンで審査してください。")
    .addFields(
      { name: "申請者", value: `${requester.displayName} (${requester.tag})`, inline: false },
      { name: "状態", value: appealStatusLabel(appeal.status), inline: true },
      { name: "処罰タイプ", value: safeText(appeal.punishment_type, "-"), inline: true },
      {
        name: "終了時刻",
        value: appeal.timeout_end ? `<t:${appeal.timeout_end}:F>` : "-",
        inline: true,
      },
      {
        name: "処罰理由",
        value: safeText(appeal.punishment_reason, "-").slice(0, 1000),
        inline: false,
      },
      {
        name: "申請理由",
        value: safeText(appeal.appeal_reason, "-").slice(0, 1000),
        inline: false,
      },
    )
    .setFooter({
      text: `appeal_id=${appeal.id} user_id=${requester.userId} guild_id=${requester.guildId}`,
    })
    .setTimestamp(new Date());
}

export function parseAppealReviewCustomId(customId: string): {
  appealId: string;
  action: string;
  isThreadPanel: boolean;
} | null {
  const threadRest = getCustomIdSuffix(customId, APPEAL_REVIEW_THREAD_PREFIX);
  if (threadRest !== null) {
    const lastPipe = threadRest.lastIndexOf("|");
    if (lastPipe <= 0) return null;
    const appealId = threadRest.slice(0, lastPipe);
    const action = threadRest.slice(lastPipe + 1);
    if (!appealId || !action) return null;
    return { appealId, action, isThreadPanel: true };
  }
  const reviewRest = getCustomIdSuffix(customId, APPEAL_REVIEW_PREFIX);
  if (reviewRest !== null) {
    const lastPipe = reviewRest.lastIndexOf("|");
    if (lastPipe <= 0) return null;
    const appealId = reviewRest.slice(0, lastPipe);
    const action = reviewRest.slice(lastPipe + 1);
    if (!appealId || !action) return null;
    return { appealId, action, isThreadPanel: false };
  }
  return null;
}

export function buildAppealReviewRows(appealId: string): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${APPEAL_REVIEW_PREFIX}${appealId}|hold`)
        .setLabel("保留")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${APPEAL_REVIEW_PREFIX}${appealId}|reject`)
        .setLabel("却下")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${APPEAL_REVIEW_PREFIX}${appealId}|approve`)
        .setLabel("承認")
        .setStyle(ButtonStyle.Success),
    ),
  ];
}

export function buildAppealThreadReviewRows(appealId: string): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${APPEAL_REVIEW_THREAD_PREFIX}${appealId}|reject`)
        .setLabel("却下")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${APPEAL_REVIEW_THREAD_PREFIX}${appealId}|approve`)
        .setLabel("承認")
        .setStyle(ButtonStyle.Success),
    ),
  ];
}

export function buildThreadJumpRows(guildId: string, threadId: string): ActionRowBuilder<ButtonBuilder>[] {
  const url = `https://discord.com/channels/${guildId}/${threadId}`;
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel("対応する（スレッドに移動する）")
        .setURL(url),
    ),
  ];
}

// 異議申し立て: 保留審査スレッドに置くカードを作る。
export function buildAppealHoldCard(
  appeal: Selectable<AppealsRow>,
  reviewContext: { userId: string; guildId: string },
  fallbackGuildId: string,
): ComponentCardBuilder {
  return new ComponentCardBuilder()
    .setTitle(`異議申し立て ${appeal.code}（保留審査）`)
    .setDescription("保留審査スレッドです。内容を確認して却下または承認を選択してください。")
    .addFields(
      { name: "申請者", value: `<@${reviewContext.userId || appeal.user_id}>`, inline: false },
      { name: "状態", value: appealStatusLabel("hold"), inline: true },
      { name: "処罰タイプ", value: safeText(appeal.punishment_type, "-"), inline: true },
      {
        name: "終了時刻",
        value: appeal.timeout_end ? `<t:${appeal.timeout_end}:F>` : "-",
        inline: true,
      },
      {
        name: "処罰理由",
        value: safeText(appeal.punishment_reason, "-").slice(0, 1000),
        inline: false,
      },
      {
        name: "申請理由",
        value: safeText(appeal.appeal_reason, "-").slice(0, 1000),
        inline: false,
      },
    )
    .setFooter({
      text: `appeal_id=${appeal.id} user_id=${reviewContext.userId || appeal.user_id} guild_id=${reviewContext.guildId || fallbackGuildId}`,
    })
    .setTimestamp(new Date());
}

// 異議申し立て: 申請者へ DM で送る審査結果のカードを作る。
export function buildAppealResultCard(appeal: Selectable<AppealsRow>, result: string, note: string): ComponentCardBuilder {
  return new ComponentCardBuilder()
    .setTitle(`異議申し立て ${appeal.code}`)
    .addFields(
      { name: "結果", value: result, inline: true },
      { name: "コメント", value: safeText(note, "-"), inline: false },
    )
    .setTimestamp(new Date());
}

// 異議申し立て: 保留審査スレッドへ転送する、ユーザー返信のカードを作る。
export function buildAppealRelayCard(kind: string, body: string): ComponentCardBuilder {
  return new ComponentCardBuilder()
    .setTitle(kind)
    .setDescription(body)
    .setTimestamp(new Date());
}

export function extractAppealReviewContextFromMessage(message: Message | null): {
  userId: string;
  guildId: string;
} {
  const embed = message?.embeds?.[0];
  const footerText = safeText(embed?.footer?.text, "");
  const userMatch = /user_id=(\d+)/.exec(footerText);
  const guildMatch = /guild_id=(\d+)/.exec(footerText);
  let userId = userMatch?.[1]?.trim() ?? "";
  const guildId = guildMatch?.[1]?.trim() ?? "";
  if (!userId) {
    const applicantField = safeText(embed?.fields?.[0]?.value, "");
    const mentionMatch = /<@!?(\d+)>/.exec(applicantField);
    userId = mentionMatch?.[1]?.trim() ?? "";
  }
  return { userId, guildId };
}

export function formatUserRequesterInfo(user: User, guildId: string): {
  tag: string;
  displayName: string;
  userId: string;
  guildId: string;
} {
  return {
    tag: user.username,
    displayName: safeText(user.globalName ?? user.username, user.username),
    userId: user.id,
    guildId,
  };
}
