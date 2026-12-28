import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HEALTH_CHECK_INTERVAL_MS, startHealthMonitor } from "./healthMonitor.js";

function createTimerHarness() {
  let callback: (() => void) | undefined;
  let scheduledDelay: number | undefined;
  let unrefCalled = false;
  let cleared = false;
  const timer = {
    unref: () => {
      unrefCalled = true;
    },
  } as unknown as NodeJS.Timeout;
  return {
    setInterval(next: () => void, delay: number) {
      callback = next;
      scheduledDelay = delay;
      return timer;
    },
    clearInterval(target: NodeJS.Timeout) {
      if (target === timer) {
        cleared = true;
      }
    },
    tick() {
      callback?.();
    },
    get scheduledDelay() {
      return scheduledDelay;
    },
    get unrefCalled() {
      return unrefCalled;
    },
    get cleared() {
      return cleared;
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createCollectorLog() {
  const warnings: unknown[] = [];
  return {
    log: {
      warn: (fields: unknown) => {
        warnings.push(fields);
      },
    },
    warnings,
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("condition was not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function waitForAsyncWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

test("Discord と DB が正常なときは生存ファイルを一定間隔で更新する", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  let currentTime = 1_000;
  let queryCalls = 0;
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: async () => {
        queryCalls += 1;
        return {};
      },
    },
    log: log as never,
    filePath,
    now: () => currentTime,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    // 存在だけでは待たない。ファイルは作成されてから中身が書かれるため、空の瞬間を読むことがある。
    await waitFor(() => existsSync(filePath) && readFileSync(filePath, "utf8") === "1000\n");
    assert.equal(queryCalls, 1);
    assert.equal(timers.scheduledDelay, HEALTH_CHECK_INTERVAL_MS);
    assert.equal(timers.unrefCalled, true);

    await waitForAsyncWork();
    currentTime = 2_000;
    timers.tick();
    await waitFor(() => readFileSync(filePath, "utf8") === "2000\n");
    assert.equal(queryCalls, 2);
    assert.equal(warnings.length, 0);
  } finally {
    monitor.stop();
    assert.equal(timers.cleared, true);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Discord に接続していないときは問い合わせもファイル更新もしない", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  let queryCalls = 0;
  const monitor = startHealthMonitor({
    client: {
      isReady: () => false,
    } as never,
    pool: {
      query: async () => {
        queryCalls += 1;
        return {};
      },
    },
    log: log as never,
    filePath,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    timers.tick();
    await waitForAsyncWork();
    assert.equal(queryCalls, 0);
    assert.equal(existsSync(filePath), false);
    assert.equal(warnings.length, 0);
  } finally {
    monitor.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("DB の問い合わせに失敗したときはファイルを更新せず警告を残す", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: async () => {
        throw new Error("database unavailable");
      },
    },
    log: log as never,
    filePath,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    await waitFor(() => warnings.length === 1);
    assert.equal(existsSync(filePath), false);
  } finally {
    monitor.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("停止後は処理中の確認が終わってもファイルを更新しない", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  const query = createDeferred<unknown>();
  let queryCalls = 0;
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: () => {
        queryCalls += 1;
        return query.promise;
      },
    },
    log: log as never,
    filePath,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  monitor.stop();
  assert.equal(timers.cleared, true);
  query.resolve({});
  timers.tick();
  await waitForAsyncWork();
  assert.equal(queryCalls, 1);
  assert.equal(existsSync(filePath), false);
  assert.equal(warnings.length, 0);
  rmSync(directory, { recursive: true, force: true });
});

test("前回の DB 問い合わせが終わる前に次の確認を重ねない", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  let queryCalls = 0;
  let resolveQuery = () => {};
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: () => {
        queryCalls += 1;
        return new Promise<unknown>((resolve) => {
          resolveQuery = () => {
            resolve({});
          };
        });
      },
    },
    log: log as never,
    filePath,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    timers.tick();
    timers.tick();
    await waitForAsyncWork();
    assert.equal(queryCalls, 1);
    assert.equal(existsSync(filePath), false);

    resolveQuery();
    await waitFor(() => existsSync(filePath));
    assert.equal(queryCalls, 1);
    assert.equal(warnings.length, 0);
  } finally {
    monitor.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("DB の問い合わせが時間切れになったら更新せず警告を残す", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const filePath = join(directory, "health");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  let queryCalls = 0;
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: () => {
        queryCalls += 1;
        return new Promise<unknown>(() => {});
      },
    },
    log: log as never,
    filePath,
    dbTimeoutMs: 10,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    await waitFor(() => warnings.length === 1);
    timers.tick();
    await waitForAsyncWork();
    assert.equal(queryCalls, 1);
    assert.equal(existsSync(filePath), false);
  } finally {
    monitor.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("生存ファイルの書き込みに失敗しても例外を投げず警告を残す", async () => {
  const directory = mkdtempSync(join(tmpdir(), "l4-bot-health-"));
  const missingDirectory = join(directory, "missing");
  const timers = createTimerHarness();
  const { log, warnings } = createCollectorLog();
  const monitor = startHealthMonitor({
    client: {
      isReady: () => true,
    } as never,
    pool: {
      query: async () => ({}),
    },
    log: log as never,
    filePath: join(missingDirectory, "health"),
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });

  try {
    await waitFor(() => warnings.length === 1);
    assert.equal(existsSync(missingDirectory), false);
  } finally {
    monitor.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
