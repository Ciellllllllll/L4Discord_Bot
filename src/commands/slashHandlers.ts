import {
  ChannelType,
  MessageFlags,
  type ChatInputCommandInteraction,
  type GuildMember,
  PermissionFlagsBits,
} from "discord.js";
import type { BotContext } from "../bot/context.js";
import { isAdmin } from "../core/permission.js";
import { SLASH_COMMAND_MIN_BOT_VERSION } from "../core/releaseVersions.js";
import { isVersionAllowed, versionBlockedMessage } from "../core/semverGate.js";
import {
  buildAiPingReply,
  handlePingCommand,
  handleQCommand,
  handleR18Command,
  handleShowPromptCommand,
  handleSwitch,
  handleThinkingCommand,
} from "../features/ai/aiSlashCommands.js";
import { buildChangePromptModal } from "../features/ai/changePromptModal.js";
import { showCreatePromptModal } from "../features/ai/createPrompt.js";
import { handleDebugSurveyCommand, promptAnonymousSurvey } from "../features/anonymousSurvey/surveyGate.js";
import { handleAnonymousSurveyViewCommand } from "../features/anonymousSurvey/surveyView.js";
import { handleBokeruSlash } from "../features/bokeru/bokeru.js";
import { handleBoketeSlash } from "../features/bokete/boketeSlash.js";
import { startExecutionFlow } from "../features/execution/executionFlowEntry.js";
import { startTimeoutExtendFlow } from "../features/execution/timeoutExtendFlowEntry.js";
import {
  handleGameNow,
  handleGameOff,
  handleGameOn,
  handleGameSub,
  handleGameSubList,
} from "../features/gameDeals/gameDealCommands.js";
import {
  handleLolAdminAddCommand,
  handleLolAdminRemoveCommand,
  handleLolWatchCommand,
} from "../features/lolWatcher/lolWatcherCommands.js";
import { handleModelTrackerCommand } from "../features/modelTracker/modelTrackerCommands.js";
import { handleEmojiRestrictionCommand } from "../features/moderation/emojiRestrictionCommand.js";
import { handlePacchiHelp } from "../features/pacchi/pacchiSlash.js";
import { handleSenryuMuteCommand } from "../features/senryu/senryuMuteCommand.js";
import { handleStampRankCommand } from "../features/stamps/stampRankCommand.js";
import { handleTicketUsersCommand } from "../features/tickets/ticketUsersCommand.js";
import { handleGifCommand } from "../features/utilities/gifCommand.js";
import { startAfkDisconnectCommand } from "../features/vc/afkDisconnect.js";
import { handleVcRankCommand } from "../features/vc/vcRankCommand.js";
import { handleWerewolfCreate, handleWerewolfEnd } from "../features/werewolf/werewolfGame.js";
import { handleAdhdCommand } from "../features/youtubeWatcher/youtubeWatcherCommands.js";
import { handleShowCommand } from "../features/wrapped/wrappedHandlers.js";

export { buildAiPingReply, handleSwitch };

const STUB = "この機能は準備中です。";

async function ensureVersion(interaction: ChatInputCommandInteraction, ctx: BotContext): Promise<boolean> {
  if (ctx.config.BOT_PROFILE === "debug") return true;
  const minVersion = SLASH_COMMAND_MIN_BOT_VERSION[interaction.commandName];
  if (!minVersion) return true;
  if (!isVersionAllowed(ctx.config.BOT_VERSION, minVersion)) {
    await interaction.reply({ content: versionBlockedMessage(), flags: MessageFlags.Ephemeral });
    return false;
  }
  return true;
}

async function showModalSafely(
  interaction: ChatInputCommandInteraction,
  openModal: () => Promise<void>,
): Promise<void> {
  try {
    await openModal();
  } catch {
    if (!interaction.replied && !interaction.deferred) {
      await interaction
        .reply({
          content: "モーダルを表示できませんでした。しばらくしてから再度お試しください。",
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => undefined);
    }
  }
}

export async function handleSlashCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
  options: { skipSurvey?: boolean } = {},
): Promise<void> {
  if (!interaction.inGuild() || interaction.guildId !== ctx.config.GUILD_ID) {
    ctx.log.warn(
      { command: interaction.commandName, guildId: interaction.guildId, expectedGuildId: ctx.config.GUILD_ID },
      "slash command rejected (wrong guild)",
    );
    await interaction.reply({ content: "このサーバーでは利用できません。", flags: MessageFlags.Ephemeral });
    return;
  }

  if (!(await ensureVersion(interaction, ctx))) {
    ctx.log.info({ command: interaction.commandName, userId: interaction.user.id }, "slash command blocked by version gate");
    return;
  }

  const member: GuildMember | null =
    interaction.member && "roles" in interaction.member ? (interaction.member as GuildMember) : null;

  if (interaction.commandName === "survey") {
    return handleDebugSurveyCommand(interaction, ctx, member);
  }

  if (!options.skipSurvey && await promptAnonymousSurvey(interaction, ctx, member)) {
    return;
  }

  switch (interaction.commandName) {
    case "q":
      return handleQCommand(interaction, ctx);
    case "change_prompt":
      return showModalSafely(interaction, async () => { await interaction.showModal(buildChangePromptModal()); });
    case "create_prompt":
      return showModalSafely(interaction, () => showCreatePromptModal(interaction));
    case "show_prompt":
      return handleShowPromptCommand(interaction, ctx);
    case "thinking":
      return handleThinkingCommand(interaction, ctx, member);
    case "r18":
      return handleR18Command(interaction, ctx);
    case "ping":
      return handlePingCommand(interaction, ctx);
    case "view":
      return handleAnonymousSurveyViewCommand(interaction, ctx, member);
    case "switch":
      return handleSwitch(interaction, ctx, member);
    case "pacchi_help":
      return handlePacchiHelp(interaction, ctx);
    case "bokete":
      return handleBoketeSlash(interaction, ctx);
    case "bokeru":
      return handleBokeruSlash(interaction, ctx);
    case "gif":
      return handleGifCommand(interaction, ctx, member);
    case "member_count_setup":
      return handleMemberCountSetup(interaction, ctx, member);
    case "vc_rank":
      return handleVcRankCommand(interaction, ctx);
    case "afk":
      return startAfkDisconnectCommand(interaction, ctx);
    case "create_werewolf":
      return handleWerewolfCreate(interaction, ctx, member);
    case "end_werewolf":
      return handleWerewolfEnd(interaction, ctx, member);
    case "処刑":
      return startExecutionFlow(interaction, ctx);
    case "タイムアウト延長":
      return startTimeoutExtendFlow(interaction, ctx);
    case "disable_emoji":
      return handleEmojiRestrictionCommand(interaction, ctx, member, true);
    case "enable_emoji":
      return handleEmojiRestrictionCommand(interaction, ctx, member, false);
    case "stamp_rank":
      return handleStampRankCommand(interaction, ctx);
    case "ticket_users":
      return handleTicketUsersCommand(interaction, ctx, member);
    case "mute":
      return handleSenryuMuteCommand(interaction, ctx, member);
    case "game_on":
      return handleGameOn(interaction, ctx, member);
    case "game_now":
      return handleGameNow(interaction, ctx, member);
    case "game_off":
      return handleGameOff(interaction, ctx, member);
    case "sub":
      return handleGameSub(interaction, ctx);
    case "sub_list":
      return handleGameSubList(interaction, ctx);
    case "lol_watch":
      return handleLolWatchCommand(interaction, ctx, member);
    case "lol_add":
      return handleLolAdminAddCommand(interaction, ctx, member);
    case "lol_remove":
      return handleLolAdminRemoveCommand(interaction, ctx, member);
    case "adhd":
      return handleAdhdCommand(interaction, ctx, member);
    case "model_tracker":
      return handleModelTrackerCommand(interaction, ctx, member);
    case "show":
      return handleShowCommand(interaction, ctx, member);
    default:
      ctx.log.warn({ command: interaction.commandName }, "slash command not implemented (stub reply)");
      await interaction.reply({ content: STUB, flags: MessageFlags.Ephemeral });
  }
}

async function handleMemberCountSetup(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const guild = interaction.guild;
  if (!guild?.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    await interaction.reply({ content: "BOTにチャンネル管理権限が必要です。", flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const cat = await guild.channels.create({ name: "Member Count", type: ChannelType.GuildCategory, reason: "member_count_setup" });
  await guild.channels.create({ name: "総メンバー数", type: ChannelType.GuildVoice, parent: cat.id, reason: "member_count_setup" });
  await interaction.editReply(`カテゴリとボイスチャンネルを作成しました: ${cat.name}`);
}
