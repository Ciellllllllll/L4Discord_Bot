import type pino from "pino";
import { dispatchDueReminder, MAX_BACKOFF_MS, type ReminderSchedulerContext } from "./reminderDispatch.js";
import { withReminderDispatchLock } from "./reminderDispatchLock.js";
import {
  clearPendingDispatchUpdate,
  clearReminderRetryState,
  getBackoffExcludedReminderIds,
  getPendingDispatchUpdateIds,
  hasPendingDispatchUpdate,
  hasRecurringPermanentSkipWarned,
  listPendingDispatchUpdates,
  markRecurringPermanentSkipWarned,
  pruneExpiredReminderRetryStates,
  type PendingDispatchUpdate,
} from "./reminderDispatchState.js";
import {
  applyDispatchResult,
  cancelUndeliverableReminder,
  computeNextFireAtForRow,
  fetchDuePending,
  getReminderRowById,
} from "./reminderHubRepo.js";
import { sendReminderHubMessage } from "./reminderHubSend.js";

const RETRY_STATE_STALE_MS = MAX_BACKOFF_MS * 2;
const DEFAULT_STOP_TIMEOUT_MS = 10_000;

function resolvePendingRetryNextFireAt(
  pending: PendingDispatchUpdate,
  nowMs: number,
): string | null {
  const saved = pending.nextFireAt;
  if (saved !== null) {
    const savedMs = Date.parse(saved);
    if (Number.isFinite(savedMs) && savedMs > nowMs) {
      return saved;
    }
  }
  const recomputed = computeNextFireAtForRow(pending.row, pending.forceNow, nowMs);
  if (saved === null) return recomputed;
  if (recomputed === null) return saved;
  const savedMs = Date.parse(saved);
  const recomputedMs = Date.parse(recomputed);
  if (!Number.isFinite(savedMs)) return recomputed;
  if (!Number.isFinite(recomputedMs)) return saved;
  return recomputedMs >= savedMs ? recomputed : saved;
}

export type ApplyPendingDispatchUpdateDeps = {
  applyDispatchResult?: typeof applyDispatchResult;
  cancelUndeliverableReminder?: typeof cancelUndeliverableReminder;
  now?: () => number;
};

/**
 * すでに dispatch lock を保持している状態で、指定した pending DB 更新を 1 件適用する。
 */
export async function applyPendingDispatchUpdate(
  ctx: ReminderSchedulerContext,
  pending: PendingDispatchUpdate,
  deps: ApplyPendingDispatchUpdateDeps = {},
): Promise<void> {
  if (!hasPendingDispatchUpdate(pending.row.id, pending.fireAt)) {
    return;
  }
  const applyResult = deps.applyDispatchResult ?? applyDispatchResult;
  const cancelUndeliverable = deps.cancelUndeliverableReminder ?? cancelUndeliverableReminder;
  const nowFn = deps.now ?? Date.now;

  if (pending.action === "cancel") {
    const updated = await cancelUndeliverable(ctx, pending.row);
    clearPendingDispatchUpdate(pending.row.id);
    clearReminderRetryState(pending.row.id);
    if (updated === 0) {
      ctx.log.info(
        { reminderId: pending.row.id, channelId: pending.row.channel_id },
        "pending reminder cancel did not update DB because row changed",
      );
    } else {
      ctx.log.warn(
        { reminderId: pending.row.id, channelId: pending.row.channel_id },
        "reminder cancelled after pending DB update retry",
      );
    }
  } else {
    const retryNextFireAt = resolvePendingRetryNextFireAt(pending, nowFn());
    const res = await applyResult(ctx, pending.row, pending.forceNow, undefined, retryNextFireAt);
    clearPendingDispatchUpdate(pending.row.id);
    clearReminderRetryState(pending.row.id);
    if (res.updated === 0) {
      ctx.log.info(
        { reminderId: pending.row.id, channelId: pending.row.channel_id, action: pending.action },
        pending.action === "skip"
          ? "pending recurring reminder skip did not update DB because row changed"
          : "pending reminder DB update skipped because row changed",
      );
    } else if (pending.action === "skip") {
      const logPayload = {
        reminderId: pending.row.id,
        channelId: pending.row.channel_id,
        nextFireAt: res.nextFireAt,
        permanent: Boolean(pending.permanent),
      };
      if (pending.permanent) {
        if (hasRecurringPermanentSkipWarned(pending.row.id)) {
          ctx.log.debug(logPayload, "recurring reminder skipped after pending DB update retry");
        } else {
          markRecurringPermanentSkipWarned(pending.row.id);
          ctx.log.warn(logPayload, "recurring reminder skipped after pending DB update retry");
        }
      } else {
        ctx.log.warn(logPayload, "recurring reminder skipped after pending DB update retry");
      }
    }
  }
}

export type ReminderSchedulerHandle = {
  stop(timeoutMs?: number, log?: Pick<pino.Logger, "warn">): Promise<void>;
};

function isReminderSchedulerHandle(
  target: ReminderSchedulerHandle | NodeJS.Timeout,
): target is ReminderSchedulerHandle {
  return "stop" in target && typeof target.stop === "function";
}

export async function stopReminderScheduler(
  target: ReminderSchedulerHandle | NodeJS.Timeout,
  log: Pick<pino.Logger, "warn">,
  clearTimer: (t: NodeJS.Timeout) => void = clearInterval,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
): Promise<void> {
  if (isReminderSchedulerHandle(target)) {
    await target.stop(timeoutMs, log);
    return;
  }
  clearTimer(target);
  const pendingIds = getPendingDispatchUpdateIds();
  if (pendingIds.length > 0) {
    log.warn(
      { count: pendingIds.length, reminderIds: pendingIds },
      "reminder scheduler stopped with pending DB updates",
    );
  }
}

export type ReminderSchedulerDeps = {
  fetchDuePending?: typeof fetchDuePending;
  getReminderRowById?: typeof getReminderRowById;
  sendReminderHubMessage?: typeof sendReminderHubMessage;
  applyDispatchResult?: typeof applyDispatchResult;
  cancelUndeliverableReminder?: typeof cancelUndeliverableReminder;
  now?: () => number;
};

// 定期実行: 前回 DB に保存できなかった結果を保存し直す。
async function retryPendingDispatchUpdates(
  ctx: ReminderSchedulerContext,
  isStopping: () => boolean,
  deps: ApplyPendingDispatchUpdateDeps,
): Promise<void> {
  for (const pending of listPendingDispatchUpdates()) {
    if (isStopping()) {
      break;
    }
    try {
      await withReminderDispatchLock(pending.row.id, async () => {
        await applyPendingDispatchUpdate(ctx, pending, deps);
      });
    } catch (err) {
      ctx.log.error(
        { err, reminderId: pending.row.id, channelId: pending.row.channel_id, action: pending.action },
        "reminder pending DB update retry failed",
      );
    }
  }
}

// 停止処理: 実行中の処理が終わるまで待つ。制限時間を過ぎたら true を返す。
async function waitForActiveTick(
  inFlight: Promise<void>,
  timeoutMs: number,
  log: Pick<pino.Logger, "warn">,
): Promise<boolean> {
  let timedOut = false;
  let timeoutId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
    // unref しない。停止処理はこの待機を await しており、ほかに動いているものがないと
    // イベントループが先に空になって待機自体が打ち切られるため
  });
  try {
    await Promise.race([inFlight, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  if (timedOut) {
    log.warn(
      { timeoutMs },
      "reminder scheduler stop timed out while waiting for active tick; if an in-flight send completes after DB closes, duplicate delivery may occur after restart",
    );
  }
  return timedOut;
}

export function startReminderScheduler(
  ctx: ReminderSchedulerContext,
  intervalMs = 30_000,
  onTick?: () => void,
  deps: ReminderSchedulerDeps = {},
): ReminderSchedulerHandle {
  const fetchDue = deps.fetchDuePending ?? fetchDuePending;
  const getRowById = deps.getReminderRowById ?? getReminderRowById;
  const sendReminder = deps.sendReminderHubMessage ?? sendReminderHubMessage;
  const applyResult = deps.applyDispatchResult ?? applyDispatchResult;
  const cancelUndeliverable = deps.cancelUndeliverableReminder ?? cancelUndeliverableReminder;
  const nowFn = deps.now ?? Date.now;

  ctx.log.debug({ intervalMs }, "reminder scheduler started");
  let running = false;
  let stopping = false;
  let activeTickPromise: Promise<void> | null = null;
  const isStopping = (): boolean => stopping;

  // 1回分の処理: 保留中の DB 更新を先に片付け、その後に期限が来たものを送る。
  const runTick = async (): Promise<void> => {
    const tickNowMs = nowFn();
    pruneExpiredReminderRetryStates(tickNowMs, RETRY_STATE_STALE_MS);
    await retryPendingDispatchUpdates(ctx, isStopping, {
      applyDispatchResult: applyResult,
      cancelUndeliverableReminder: cancelUndeliverable,
      now: nowFn,
    });
    if (stopping) {
      return;
    }

    // 期限が来たリマインダーを読む。再試行待ちと、DB 更新が残っているものは除く。
    const excludeIds = new Set<string>(getBackoffExcludedReminderIds(tickNowMs));
    for (const id of getPendingDispatchUpdateIds()) {
      excludeIds.add(id);
    }
    const rows = await fetchDue(ctx, new Date(tickNowMs).toISOString(), 50, [...excludeIds]);

    // 1件ずつ送る。1件の失敗で残りを止めない。
    let deliveredCount = 0;
    for (const row of rows) {
      if (stopping) {
        break;
      }
      try {
        const counted = await withReminderDispatchLock(row.id, () => dispatchDueReminder(ctx, row, {
          getRowById,
          sendReminder,
          applyResult,
          cancelUndeliverable,
          now: nowFn,
          isStopping,
        }));
        if (counted) {
          deliveredCount += 1;
        }
      } catch (err) {
        ctx.log.error({ err, reminderId: row.id, channelId: row.channel_id }, "reminder delivery failed");
      }
    }
    if (deliveredCount > 0) {
      ctx.log.info({ count: deliveredCount }, "reminders delivered");
    }
  };

  const timer = setInterval(() => {
    if (stopping) return;
    onTick?.();
    if (running) return;
    running = true;
    const tickPromise = (async () => {
      try {
        await runTick();
      } finally {
        running = false;
      }
    })()
      .catch((e) => ctx.log.error({ err: e }, "reminder tick failed"))
      .finally(() => {
        if (activeTickPromise === tickPromise) {
          activeTickPromise = null;
        }
      });
    activeTickPromise = tickPromise;
  }, intervalMs);

  return {
    async stop(timeoutMs = DEFAULT_STOP_TIMEOUT_MS, log: Pick<pino.Logger, "warn"> = ctx.log): Promise<void> {
      stopping = true;
      clearInterval(timer);
      const timedOut = activeTickPromise
        ? await waitForActiveTick(activeTickPromise, timeoutMs, log)
        : false;
      const pendingIds = getPendingDispatchUpdateIds();
      if (pendingIds.length > 0) {
        if (timedOut) {
          log.warn(
            { count: pendingIds.length, reminderIds: pendingIds, provisional: true },
            "reminder scheduler stopped with pending DB updates (provisional count; active tick still running)",
          );
        } else {
          log.warn(
            { count: pendingIds.length, reminderIds: pendingIds },
            "reminder scheduler stopped with pending DB updates",
          );
        }
      }
    },
  };
}
