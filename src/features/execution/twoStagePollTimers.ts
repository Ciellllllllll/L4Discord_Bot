import { abortOpen, findStoredOpen, type TwoStageControls } from "./twoStagePollPersistence.js";
import type {
  TwoStagePollContext,
  TwoStagePollRuntimeSpec,
  TwoStagePollState,
} from "./twoStagePollRuntimeTypes.js";
import type { TwoStagePollTasks } from "./twoStagePollTasks.js";

// 二段階投票: 投票の締め切りと、管理者の確認待ちの期限を管理する。
export function createTwoStagePollTimers<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  tasks: TwoStagePollTasks,
  transitions: {
    poll1(ctx: Context, flowId: string, guildId: string): Promise<void>;
    poll2(ctx: Context, flowId: string, guildId: string): Promise<void>;
  },
): Pick<TwoStageControls<Context, State>, "timerKey" | "clearTimers" | "schedulePoll1" | "schedulePoll2" | "scheduleAdmin"> {
  const timerKey = (phase: "poll1" | "poll2" | "admin" | "compensation", flowId: string): string => `${phase}:${flowId}`;
  const clearTimers = (flowId: string): void => {
    spec.timers.clear(timerKey("poll1", flowId));
    spec.timers.clear(timerKey("poll2", flowId));
    spec.timers.clear(timerKey("admin", flowId));
    spec.timers.clear(timerKey("compensation", flowId));
  };

  const schedule = (
    ctx: Context,
    phase: "poll1" | "poll2",
    flowId: string,
    guildId: string,
    delayMs: number,
    transition: () => Promise<void>,
  ): void => {
    if (tasks.isClosed()) return;
    spec.timers.schedule(timerKey(phase, flowId), delayMs, () => {
      tasks.runTransition(flowId, async () => {
        try {
          await transition();
        } catch (err) {
          ctx.log.error({ err, flowId, guildId, phase }, `${spec.namespace}: ${phase} finalize failed`);
        }
      });
    });
  };

  const schedulePoll1 = (ctx: Context, flowId: string, guildId: string, delayMs: number): void => {
    schedule(ctx, "poll1", flowId, guildId, delayMs, () => transitions.poll1(ctx, flowId, guildId));
  };

  const schedulePoll2 = (ctx: Context, flowId: string, guildId: string, delayMs: number): void => {
    schedule(ctx, "poll2", flowId, guildId, delayMs, () => transitions.poll2(ctx, flowId, guildId));
  };

  const scheduleAdmin = (ctx: Context, flowId: string, guildId: string, delayMs: number): void => {
    if (tasks.isClosed()) return;
    spec.timers.schedule(timerKey("admin", flowId), delayMs, () => {
      tasks.runTransition(flowId, async () => {
        try {
          const found = await findStoredOpen(spec, ctx, flowId);
          if (!found || !spec.adminPending(found.state) || spec.claimed(found.state)) return;
          ctx.log.warn({ flowId, guildId: found.guildId, phase: found.state.phase }, `${spec.namespace}: admin wait timeout`);
          await abortOpen(spec, ctx, clearTimers, flowId, found.state, spec.adminTimeoutHeading, found.guildId);
        } catch (err) {
          ctx.log.error({ err, flowId, guildId, phase: "admin_pending" }, `${spec.namespace}: admin timeout handler failed`);
        }
      });
    });
  };

  return { timerKey, clearTimers, schedulePoll1, schedulePoll2, scheduleAdmin };
}
