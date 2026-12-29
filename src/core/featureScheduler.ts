import type { ScheduledJob } from "./featureModule.js";

// 機能モジュールの定期処理をまとめて動かす共通スケジューラー。
// 多重実行の防止・タイムアウトの警告・失敗の記録・停止時のタイマー解放をここで扱う。

export const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const MAX_INTERVAL_MS = 2_147_483_647;

export type FeatureSchedulerLog = {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
};

export type FeatureSchedulerTimers = {
  setInterval?: (callback: () => void, intervalMs: number) => NodeJS.Timeout;
  clearInterval?: (timer: NodeJS.Timeout) => void;
  setTimeout?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  clearTimeout?: (timer: NodeJS.Timeout) => void;
};

export type FeatureSchedulerOptions = FeatureSchedulerTimers & {
  log: FeatureSchedulerLog;
  stopTimeoutMs?: number;
};

export type FeatureScheduler = {
  start(): void;
  stop(): Promise<void>;
};

type JobState = {
  job: ScheduledJob;
  running: boolean;
  runPromise: Promise<void> | undefined;
  intervalTimer: NodeJS.Timeout | undefined;
  timeoutTimer: NodeJS.Timeout | undefined;
};

// 上限時間つきで Promise の完了を待つ。時間切れ時は警告用のコールバックを呼び、待機だけを終える。
export async function waitForPromiseWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  timers: FeatureSchedulerTimers,
  onTimeout: () => void,
): Promise<void> {
  const setTimeoutFn = timers.setTimeout ?? setTimeout;
  const clearTimeoutFn = timers.clearTimeout ?? clearTimeout;
  let timeoutTimer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timeoutTimer = setTimeoutFn(() => {
          onTimeout();
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeoutFn(timeoutTimer);
    }
  }
}

// 定期処理の一覧を検証し、開始・停止をまとめて扱うスケジューラーを作る。
export function createFeatureScheduler(
  jobs: readonly ScheduledJob[],
  options: FeatureSchedulerOptions,
): FeatureScheduler {
  const setIntervalFn = options.setInterval ?? setInterval;
  const clearIntervalFn = options.clearInterval ?? clearInterval;
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  const log = options.log;

  const states: JobState[] = [];
  const seenNames = new Set<string>();
  for (const job of jobs) {
    if (seenNames.has(job.name)) {
      throw new Error(`定期処理のジョブ名が重複しています: ${job.name}`);
    }
    if (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0) {
      throw new Error(`定期処理の間隔は正の数にしてください: ${job.name} (${job.intervalMs})`);
    }
    if (job.intervalMs > MAX_INTERVAL_MS) {
      throw new Error(`定期処理の間隔が長すぎます: ${job.name} (${job.intervalMs})`);
    }
    if (
      job.timeoutMs !== undefined
      && (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0 || job.timeoutMs > MAX_INTERVAL_MS)
    ) {
      throw new Error(`定期処理のタイムアウトは範囲内にしてください: ${job.name} (${job.timeoutMs})`);
    }
    seenNames.add(job.name);
    states.push({
      job,
      running: false,
      runPromise: undefined,
      intervalTimer: undefined,
      timeoutTimer: undefined,
    });
  }

  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;

  const trigger = (state: JobState): void => {
    if (stopped) {
      return;
    }
    if (state.running) {
      log.warn(
        { job: state.job.name },
        "scheduled job skipped because previous run is still running",
      );
      return;
    }
    state.running = true;
    const timeoutMs = state.job.timeoutMs;
    let timeoutTimer: NodeJS.Timeout | undefined;
    if (timeoutMs !== undefined) {
      timeoutTimer = setTimeoutFn(() => {
        log.warn({ job: state.job.name, timeoutMs }, "scheduled job timed out");
      }, timeoutMs);
      state.timeoutTimer = timeoutTimer;
    }
    // 実処理が終わるまで running を維持する。タイムアウトしても多重実行は許さない。
    const runPromise = (async () => {
      try {
        await state.job.run();
      } catch (err) {
        log.error({ err, job: state.job.name }, "scheduled job failed");
      } finally {
        state.running = false;
        state.runPromise = undefined;
        if (timeoutTimer !== undefined && state.timeoutTimer === timeoutTimer) {
          clearTimeoutFn(timeoutTimer);
          state.timeoutTimer = undefined;
        }
      }
    })();
    state.runPromise = runPromise;
  };

  return {
    start(): void {
      if (started || stopped) {
        return;
      }
      started = true;
      for (const state of states) {
        state.intervalTimer = setIntervalFn(() => trigger(state), state.job.intervalMs);
        if (state.job.runOnStart === true) {
          trigger(state);
        }
      }
    },
    stop(): Promise<void> {
      if (stopPromise !== undefined) {
        return stopPromise;
      }
      stopped = true;
      const runningPromises: Promise<void>[] = [];
      for (const state of states) {
        if (state.intervalTimer !== undefined) {
          clearIntervalFn(state.intervalTimer);
          state.intervalTimer = undefined;
        }
        if (state.timeoutTimer !== undefined) {
          clearTimeoutFn(state.timeoutTimer);
          state.timeoutTimer = undefined;
        }
        if (state.runPromise !== undefined) {
          runningPromises.push(state.runPromise);
        }
      }
      if (runningPromises.length === 0) {
        stopPromise = Promise.resolve();
        return stopPromise;
      }
      const timeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
      stopPromise = waitForPromiseWithTimeout(
        Promise.all(runningPromises).then(() => undefined),
        timeoutMs,
        { setTimeout: options.setTimeout, clearTimeout: options.clearTimeout },
        () => {
          log.warn({ timeoutMs }, "scheduled jobs did not finish before stop timeout");
        },
      );
      return stopPromise;
    },
  };
}
