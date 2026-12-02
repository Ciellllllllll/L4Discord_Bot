import type { ButtonInteraction, TextChannel } from "discord.js";
import { PollFlowStateStore, type OpenPollFlow } from "./flowLifecycle.js";
import { parsePollFlowButtonId, replyPollFlowEphemeral } from "./pollFlowHelpers.js";
import { findStoredOpen } from "./twoStagePollPersistence.js";
import type {
  TwoStagePollContext,
  TwoStagePollRuntimeSpec,
  TwoStagePollState,
} from "./twoStagePollRuntimeTypes.js";
import type { TwoStagePollTasks } from "./twoStagePollTasks.js";

type PollPhase = "poll1" | "poll2";

// 二段階投票: 投票ボタンの処理。

// 投票できる状態かを確認する。できないときは、その理由を返す。
function validateVote<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  interaction: ButtonInteraction,
  found: OpenPollFlow<State>,
  choice: string,
): { phase: PollPhase } | { error: string } {
  const state = found.state;
  if (interaction.channelId !== state.channel_id || interaction.guildId !== found.guildId) {
    return { error: "このチャンネルでは投票できません。" };
  }
  const phase = state.phase === "poll1_pending" ? "poll1" : state.phase === "poll2_pending" ? "poll2" : null;
  if (!phase) {
    return { error: "この投票は終了しています。" };
  }
  const choices = phase === "poll1" ? spec.poll1Choices : spec.poll2Choices;
  if (!choices.includes(choice as never)) {
    return { error: "無効な選択です。" };
  }
  const deadline = phase === "poll1" ? state.poll1_deadline_ms : state.poll2_deadline_ms;
  if (deadline == null || Date.now() > deadline) {
    return { error: "締切を過ぎています。" };
  }
  return { phase };
}

// 投票を保存し、変更前の投票先を返す。保存できなかったときは null を返す。
async function saveVote<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  flowId: string,
  phase: PollPhase,
  userId: string,
  choice: string,
): Promise<{ previous: Poll1Choice | Poll2Choice | undefined } | null> {
  let previous: Poll1Choice | Poll2Choice | undefined;
  const next = await new PollFlowStateStore(ctx.db).mergeVoteWithRetry({
    id: flowId,
    kind: spec.kind,
    expectedPhase: `${phase}_pending`,
    parse: spec.parse,
    canMerge: (latest) => {
      const latestDeadline = phase === "poll1" ? latest.poll1_deadline_ms : latest.poll2_deadline_ms;
      return latestDeadline != null && Date.now() <= latestDeadline;
    },
    merge: (latest) => {
      previous = phase === "poll1" ? latest.votes_poll1[userId] : latest.votes_poll2[userId];
      return {
        ...latest,
        ...(phase === "poll1"
          ? { votes_poll1: { ...latest.votes_poll1, [userId]: choice as Poll1Choice } }
          : { votes_poll2: { ...latest.votes_poll2, [userId]: choice as Poll2Choice } }),
      } as State;
    },
    messageId: (latest) => phase === "poll1" ? latest.poll1_message_id : latest.poll2_message_id,
  });
  return next ? { previous } : null;
}

// 投票メッセージの表示を、最新の状態で更新する。
async function refreshVoteMessage<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  channel: TextChannel,
  flowId: string,
  phase: PollPhase,
): Promise<void> {
  const latest = await findStoredOpen(spec, ctx, flowId);
  if (!latest || latest.state.phase !== `${phase}_pending`) return;
  const messageId = phase === "poll1" ? latest.state.poll1_message_id : latest.state.poll2_message_id;
  if (!messageId) return;
  const message = await channel.messages.fetch(messageId);
  const render = phase === "poll1" ? spec.renderPoll1 : spec.renderPoll2;
  await message.edit(render(latest.state, flowId));
}

export async function handleVoteOpen<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  tasks: TwoStagePollTasks,
  interaction: ButtonInteraction,
  ctx: Context,
): Promise<boolean> {
  const parsed = parsePollFlowButtonId(interaction.customId, spec.votePrefix);
  if (!parsed) return false;
  const { flowId, value: choice } = parsed;

  // 投票できるかを確認する。
  if (interaction.user.bot) {
    await replyPollFlowEphemeral(interaction, "BOT は投票できません。");
    return true;
  }
  const found = await findStoredOpen(spec, ctx, flowId);
  if (!found) {
    await replyPollFlowEphemeral(interaction, "この投票は終了しているか、無効です。");
    return true;
  }
  const validated = validateVote(spec, interaction, found, choice);
  if ("error" in validated) {
    await replyPollFlowEphemeral(interaction, validated.error);
    return true;
  }
  const { phase } = validated;

  // 投票を保存し、結果を本人へ知らせる。
  const saved = await saveVote(spec, ctx, flowId, phase, interaction.user.id, choice);
  if (!saved) {
    await replyPollFlowEphemeral(interaction, "投票状態が更新されたため、もう一度投票してください。");
    return true;
  }
  const label = phase === "poll1"
    ? spec.poll1Labels[choice as Poll1Choice]
    : spec.poll2Labels[choice as Poll2Choice];
  const text = saved.previous === undefined
    ? "投票しました。"
    : saved.previous === choice
      ? `既に投票先は ${label ?? choice} です。`
      : `投票先を ${label ?? choice} に変更しました。`;
  await replyPollFlowEphemeral(interaction, text);
  if (tasks.isClosed()) return true;

  // 投票メッセージの表示を更新する。
  const render = phase === "poll1" ? spec.renderPoll1 : spec.renderPoll2;
  const channel = interaction.channel;
  if (!render || !channel?.isTextBased() || channel.isDMBased()) {
    return true;
  }
  const task = tasks.enqueueFlowTask(flowId, () => refreshVoteMessage(spec, ctx, channel as TextChannel, flowId, phase));
  try {
    await task;
  } catch (err) {
    ctx.log.warn({ err, flowId, phase: found.state.phase, guildId: found.guildId }, `${spec.namespace}: ${phase} edit failed`);
  }
  return true;
}
