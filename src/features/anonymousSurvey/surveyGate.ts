import { MessageFlags, type GuildMember } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import { isAdmin } from "../../core/permission.js";
import {
  canPromptAnonymousSurvey,
  createAnonymousSurveySession,
} from "./surveyService.js";
import { storeSlashCommand } from "./surveyCommandState.js";
import { buildAnonymousSurveyModal } from "./surveyUi.js";

// 匿名アンケートのゲートが使う依存。
type SurveyGateDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

type AnonymousSurveyPromptOptions = {
  ignoreAdmin?: boolean;
  ignoreCooldown?: boolean;
};

export async function promptAnonymousSurvey(
  interaction: SlashCommandInteraction,
  ctx: SurveyGateDeps,
  member: GuildMember | null,
  options: AnonymousSurveyPromptOptions = {},
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) return false;
  if (!options.ignoreAdmin && member && isAdmin(member, ctx.config)) return false;
  if (
    !options.ignoreCooldown &&
    !(await canPromptAnonymousSurvey(ctx.db, interaction.guildId, interaction.user.id))
  ) {
    return false;
  }

  const sessionId = await createAnonymousSurveySession(
    ctx.db,
    interaction.guildId,
    interaction.user.id,
    storeSlashCommand(interaction),
  );
  await interaction.showModal(buildAnonymousSurveyModal(sessionId));
  return true;
}

// 匿名アンケート: 開発用に、権限と間隔の制限を無視してアンケートを表示するコマンド。
export async function handleDebugSurveyCommand(
  interaction: SlashCommandInteraction,
  ctx: SurveyGateDeps,
  member: GuildMember | null,
): Promise<void> {
  if (ctx.config.BOT_PROFILE !== "debug") {
    await interaction.reply({ content: "このコマンドはdebug profileでのみ利用できます。", flags: MessageFlags.Ephemeral });
    return;
  }
  if (await promptAnonymousSurvey(interaction, ctx, member, { ignoreAdmin: true, ignoreCooldown: true })) return;
  await interaction.reply({ content: "Anonymous Surveyを表示できませんでした。", flags: MessageFlags.Ephemeral });
}
