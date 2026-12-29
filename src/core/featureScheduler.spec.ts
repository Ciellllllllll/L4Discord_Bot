import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScheduledJob } from "./featureModule.js";
import {
  createFeatureScheduler,
  type FeatureSchedulerLog,
  type FeatureSchedulerTimers,
} from "./featureScheduler.js";

type LogEntry = { fields: Record<string, unknown>; message: string };

function createLog(): { log: FeatureSchedulerLog; warns: LogEntry[]; errors: LogEntry[] } {
  const warns: LogEntry[] = [];
  const errors: LogEntry[] = [];
  return {
    warns,
    errors,
    log: {
      warn(fields, message) {
        warns.push({ fields, message });
      },
      error(fields, message) {
        errors.push({ fields, message });
      },
    },
  };
}

// 実タイマーを解放するため、テスト内で作ったハンドルをすべて clearTimeout で片付ける。
function createTimerHandle(): NodeJS.Timeout {
  const handle = setTimeout(() => undefined, 60_000);
  handle.unref();
  return handle;
}

function createFakeTimers(): {
  timers: FeatureSchedulerTimers;
  intervals: Array<{ callback: () => void; intervalMs: number; handle: NodeJS.Timeout }>;
  timeouts: Array<{ callback: () => void; delayMs: number; handle: NodeJS.Timeout }>;
  clearedIntervals: NodeJS.Timeout[];
  clearedTimeouts: NodeJS.Timeout[];
} {
  const intervals: Array<{ callback: () => void; intervalMs: number; handle: NodeJS.Timeout }> = [];
  const timeouts: Array<{ callback: () => void; delayMs: number; handle: NodeJS.Timeout }> = [];
  const clearedIntervals: NodeJS.Timeout[] = [];
  const clearedTimeouts: NodeJS.Timeout[] = [];
  return {
    intervals,
    timeouts,
    clearedIntervals,
    clearedTimeouts,
    timers: {
      setInterval(callback, intervalMs) {
        const handle = createTimerHandle();
        intervals.push({ callback, intervalMs, handle });
        return handle;
      },
      clearInterval(handle) {
        clearedIntervals.push(handle);
        globalThis.clearTimeout(handle);
      },
      setTimeout(callback, delayMs) {
        const handle = createTimerHandle();
        timeouts.push({ callback, delayMs, handle });
        return handle;
      },
      clearTimeout(handle) {
        clearedTimeouts.push(handle);
        globalThis.clearTimeout(handle);
      },
    },
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("scheduler skips a trigger while the same job is still running and logs a warning", async () => {
  let runs = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const job: ScheduledJob = {
    name: "sample-job",
    intervalMs: 1_000,
    async run() {
      runs += 1;
      await gate;
    },
  };
  const { log, warns } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });
  scheduler.start();

  assert.equal(fake.intervals.length, 1);
  assert.equal(fake.intervals[0]?.intervalMs, 1_000);
  fake.intervals[0]?.callback();
  fake.intervals[0]?.callback();
  assert.equal(runs, 1);
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0]?.fields, { job: "sample-job" });

  release?.();
  await flushAsync();
  fake.intervals[0]?.callback();
  assert.equal(runs, 2);

  release?.();
  await flushAsync();
  await scheduler.stop();
});

test("scheduler warns when a job exceeds timeoutMs, keeps it running until completion, and clears the timer", async () => {
  let runs = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const job: ScheduledJob = {
    name: "slow-job",
    intervalMs: 1_000,
    timeoutMs: 5_000,
    runOnStart: true,
    async run() {
      runs += 1;
      await gate;
    },
  };
  const { log, warns } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });
  scheduler.start();

  await flushAsync();
  assert.equal(runs, 1);
  assert.equal(fake.timeouts.length, 1);
  assert.equal(fake.timeouts[0]?.delayMs, 5_000);
  fake.timeouts[0]?.callback();
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0]?.fields, { job: "slow-job", timeoutMs: 5_000 });

  // タイムアウト後も実処理が終わるまで次のトリガーを実行しない。
  fake.intervals[0]?.callback();
  assert.equal(runs, 1);
  assert.equal(warns.length, 2);
  assert.deepEqual(warns[1]?.fields, { job: "slow-job" });

  const timeoutHandle = fake.timeouts[0]?.handle;
  release?.();
  await flushAsync();
  assert.deepEqual(fake.clearedTimeouts, [timeoutHandle]);

  fake.intervals[0]?.callback();
  await flushAsync();
  assert.equal(runs, 2);
  release?.();
  await flushAsync();
  await scheduler.stop();
});

test("scheduler clears the timeout timer when a job completes in time without warning", async () => {
  const job: ScheduledJob = {
    name: "fast-job",
    intervalMs: 1_000,
    timeoutMs: 5_000,
    runOnStart: true,
    async run() {
      await Promise.resolve();
    },
  };
  const { log, warns } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });
  scheduler.start();
  await flushAsync();

  assert.equal(warns.length, 0);
  assert.equal(fake.timeouts.length, 1);
  assert.deepEqual(fake.clearedTimeouts, [fake.timeouts[0]?.handle]);
  await scheduler.stop();
});

test("scheduler logs a job failure and keeps the interval running for later triggers", async () => {
  let runs = 0;
  const job: ScheduledJob = {
    name: "failing-job",
    intervalMs: 1_000,
    async run() {
      runs += 1;
      if (runs === 1) {
        throw new Error("boom");
      }
    },
  };
  const { log, errors } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });
  scheduler.start();

  fake.intervals[0]?.callback();
  await flushAsync();
  assert.equal(errors.length, 1);
  assert.equal((errors[0]?.fields.err as Error).message, "boom");
  assert.equal(errors[0]?.fields.job, "failing-job");
  assert.equal(fake.clearedIntervals.length, 0);

  fake.intervals[0]?.callback();
  await flushAsync();
  assert.equal(runs, 2);
  assert.equal(errors.length, 1);
  await scheduler.stop();
});

test("scheduler runs runOnStart jobs immediately, ignores duplicate start, and releases timers on stop", async () => {
  const calls: string[] = [];
  const jobs: ScheduledJob[] = [
    {
      name: "start-only",
      intervalMs: 1_000,
      runOnStart: true,
      async run() {
        calls.push("start-only");
      },
    },
    {
      name: "interval-only",
      intervalMs: 2_000,
      async run() {
        calls.push("interval-only");
      },
    },
  ];
  const { log } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler(jobs, { log, ...fake.timers });

  scheduler.start();
  scheduler.start();
  await flushAsync();
  assert.equal(fake.intervals.length, 2);
  assert.deepEqual(calls, ["start-only"]);

  await scheduler.stop();
  assert.deepEqual(fake.clearedIntervals, fake.intervals.map((interval) => interval.handle));
  await scheduler.stop();
  assert.equal(fake.clearedIntervals.length, 2);

  fake.intervals[0]?.callback();
  await flushAsync();
  assert.deepEqual(calls, ["start-only"]);
});

test("scheduler stop clears timeout monitoring timers and prevents later triggers", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let runs = 0;
  const job: ScheduledJob = {
    name: "stopping-job",
    intervalMs: 1_000,
    timeoutMs: 2_000,
    runOnStart: true,
    async run() {
      runs += 1;
      await gate;
    },
  };
  const { log } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });
  scheduler.start();
  await flushAsync();
  assert.equal(runs, 1);
  const intervalHandle = fake.intervals[0]?.handle;
  const timeoutHandle = fake.timeouts[0]?.handle;

  const stopPromise = scheduler.stop();
  assert.deepEqual(fake.clearedIntervals, [intervalHandle]);
  assert.deepEqual(fake.clearedTimeouts, [timeoutHandle]);
  const stopTimer = fake.timeouts[1];
  assert.equal(stopTimer?.delayMs, 10_000);

  fake.intervals[0]?.callback();
  assert.equal(runs, 1);
  release?.();
  await stopPromise;
  // stop 済みなので、実行完了後にタイムアウトを二重解放しない。
  assert.equal(fake.clearedTimeouts.filter((handle) => handle === timeoutHandle).length, 1);
  assert.equal(fake.clearedTimeouts.includes(stopTimer!.handle), true);
});

test("scheduler stop waits for a running job and clears its stop timer after completion", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const job: ScheduledJob = {
    name: "waiting-job",
    intervalMs: 1_000,
    runOnStart: true,
    async run() {
      await gate;
    },
  };
  const { log, warns } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, stopTimeoutMs: 5_000, ...fake.timers });
  scheduler.start();
  await flushAsync();

  let settled = false;
  const stopPromise = scheduler.stop().then(() => {
    settled = true;
  });
  await flushAsync();
  assert.equal(settled, false);
  assert.equal(fake.timeouts.length, 1);
  assert.equal(fake.timeouts[0]?.delayMs, 5_000);

  release?.();
  await stopPromise;
  assert.equal(settled, true);
  assert.equal(warns.length, 0);
  assert.deepEqual(fake.clearedTimeouts, [fake.timeouts[0]?.handle]);
});

test("scheduler stop warns and resolves when running jobs exceed the stop timeout", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const job: ScheduledJob = {
    name: "stuck-job",
    intervalMs: 1_000,
    runOnStart: true,
    async run() {
      await gate;
    },
  };
  const { log, warns } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, stopTimeoutMs: 3_000, ...fake.timers });
  scheduler.start();
  await flushAsync();

  const stopPromise = scheduler.stop();
  const stopTimer = fake.timeouts[0];
  assert.equal(stopTimer?.delayMs, 3_000);
  stopTimer?.callback();
  await stopPromise;
  assert.equal(warns.length, 1);
  assert.equal(warns[0]?.message, "scheduled jobs did not finish before stop timeout");
  assert.deepEqual(warns[0]?.fields, { timeoutMs: 3_000 });
  assert.deepEqual(fake.clearedTimeouts, [stopTimer?.handle]);

  release?.();
  await flushAsync();
});

test("scheduler rejects duplicate job names and non-positive intervals", () => {
  const { log } = createLog();
  const job: ScheduledJob = {
    name: "same-name",
    intervalMs: 1_000,
    async run() {},
  };
  assert.throws(
    () => createFeatureScheduler([job, { ...job }], { log }),
    /same-name/,
  );
  for (const intervalMs of [0, -1, Number.NaN]) {
    assert.throws(
      () => createFeatureScheduler([{ ...job, name: `bad-${intervalMs}`, intervalMs }], { log }),
      /interval|間隔/,
    );
  }
});

test("scheduler rejects intervals above the 32-bit timer limit and accepts the maximum", () => {
  const { log } = createLog();
  const job: ScheduledJob = {
    name: "long-interval",
    intervalMs: 2_147_483_648,
    async run() {},
  };
  assert.throws(
    () => createFeatureScheduler([job], { log }),
    /interval|間隔/,
  );

  const scheduler = createFeatureScheduler(
    [{ ...job, name: "max-interval", intervalMs: 2_147_483_647 }],
    { log },
  );
  assert.ok(scheduler);
});

test("scheduler rejects invalid timeouts and accepts the maximum timeout", () => {
  const { log } = createLog();
  const job: ScheduledJob = {
    name: "timeout-job",
    intervalMs: 1_000,
    async run() {},
  };
  for (const timeoutMs of [0, -1, Number.NaN, 2_147_483_648]) {
    assert.throws(
      () => createFeatureScheduler([{ ...job, name: `bad-timeout-${timeoutMs}`, timeoutMs }], { log }),
      /timeout|タイムアウト/,
    );
  }

  const scheduler = createFeatureScheduler(
    [{ ...job, name: "max-timeout", timeoutMs: 2_147_483_647 }],
    { log },
  );
  assert.ok(scheduler);
});

test("scheduler ignores start after stop without creating intervals or running jobs", async () => {
  const calls: string[] = [];
  const job: ScheduledJob = {
    name: "post-stop-job",
    intervalMs: 1_000,
    runOnStart: true,
    async run() {
      calls.push("ran");
    },
  };
  const { log } = createLog();
  const fake = createFakeTimers();
  const scheduler = createFeatureScheduler([job], { log, ...fake.timers });

  await scheduler.stop();
  scheduler.start();
  await flushAsync();

  assert.equal(fake.intervals.length, 0);
  assert.deepEqual(calls, []);
});
