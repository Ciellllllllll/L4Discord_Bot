import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown, type ButtonInteraction, type GuildMember } from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import { ComponentCardBuilder, componentCardsPayload, ephemeralComponentPayload } from "../../core/componentCard.js";
import {
  ANONYMOUS_SURVEY_VIEW_PAGE_SIZE,
  getAnonymousSurveyView,
  type AnonymousSurveyView,
} from "./surveyViewRepo.js";

// 匿名アンケートの結果表示が使う依存。
type SurveyViewDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

export const ANONYMOUS_SURVEY_VIEW_TEXT_PREVIEW_LENGTH = 150;
export const ANONYMOUS_SURVEY_VIEW_PREFIX = "anon_survey:view:";

export function formatSurveyFeedbackPreview(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  const preview = chars.length > ANONYMOUS_SURVEY_VIEW_TEXT_PREVIEW_LENGTH
    ? `${chars.slice(0, ANONYMOUS_SURVEY_VIEW_TEXT_PREVIEW_LENGTH).join("")}…`
    : chars.join("");
  // 匿名の自由記述がリンクやメンションとして描画されないようにする
  // （URL の自動リンクと @everyone / @here はゼロ幅スペースで無効化する）
  return escapeMarkdown(preview, { maskedLink: true })
    .replace(/</g, "\\<")
    .replace(/:\/\//g, ":​//")
    .replace(/@(everyone|here)/gi, "@​$1");
}

export function formatAnonymousSurveyResponse(response: AnonymousSurveyView["responses"][number], index: number): string {
  const timestamp = new Date(response.createdAt).getTime();
  const date = Number.isFinite(timestamp) ? `<t:${Math.floor(timestamp / 1000)}:f>` : response.createdAt;
  const lines = [`${index}. 評価: ${response.rating ?? "-"} / ${date}`];
  if (response.improvement) lines.push(`└ 改善要望: ${formatSurveyFeedbackPreview(response.improvement)}`);
  if (response.bugReport) lines.push(`└ バグ報告: ${formatSurveyFeedbackPreview(response.bugReport)}`);
  return lines.join("\n");
}

export function buildAnonymousSurveyViewMessage(view: AnonymousSurveyView) {
  const summary = [
    `回答数: **${view.totalResponses}件**`,
    `平均評価: **${view.averageRating === null ? "-" : view.averageRating.toFixed(2)}**`,
    `評価分布: 1=${view.ratingCounts[0]} / 2=${view.ratingCounts[1]} / 3=${view.ratingCounts[2]} / 4=${view.ratingCounts[3]} / 5=${view.ratingCounts[4]}`,
    `改善要望あり: **${view.improvementCount}件** / バグ報告あり: **${view.bugReportCount}件**`,
  ].join("\n");
  const card = new ComponentCardBuilder()
    .setTitle("匿名アンケート結果")
    .setDescription(summary)
    .setFooter({ text: view.totalResponses === 0 ? "回答はまだありません。" : `${view.page + 1} / ${view.totalPages} ページ` });
  if (view.responses.length > 0) {
    card.addTextDisplays(
      view.responses.map((response, index) => formatAnonymousSurveyResponse(
        response,
        view.page * ANONYMOUS_SURVEY_VIEW_PAGE_SIZE + index + 1,
      )).join("\n"),
    );
  }
  if (view.totalResponses > 0) {
    const controls = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ANONYMOUS_SURVEY_VIEW_PREFIX}${view.page - 1}`)
        .setLabel("前へ")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(view.page === 0),
      new ButtonBuilder()
        .setCustomId(`${ANONYMOUS_SURVEY_VIEW_PREFIX}${view.page + 1}`)
        .setLabel("次へ")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(view.page >= view.totalPages - 1),
    );
    return componentCardsPayload([card], [controls]);
  }
  return componentCardsPayload([card]);
}

function memberFromInteraction(interaction: SlashCommandInteraction | ButtonInteraction): GuildMember | null {
  return interaction.member && "roles" in interaction.member ? interaction.member as GuildMember : null;
}

function accessDeniedPayload() {
  return ephemeralComponentPayload(componentCardsPayload([
    new ComponentCardBuilder().setTitle("匿名アンケート結果").setDescription("この操作には管理者権限が必要です。"),
  ]));
}

export async function handleAnonymousSurveyViewCommand(
  interaction: SlashCommandInteraction,
  ctx: SurveyViewDeps,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply(accessDeniedPayload());
    return;
  }
  const view = await getAnonymousSurveyView(ctx.db, interaction.guildId!, 0);
  await interaction.reply(ephemeralComponentPayload(buildAnonymousSurveyViewMessage(view)));
}

function parsePage(customId: string): number | null {
  const rest = getCustomIdSuffix(customId, ANONYMOUS_SURVEY_VIEW_PREFIX);
  if (rest === null) {
    return null;
  }
  const page = Number(rest);
  return Number.isInteger(page) && page >= 0 ? page : null;
}

export async function handleAnonymousSurveyViewButton(interaction: ButtonInteraction, ctx: SurveyViewDeps): Promise<boolean> {
  const page = parsePage(interaction.customId);
  if (page === null) return false;
  const member = memberFromInteraction(interaction);
  if (!interaction.inGuild() || !interaction.guildId || !member || !isAdmin(member, ctx.config)) {
    await interaction.reply(accessDeniedPayload());
    return true;
  }
  const view = await getAnonymousSurveyView(ctx.db, interaction.guildId, page);
  await interaction.update(buildAnonymousSurveyViewMessage(view));
  return true;
}
