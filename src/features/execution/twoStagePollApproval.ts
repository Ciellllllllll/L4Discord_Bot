import type { ButtonInteraction, GuildMember } from "discord.js";
import { PollFlowStateStore, claimPollAdminApproval, type OpenPollFlow } from "./flowLifecycle.js";
import { parsePollFlowButtonId, replyPollFlowEphemeral } from "./pollFlowHelpers.js";
import { abortOpen, commitClaimedTerminal, findStoredOpen, releaseClaimedApproval } from "./twoStagePollPersistence.js";
import type {
  TwoStagePollContext,
  TwoStagePollRuntimeSpec,
  TwoStagePollState,
} from "./twoStagePollRuntimeTypes.js";

// 二段階投票: 管理者の承認・却下ボタンの処理。

const RETRY_SAVE_MESSAGE = "状態の保存に失敗しました。再試行してください。";
const UNRETRYABLE_SAVE_MESSAGE = "状態の保存に失敗しました。この操作は再試行できません。処罰が実行されたか確認してください。";
const CLAIM_RELEASE_FAILED_MESSAGE = "状態の保存に失敗しました。再試行できないため、Bot の再起動後に状態を確認してください。";

// 操作した人が管理者かを確認する。操作できないときは、本人に理由を知らせる。
async function ensureApprovalOperator<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  interaction: ButtonInteraction,
  current: OpenPollFlow<State>,
): Promise<boolean> {
  const guild = interaction.guild;
  if (!guild || interaction.channelId !== current.state.channel_id || interaction.guildId !== current.guildId) {
    await replyPollFlowEphemeral(interaction, "このチャンネルでは操作できません。");
    return false;
  }

  let operator: GuildMember;
  try {
    operator = await guild.members.fetch(interaction.user.id);
  } catch {
    await replyPollFlowEphemeral(interaction, "メンバー情報を取得できませんでした。");
    return false;
  }
  if (!spec.isAdmin(ctx, operator)) {
    await replyPollFlowEphemeral(interaction, "管理者のみ操作できます。");
    return false;
  }
  return true;
}

// 同時に押されても1回だけ処理するよう、承認の権利を DB で確保する。
async function claimApproval<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  interaction: ButtonInteraction,
  flowId: string,
  current: OpenPollFlow<State>,
): Promise<boolean> {
  if (current.state.admin_button_fired) {
    await replyPollFlowEphemeral(interaction, "すでに処理済みです。");
    return false;
  }

  let claimed: boolean;
  try {
    claimed = await claimPollAdminApproval({
      store: new PollFlowStateStore(ctx.db),
      id: current.id,
      state: current.state,
      stateRevision: current.stateRevision,
      rawState: current.rawState,
    });
  } catch (err) {
    ctx.log.error({ err, flowId, phase: current.state.phase, guildId: current.guildId }, `${spec.namespace}: approval claim failed`);
    await replyPollFlowEphemeral(interaction, RETRY_SAVE_MESSAGE);
    return false;
  }
  if (!claimed) {
    await replyPollFlowEphemeral(interaction, "すでに処理済みです。");
  }
  return claimed;
}

// 確保した承認を確定する。却下・実行できない状態・実行の3通りに分かれる。
async function settleApproval<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  clearTimers: (flowId: string) => void,
  interaction: ButtonInteraction,
  flowId: string,
  action: "approve" | "deny",
  current: OpenPollFlow<State>,
): Promise<void> {
  // 実行前の失敗では承認の権利を戻して押し直せるようにする。実行後の失敗では処罰の二重実行を防ぐため戻さない。
  const finish = async (terminalPhase: "completed" | "cancelled", canReleaseClaim: boolean): Promise<boolean> => {
    if (await commitClaimedTerminal(spec, ctx, clearTimers, current, terminalPhase)) return true;
    if (!canReleaseClaim) {
      await replyPollFlowEphemeral(interaction, UNRETRYABLE_SAVE_MESSAGE);
      return false;
    }
    if (await releaseClaimedApproval(spec, ctx, current)) {
      await replyPollFlowEphemeral(interaction, RETRY_SAVE_MESSAGE);
      return false;
    }
    await replyPollFlowEphemeral(interaction, CLAIM_RELEASE_FAILED_MESSAGE);
    return false;
  };
  if (action === "deny") {
    if (!await finish("cancelled", true)) return;
    await interaction.update({ components: spec.approvalComponents(flowId) }).catch(() => undefined);
    await spec.notifyDenied(ctx, interaction, current, interaction.user.id);
    await spec.cleanupFinal(ctx, interaction, current.state, "deny");
    return;
  }
  if (!spec.canExecuteFinal(current.state)) {
    if (!await finish("cancelled", true)) return;
    await interaction.update({ components: spec.approvalComponents(flowId) }).catch(() => undefined);
    return;
  }

  const result = await spec.executeFinal(ctx, interaction, current, interaction.user.id);
  if (!await finish(result.ok ? "completed" : "cancelled", false)) return;
  await interaction.update({ components: spec.approvalComponents(flowId) }).catch(() => undefined);
  await spec.cleanupFinal(ctx, interaction, current.state, "approve");
  spec.afterApproved(ctx, current, interaction.user.id, result);
}

export async function handleApprovalOpen<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  clearTimers: (flowId: string) => void,
  beginPoll1: (ctx: Context, flowId: string, state: State, guildId: string) => Promise<boolean>,
  interaction: ButtonInteraction,
  ctx: Context,
): Promise<boolean> {
  const parsed = parsePollFlowButtonId(interaction.customId, spec.approvalPrefix);
  if (!parsed) return false;
  const { flowId, value: action } = parsed;
  if (action !== "approve" && action !== "deny") return false;

  const current = await findStoredOpen(spec, ctx, flowId);
  if (!current) {
    await replyPollFlowEphemeral(interaction, "このフローは期限切れか、既に処理済みです。");
    return true;
  }
  if (!await ensureApprovalOperator(spec, ctx, interaction, current)) {
    return true;
  }

  // 最終承認より前の段階（処刑の事前承認など）は、フローごとの処理に任せる。
  if (current.state.phase !== "admin_pending") {
    if (spec.handleOtherApproval && await spec.handleOtherApproval(interaction, ctx, current, action, {
      abort: (heading) => abortOpen(spec, ctx, clearTimers, flowId, current.state, heading, current.guildId, current),
      beginPoll1: (state) => beginPoll1(ctx, flowId, state, current.guildId),
    })) return true;
    await replyPollFlowEphemeral(interaction, "このフローはこの操作の段階ではありません。");
    return true;
  }

  if (await claimApproval(spec, ctx, interaction, flowId, current)) {
    await settleApproval(spec, ctx, clearTimers, interaction, flowId, action, current);
  }
  return true;
}
