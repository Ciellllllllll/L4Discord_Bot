import type { CoreDeps } from "../../core/deps.js";
import {
  clearRecurringPermanentSkipWarned,
  clearReminderRetryState,
  getReminderRetryState,
  hasPendingDispatchUpdate,
  hasRecurringPermanentSkipWarned,
  markRecurringPermanentSkipWarned,
  recordPendingDispatchUpdate,
  setReminderRetryState,
} from "./reminderDispatchState.js";
import {
  applyDispatchResult,
  cancelUndeliverableReminder,
  computeNextFireAtForRow,
  fetchDuePending,
  getReminderRowById,
  isRecurringReminder,
} from "./reminderHubRepo.js";
import { sendReminderHubMessage, type ReminderSendResult } from "./reminderHubSend.js";

// ReminderScheduler が使う依存。startReminderScheduler の ctx 用。
export type ReminderSchedulerContext = Pick<CoreDeps, "config" | "db" | "log" | "client">;

type ReminderRow = Awaited<ReturnType<typeof fetchDuePending>>[number];

type DispatchDeps = {
  getRowById: typeof getReminderRowById;
  sendReminder: typeof sendReminderHubMessage;
  applyResult: typeof applyDispatchResult;
  cancelUndeliverable: typeof cancelUndeliverableReminder;
  now: () => number;
  isStopping: () => boolean;
};

const MAX_CONSECUTIVE_FAILURES = 5;
const SINGLE_REMINDER_MAX_RETRY_WINDOW_MS = 24 * 60 * 60_000;
const SINGLE_REMINDER_MAX_AGE_AFTER_FIRE_AT_MS = 7 * 24 * 60 * 60_000;
const INITIAL_BACKOFF_MS = 60_000;
export const MAX_BACKOFF_MS = 30 * 60_000;

// 送信の直前に読み直し、まだ送ってよいリマインダーだけを返す。
async function loadDispatchableRow(
  ctx: ReminderSchedulerContext,
  due: ReminderRow,
  deps: DispatchDeps,
): Promise<ReminderRow | null> {
  const fresh = await deps.getRowById(ctx, due.id);
  if (!fresh || fresh.status !== "pending") {
    clearReminderRetryState(due.id);
    clearRecurringPermanentSkipWarned(due.id);
    return null;
  }
  if (hasPendingDispatchUpdate(fresh.id, fresh.fire_at)) {
    return null;
  }
  const currentNowIso = new Date(deps.now()).toISOString();
  if (fresh.fire_at !== due.fire_at || fresh.fire_at > currentNowIso) {
    return null;
  }
  return fresh;
}

// 送信できた結果を DB に保存する。保存できたら true を返す。
async function saveDelivered(
  ctx: ReminderSchedulerContext,
  fresh: ReminderRow,
  deps: DispatchDeps,
): Promise<boolean> {
  clearReminderRetryState(fresh.id);
  clearRecurringPermanentSkipWarned(fresh.id);
  const nextFireAt = computeNextFireAtForRow(fresh, false, deps.now());
  try {
    const applied = await deps.applyResult(ctx, fresh, false, undefined, nextFireAt);
    if (applied.updated === 0) {
      ctx.log.info(
        { reminderId: fresh.id, channelId: fresh.channel_id },
        "reminder delivered but DB was not updated because row changed during dispatch",
      );
      return false;
    }
    return true;
  } catch (applyErr) {
    recordPendingDispatchUpdate(fresh, false, "delivered", nextFireAt);
    ctx.log.error(
      { err: applyErr, reminderId: fresh.id, channelId: fresh.channel_id },
      "reminder delivered but DB update failed; queued for retry",
    );
    return false;
  }
}

// 送れなかったときに、取り消す・今回だけ飛ばす・後で再試行する、のどれにするかを決める。
function classifyFailure(fresh: ReminderRow, permanent: boolean, failNowMs: number) {
  const recurring = isRecurringReminder(fresh);
  const prevRetryState = getReminderRetryState(fresh.id);
  const failures = (prevRetryState?.failures ?? 0) + 1;
  const firstFailedAtMs = prevRetryState?.firstFailedAtMs ?? failNowMs;
  const fireAtMs = Date.parse(fresh.fire_at);
  // 単発リマインダーの再試行枠は最初の送信失敗時刻（firstFailedAtMs）から24時間とする。
  // prune や再起動で firstFailedAtMs が失われた場合は再試行が延びる側に倒れる（配信を失うより安全）。
  // fire_at から7日を超えた場合は、prevRetryState が存在し連続失敗回数が4以上（今回が5回目以上の失敗）であれば再試行を打ち切る。
  // これにより、長期停止後の短い障害（1〜2回の失敗）では取り消さず、再起動のたびに firstFailedAtMs が失われる場合でも、
  // 1プロセス内で5回連続失敗（バックオフで約15分以上）すれば止まる。
  const retryWindowExpired =
    !recurring
    && (failNowMs - firstFailedAtMs > SINGLE_REMINDER_MAX_RETRY_WINDOW_MS
      || (Number.isFinite(fireAtMs)
        && failNowMs - fireAtMs > SINGLE_REMINDER_MAX_AGE_AFTER_FIRE_AT_MS
        && prevRetryState !== undefined
        && prevRetryState.failures >= MAX_CONSECUTIVE_FAILURES - 1));

  // 繰り返しリマインダーは自動で cancelled にせず、恒久失敗または一時失敗の連続5回で当該回をスキップする。
  let action: "cancel" | "skip" | "retry" = "retry";
  if (!recurring && (permanent || retryWindowExpired)) {
    action = "cancel";
  } else if (recurring && (permanent || failures >= MAX_CONSECUTIVE_FAILURES)) {
    action = "skip";
  }
  return { action, recurring, failures, firstFailedAtMs, retryWindowExpired };
}

type DeliveryFailure = ReturnType<typeof classifyFailure> & {
  sendResult: Extract<ReminderSendResult, { delivered: false }>;
  failNowMs: number;
};

// 送れない単発リマインダーを取り消す。
async function cancelFailedReminder(
  ctx: ReminderSchedulerContext,
  fresh: ReminderRow,
  failure: DeliveryFailure,
  deps: DispatchDeps,
): Promise<void> {
  const { sendResult, recurring, failures, retryWindowExpired } = failure;
  try {
    const updated = await deps.cancelUndeliverable(ctx, fresh);
    clearReminderRetryState(fresh.id);
    const logPayload = {
      reminderId: fresh.id,
      channelId: fresh.channel_id,
      recurring,
      failures,
      permanent: sendResult.permanent,
      retryWindowExpired,
    };
    if (updated === 0) {
      ctx.log.info(logPayload, "reminder cancel did not update DB because row changed during dispatch");
      return;
    }
    ctx.log.warn(
      { ...logPayload, channelError: sendResult.channelError, dmError: sendResult.dmError },
      "reminder cancelled after delivery failure",
    );
  } catch (cancelErr) {
    recordPendingDispatchUpdate(fresh, false, "cancel");
    ctx.log.error(
      { err: cancelErr, reminderId: fresh.id, channelId: fresh.channel_id, failures },
      "reminder cancel DB update failed; queued for retry",
    );
  }
}

// 送れない繰り返しリマインダーを、今回だけ飛ばして次回へ進める。
async function skipFailedRecurring(
  ctx: ReminderSchedulerContext,
  fresh: ReminderRow,
  failure: DeliveryFailure,
  deps: DispatchDeps,
): Promise<void> {
  const { sendResult, failures } = failure;
  const nextFireAt = computeNextFireAtForRow(fresh, false, failure.failNowMs);
  try {
    const skipped = await deps.applyResult(ctx, fresh, false, undefined, nextFireAt);
    clearReminderRetryState(fresh.id);
    const logPayload = {
      reminderId: fresh.id,
      channelId: fresh.channel_id,
      failures,
      permanent: sendResult.permanent,
    };
    if (skipped.updated === 0) {
      ctx.log.info(
        logPayload,
        "recurring reminder skip did not update DB because row changed during dispatch",
      );
      return;
    }

    // 直らない失敗の警告は1回だけ出し、2回目からは debug にする。
    const skipLogPayload = {
      ...logPayload,
      nextFireAt: skipped.nextFireAt,
      channelError: sendResult.channelError,
      dmError: sendResult.dmError,
    };
    if (sendResult.permanent && hasRecurringPermanentSkipWarned(fresh.id)) {
      ctx.log.debug(skipLogPayload, "recurring reminder skipped after delivery failure");
      return;
    }
    if (sendResult.permanent) {
      markRecurringPermanentSkipWarned(fresh.id);
    }
    ctx.log.warn(skipLogPayload, "recurring reminder skipped after delivery failure");
  } catch (applyErr) {
    recordPendingDispatchUpdate(fresh, false, "skip", nextFireAt, sendResult.permanent);
    ctx.log.error(
      { err: applyErr, reminderId: fresh.id, channelId: fresh.channel_id, failures },
      "recurring reminder skip DB update failed; queued for retry",
    );
  }
}

// 間隔を空けて再試行する。失敗が続くほど間隔を長くする。
function scheduleRetry(ctx: ReminderSchedulerContext, fresh: ReminderRow, failure: DeliveryFailure): void {
  const { sendResult, recurring, failures, firstFailedAtMs, failNowMs } = failure;
  const backoffMs = Math.min(INITIAL_BACKOFF_MS * 2 ** Math.min(failures - 1, 10), MAX_BACKOFF_MS);
  setReminderRetryState(fresh.id, {
    failures,
    firstFailedAtMs,
    nextRetryAtMs: failNowMs + backoffMs,
  });
  ctx.log.error(
    {
      channelError: sendResult.channelError,
      dmError: sendResult.dmError,
      permanent: sendResult.permanent,
      recurring,
      failures,
      retryAfterMs: backoffMs,
      reminderId: fresh.id,
      channelId: fresh.channel_id,
    },
    "reminder delivery failed",
  );
}

// 期限が来たリマインダーを1件送る。dispatch lock を持った状態で呼ぶ。
// 送信して DB に保存できたときだけ true を返す。
export async function dispatchDueReminder(
  ctx: ReminderSchedulerContext,
  due: ReminderRow,
  deps: DispatchDeps,
): Promise<boolean> {
  if (deps.isStopping()) {
    return false;
  }
  const fresh = await loadDispatchableRow(ctx, due, deps);
  if (!fresh || deps.isStopping()) {
    return false;
  }

  let sendResult: ReminderSendResult;
  try {
    sendResult = await deps.sendReminder(ctx, fresh);
  } catch (err) {
    sendResult = { delivered: false, channelError: err, dmError: undefined, permanent: false };
  }
  if (sendResult.delivered) {
    return saveDelivered(ctx, fresh, deps);
  }

  const failNowMs = deps.now();
  const failure = { ...classifyFailure(fresh, sendResult.permanent, failNowMs), sendResult, failNowMs };
  switch (failure.action) {
    case "cancel":
      await cancelFailedReminder(ctx, fresh, failure, deps);
      break;
    case "skip":
      await skipFailedRecurring(ctx, fresh, failure, deps);
      break;
    case "retry":
      scheduleRetry(ctx, fresh, failure);
      break;
  }
  return false;
}
