import type { ButtonInteraction } from "discord.js";
import type { OpenPollFlow } from "./flowLifecycle.js";
import { handleApprovalOpen } from "./twoStagePollApproval.js";
import {
  type TwoStageControls,
  abortOpen,
  discardAndAbortUnpublished,
  transitionPoll1Open,
  transitionPoll2Open,
} from "./twoStagePollPersistence.js";
import { beginPoll1Open } from "./twoStagePollPublish.js";
import { reconcileOpenPolls } from "./twoStagePollReconcile.js";
import type { TwoStagePollContext, TwoStagePollRuntimeSpec, TwoStagePollState } from "./twoStagePollRuntimeTypes.js";
import { createTwoStagePollTasks } from "./twoStagePollTasks.js";
import { createTwoStagePollTimers } from "./twoStagePollTimers.js";
import { handleVoteOpen } from "./twoStagePollVote.js";

/** 二段階投票の復元、期限タイマー、公開操作を一つのランタイムへ束ねる。 */
export function createTwoStagePollRuntime<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string = string,
  Poll2Choice extends string = string,
>(spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>) {
  const tasks = createTwoStagePollTasks();
  let shutdownPromise: Promise<void> | null = null;

  const transitionPoll1 = (ctx: Context, flowId: string, guildId: string): Promise<void> =>
    transitionPoll1Open(spec, ctx, controls, flowId, guildId);
  const transitionPoll2 = (ctx: Context, flowId: string, guildId: string): Promise<void> =>
    transitionPoll2Open(spec, ctx, controls, flowId, guildId);
  const timers = createTwoStagePollTimers(spec, tasks, { poll1: transitionPoll1, poll2: transitionPoll2 });

  // 分割した処理が、タイマーと実行順の管理を使うための窓口。
  const controls: TwoStageControls<Context, State> = {
    ...timers,
    closed: tasks.isClosed,
    runTransition: tasks.runTransition,
    discardAndAbortUnpublished: (ctx, flowId, message, label, heading, guildId, isSameReservation) =>
      discardAndAbortUnpublished(spec, ctx, controls, flowId, message, label, heading, guildId, isSameReservation),
  };
  const beginPoll1 = (ctx: Context, flowId: string, state: State, guildId?: string): Promise<boolean> =>
    beginPoll1Open(spec, ctx, controls, flowId, state, guildId);

  return {
    shutdown(): Promise<void> {
      shutdownPromise ??= (async () => {
        tasks.close();
        spec.timers.clearAll();
        await tasks.waitForRunning();
        spec.timers.clearAll();
        spec.releaseAllTargets();
      })();
      return shutdownPromise;
    },
    reconcile: (ctx: Context, now?: number) =>
      tasks.runPublicOperation(undefined, () => reconcileOpenPolls(spec, ctx, controls, tasks, now)),
    beginPoll1: (ctx: Context, flowId: string, state: State, guildId?: string) =>
      tasks.runPublicOperation(false, () => beginPoll1(ctx, flowId, state, guildId)),
    transitionPoll1: (ctx: Context, flowId: string, guildId: string) =>
      tasks.isClosed() ? Promise.resolve() : tasks.enqueueFlowTask(flowId, () => transitionPoll1(ctx, flowId, guildId)),
    transitionPoll2: (ctx: Context, flowId: string, guildId: string) =>
      tasks.isClosed() ? Promise.resolve() : tasks.enqueueFlowTask(flowId, () => transitionPoll2(ctx, flowId, guildId)),
    abort: (ctx: Context, flowId: string, state: State, heading: string, guildId?: string, expected?: OpenPollFlow<State>) =>
      tasks.runPublicOperation(false, () => abortOpen(spec, ctx, timers.clearTimers, flowId, state, heading, guildId, expected)),
    handleVote: (interaction: ButtonInteraction, ctx: Context) =>
      tasks.runPublicOperation(false, () => handleVoteOpen(spec, tasks, interaction, ctx)),
    handleApproval: (interaction: ButtonInteraction, ctx: Context) =>
      tasks.runPublicOperation(false, () => handleApprovalOpen(spec, timers.clearTimers, beginPoll1, interaction, ctx)),
  };
}
