import { nowIso } from "../../core/db/nowIso.js";
import { remainingDeadlineDelayMs } from "./flowLifecycle.js";
import {
  abortClaimedOpen,
  abortOpen,
  listOpenRows,
  transitionPoll1Open,
  transitionPoll2Open,
  type TwoStageControls,
} from "./twoStagePollPersistence.js";
import type {
  FlowRuntimeRow,
  TwoStagePollContext,
  TwoStagePollRuntimeSpec,
  TwoStagePollState,
} from "./twoStagePollRuntimeTypes.js";
import type { TwoStagePollTasks } from "./twoStagePollTasks.js";

// 二段階投票: 起動時に、開いているフローを DB から復元する。

async function closeStoredRow(ctx: TwoStagePollContext, flowId: string, status: "completed" | "cancelled"): Promise<void> {
  await ctx.db.updateTable("polls").set({
    status,
    updated_at: nowIso(),
  }).where("id", "=", flowId).where("status", "=", "open").execute();
}

// 期限が過ぎていればすぐに次へ進め、残っていれば期限を設定し直す。
async function restoreDeadline<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  controls: TwoStageControls<Context, State>,
  tasks: TwoStagePollTasks,
  row: FlowRuntimeRow,
  state: State,
  now: number,
): Promise<void> {
  if (spec.adminPending(state)) {
    const delayMs = remainingDeadlineDelayMs(spec.adminDeadline(ctx, row, state), now);
    if (delayMs <= 0) {
      await abortOpen(spec, ctx, controls.clearTimers, row.id, state, spec.restoredDeadlineExpiredHeading, row.guild_id);
      return;
    }
    controls.scheduleAdmin(ctx, row.id, row.guild_id, delayMs);
    return;
  }

  const poll1Deadline = spec.poll1Deadline(state);
  if (poll1Deadline !== null) {
    const delayMs = remainingDeadlineDelayMs(poll1Deadline, now);
    if (delayMs <= 0) {
      await tasks.enqueueFlowTask(row.id, () => transitionPoll1Open(spec, ctx, controls, row.id, row.guild_id));
      return;
    }
    controls.schedulePoll1(ctx, row.id, row.guild_id, delayMs);
    return;
  }

  const poll2Deadline = spec.poll2Deadline(state);
  if (poll2Deadline === null) {
    return;
  }
  const delayMs = remainingDeadlineDelayMs(poll2Deadline, now);
  if (delayMs <= 0) {
    await tasks.enqueueFlowTask(row.id, () => transitionPoll2Open(spec, ctx, controls, row.id, row.guild_id));
    return;
  }
  controls.schedulePoll2(ctx, row.id, row.guild_id, delayMs);
}

// 1件のフローを復元する。続けられないフローは、閉じるか中止する。
async function restoreFlow<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  controls: TwoStageControls<Context, State>,
  tasks: TwoStagePollTasks,
  row: FlowRuntimeRow,
  now: number,
): Promise<void> {
  controls.clearTimers(row.id);
  const state = spec.parse(row.state);
  if (!state) {
    ctx.log.warn({ flowId: row.id, guildId: row.guild_id, phase: "invalid" }, `${spec.namespace}: cancelling malformed open flow`);
    await closeStoredRow(ctx, row.id, "cancelled");
    return;
  }
  if (state.phase === "completed" || state.phase === "cancelled") {
    spec.releaseTarget(row.id);
    await closeStoredRow(ctx, row.id, state.phase === "completed" ? "completed" : "cancelled");
    return;
  }
  if (!spec.retainTarget(row.id, row.guild_id, spec.targetId(state))) {
    ctx.log.warn({ flowId: row.id, guildId: row.guild_id, phase: state.phase }, `${spec.namespace}: duplicate restored target lock`);
    await abortOpen(spec, ctx, controls.clearTimers, row.id, state, spec.duplicateTargetHeading, row.guild_id);
    return;
  }
  if (spec.claimed(state)) {
    // 処罰が実行済みか判定できないため、再実行はせず中止として閉じる。
    ctx.log.warn({ flowId: row.id, guildId: row.guild_id, phase: state.phase }, `${spec.namespace}: cancelling claimed flow after restart`);
    await abortClaimedOpen(spec, ctx, controls.clearTimers, row.id, state, spec.restoredClaimedHeading, row.guild_id);
    return;
  }
  if (spec.unpublished(state)) {
    ctx.log.warn({ flowId: row.id, guildId: row.guild_id, phase: state.phase }, `${spec.namespace}: cancelling unpublished transition after restart`);
    await abortOpen(spec, ctx, controls.clearTimers, row.id, state, spec.unpublishedHeading, row.guild_id);
    return;
  }
  await restoreDeadline(spec, ctx, controls, tasks, row, state, now);
}

export async function reconcileOpenPolls<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  controls: TwoStageControls<Context, State>,
  tasks: TwoStagePollTasks,
  now = Date.now(),
): Promise<void> {
  const rows = await listOpenRows(spec, ctx);
  spec.releaseAllTargets();
  for (const row of rows) {
    await restoreFlow(spec, ctx, controls, tasks, row, now);
  }
}
