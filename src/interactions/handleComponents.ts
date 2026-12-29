import {
  MessageFlags,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { BotContext } from "../bot/context.js";
import { handleSlashCommand } from "../commands/slashHandlers.js";
import type { ReplaySlashCommand } from "../features/anonymousSurvey/surveyHandlers.js";
import { routeMessageLogButton, routeMessageLogModal } from "../features/messageLog/messageLogsView.js";
import {
  handleSetupChannelSelect,
  handleSetupUiOpenButton,
} from "../features/panelHub/setupWizard.js";
import { routeModmailStaffAndUserInteractions } from "../features/modmail/modmailStaffInteractions.js";
import { handleUserContactPanelButton } from "../features/panelHub/userPanelHandlers.js";
import {
  handleVcCreateModal,
  handleVcCreatorButton,
  handleVcGenreSelect,
  handleVcRenameModal,
} from "../features/vc/vcInteractionHandlers.js";
import { handleAfkDisconnectButton } from "../features/vc/afkDisconnect.js";
import {
  handleReactionRoleButton,
  handleReactionRoleModal,
  handleReactionRoleStringSelect,
} from "../features/reactionRoles/reactionRoleHandlers.js";
import {
  handleAiHistoryAdminButton,
  handleAiHistoryAdminStringSelect,
} from "../features/ai/aiHistoryAdminPanel.js";
import { handleAiHistoryClearButton, handleShowPromptApplyButton } from "../features/ai/aiQueryHandlers.js";
import { handleChangePromptModalSubmit } from "../features/ai/changePromptHandlers.js";
import { handleCreatePromptButton, handleCreatePromptModalSubmit } from "../features/ai/createPrompt.js";
import { handleReminderHubButton } from "../features/reminders/reminderHubHandlers.js";
import {
  handleReminderHubChannelSelect,
  handleReminderHubStringSelect,
} from "../features/reminders/reminderHubSelectHandlers.js";
import { handleReminderHubModal } from "../features/reminders/reminderHubModalHandlers.js";
import {
  handleAutoModRaidButton,
  handleAutoModStringSelect,
} from "../features/moderation/autoModerationHandlers.js";
import {
  handleAppealReviewButton,
  handleAppealStartButton,
  handleAppealSubmitModal,
} from "../features/appeals/appealHandlers.js";
import { handleDetecterButton, handleDetecterModal } from "../features/detecter/detecterInteractions.js";
import { handleExecutionFlowButton } from "../features/execution/executionFlowEntry.js";
import { handleTimeoutExtendFlowButton } from "../features/execution/timeoutExtendFlowEntry.js";
import { handleGameDealButton } from "../features/gameDeals/gameDealWatcher.js";
import { handleWerewolfButton, handleWerewolfStringSelect } from "../features/werewolf/werewolfGame.js";
import { handleAnonymousSurveyButton, handleAnonymousSurveyModalSubmit } from "../features/anonymousSurvey/surveyHandlers.js";
import { handleAnonymousSurveyViewButton } from "../features/anonymousSurvey/surveyView.js";
import { handleBokeruButton, handleBokeruModal } from "../features/bokeru/bokeru.js";
import { handleVxTwitterPreviewButton } from "../features/linkPreviews/twitter/vxtwitterPreviewInteractions.js";
import { handlePreviewInteraction } from "../features/linkPreviews/shared/previewInteractions.js";
import { refreshPreviewTranslationState } from "../features/linkPreviews/linkPreviewMessageHandler.js";
import { handleWebSummaryInteraction } from "../features/linkPreviews/web/webSummaryInteractions.js";
import { handleYouTubeMediaRefresh } from "../features/linkPreviews/youtube/youtubeMediaRefresh.js";
import { handleWrappedButton, handleWrappedStringSelect } from "../features/wrapped/wrappedHandlers.js";

type ComponentInteraction =
  | ButtonInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction
  | ChannelSelectMenuInteraction;

const UNHANDLED_INTERACTION_MESSAGE =
  "この操作は現在使えません。古いメッセージの場合は、もう一度コマンドを実行してください。";

function getCustomIdPrefix(customId: string): string {
  const separatorIndex = customId.indexOf(":");
  return separatorIndex === -1 ? customId : customId.slice(0, separatorIndex);
}

// どの処理も受け取らなかった操作は、利用者に理由を返し、調査用のログを残す。
async function replyToUnhandledInteraction(
  interaction: ComponentInteraction,
  ctx: Pick<BotContext, "log">,
): Promise<void> {
  ctx.log.warn(
    {
      customIdPrefix: getCustomIdPrefix(interaction.customId),
      userId: interaction.user.id,
      interactionId: interaction.id,
    },
    "unhandled component interaction",
  );
  // 処理側が応答済みの場合に返信すると二重応答になるため、返信だけを止める。
  if (interaction.replied || interaction.deferred) {
    return;
  }
  await interaction.reply({
    content: UNHANDLED_INTERACTION_MESSAGE,
    flags: MessageFlags.Ephemeral,
  });
}

export async function routeButton(interaction: ButtonInteraction, ctx: BotContext): Promise<void> {
  if (await ctx.features.dispatchButton(interaction)) {
    return;
  }
  if (await handlePreviewInteraction(interaction, ctx, {
    refreshState: async ({ message, guildId, channelId }) => await refreshPreviewTranslationState(
      message,
      ctx,
      guildId,
      channelId,
    ),
  })) return;
  if (await handleWebSummaryInteraction(interaction, ctx)) return;
  if (await handleYouTubeMediaRefresh(interaction, ctx)) return;
  if (await handleVxTwitterPreviewButton(interaction, ctx)) return;
  if (await handleAnonymousSurveyViewButton(interaction, ctx)) return;
  // handleSlashCommand は BotContext を受け取るため、この ctx を束縛して渡す。
  const replaySlashCommand: ReplaySlashCommand = (replayInteraction, options) =>
    handleSlashCommand(replayInteraction, ctx, options);
  if (await handleAnonymousSurveyButton(interaction, ctx, replaySlashCommand)) return;
  if (await handleExecutionFlowButton(interaction, ctx)) return;
  if (await handleTimeoutExtendFlowButton(interaction, ctx)) return;
  if (await handleWerewolfButton(interaction, ctx)) return;
  if (await handleBokeruButton(interaction, ctx)) return;
  if (await handleAutoModRaidButton(interaction, ctx)) return;
  if (await handleReminderHubButton(interaction, ctx)) return;
  if (await handleAiHistoryClearButton(interaction, ctx)) return;
  if (await handleShowPromptApplyButton(interaction, ctx)) return;
  if (await handleCreatePromptButton(interaction, ctx)) return;
  if (await handleAiHistoryAdminButton(interaction, ctx)) return;
  if (await routeMessageLogButton(interaction, ctx)) return;
  if (await routeModmailStaffAndUserInteractions(interaction, ctx)) return;
  if (await handleAppealStartButton(interaction, ctx)) return;
  if (await handleAppealReviewButton(interaction, ctx)) return;
  if (await handleUserContactPanelButton(interaction, ctx)) return;
  if (await handleReactionRoleButton(interaction, ctx)) return;
  if (await handleDetecterButton(interaction, ctx)) return;
  if (await handleAfkDisconnectButton(interaction, ctx)) return;
  if (await handleGameDealButton(interaction, ctx)) return;
  if (await handleVcCreatorButton(interaction, ctx)) return;
  if (await handleSetupUiOpenButton(interaction, ctx)) return;
  if (await handleWrappedButton(interaction, ctx)) return;
  await replyToUnhandledInteraction(interaction, ctx);
}

export async function routeModal(interaction: ModalSubmitInteraction, ctx: BotContext): Promise<void> {
  if (await ctx.features.dispatchModal(interaction)) {
    return;
  }
  const replaySlashCommand: ReplaySlashCommand = (replayInteraction, options) =>
    handleSlashCommand(replayInteraction, ctx, options);
  if (await handleAnonymousSurveyModalSubmit(interaction, ctx, replaySlashCommand)) return;
  if (await handleBokeruModal(interaction, ctx)) return;
  if (await handleChangePromptModalSubmit(interaction, ctx)) return;
  if (await handleCreatePromptModalSubmit(interaction, ctx)) return;
  if (await handleReminderHubModal(interaction, ctx)) return;
  if (await routeMessageLogModal(interaction, ctx)) return;
  if (await handleReactionRoleModal(interaction, ctx)) return;
  if (await handleAppealSubmitModal(interaction, ctx)) return;
  if (await routeModmailStaffAndUserInteractions(interaction, ctx)) return;
  if (await handleDetecterModal(interaction, ctx)) return;
  if (await handleVcRenameModal(interaction, ctx)) return;
  if (await handleVcCreateModal(interaction, ctx)) return;
  await replyToUnhandledInteraction(interaction, ctx);
}

export async function routeStringSelectMenu(
  interaction: StringSelectMenuInteraction,
  ctx: BotContext,
): Promise<void> {
  if (await ctx.features.dispatchStringSelect(interaction)) {
    return;
  }
  if (await handleAutoModStringSelect(interaction, ctx)) return;
  if (await handleWerewolfStringSelect(interaction, ctx)) return;
  if (await handleReminderHubStringSelect(interaction, ctx)) return;
  if (await handleAiHistoryAdminStringSelect(interaction, ctx)) return;
  if (await handleReactionRoleStringSelect(interaction, ctx)) return;
  if (await handleVcGenreSelect(interaction, ctx)) return;
  if (await handleWrappedStringSelect(interaction, ctx)) return;
  await replyToUnhandledInteraction(interaction, ctx);
}

export async function routeChannelSelectMenu(
  interaction: ChannelSelectMenuInteraction,
  ctx: BotContext,
): Promise<void> {
  if (await ctx.features.dispatchChannelSelect(interaction)) {
    return;
  }
  if (await handleSetupChannelSelect(interaction, ctx)) return;
  if (await handleReminderHubChannelSelect(interaction, ctx)) return;
  await replyToUnhandledInteraction(interaction, ctx);
}
