import { PollFlowStateStore, saveOpenPollState } from "./flowLifecycle.js";
import { abortExpected, findStoredOpen, persistPublished, type TwoStageControls } from "./twoStagePollPersistence.js";
import type {
  TwoStagePollContext,
  TwoStagePollRuntimeSpec,
  TwoStagePollState,
} from "./twoStagePollRuntimeTypes.js";

// 二段階投票: 1回目の投票を予約・投稿し、締め切りを設定する。
export async function beginPoll1Open<
  Context extends TwoStagePollContext,
  State extends TwoStagePollState<Poll1Choice, Poll2Choice>,
  Poll1Choice extends string,
  Poll2Choice extends string,
>(
  spec: TwoStagePollRuntimeSpec<Context, State, Poll1Choice, Poll2Choice>,
  ctx: Context,
  controls: TwoStageControls<Context, State>,
  flowId: string,
  state: State,
  guildId = "unknown",
): Promise<boolean> {
  const voteMs = spec.voteDurationMs(ctx);
  const deadline = Date.now() + voteMs;
  const pending = spec.toPoll1Pending(state, deadline);
  const saved = await saveOpenPollState({
    store: new PollFlowStateStore(ctx.db), id: flowId, kind: spec.kind, parse: spec.parse,
    nextState: pending, messageId: null,
  });
  if (!saved) return false;

  const publication = await spec.publishPoll1(ctx, flowId, pending);
  const message = publication && "id" in publication ? publication : null;
  if (!message) {
    const current = await findStoredOpen(spec, ctx, flowId);
    if (current?.state.phase === "poll1_pending") {
      const heading = publication && "failureHeading" in publication ? publication.failureHeading : spec.poll1PublishFailureHeading;
      await abortExpected(spec, ctx, controls.clearTimers, flowId, current, heading, current.guildId);
    }
    return false;
  }

  // 投稿している間に状態が変わっていたら、投稿を取り消して中止する。
  const sameReservation = (candidate: State) => candidate.phase === "poll1_pending"
    && candidate.poll1_message_id === null
    && candidate.poll1_deadline_ms === pending.poll1_deadline_ms;
  if (!await persistPublished(spec, ctx, flowId, message.id, sameReservation, (current) => spec.poll1Published(current, message.id))) {
    await controls.discardAndAbortUnpublished(ctx, flowId, message, "poll1 publication CAS lost", spec.poll1PublishFailureHeading, guildId, sameReservation);
    return false;
  }
  controls.schedulePoll1(ctx, flowId, guildId, voteMs);
  return true;
}
