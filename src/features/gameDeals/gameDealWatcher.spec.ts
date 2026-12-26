import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGameDealWatcherController,
  groupSubscriptionNotificationHits,
  startGameDealWatcher,
} from "./gameDealWatcher.js";
import type { GameDealSubscriptionHit } from "./gameDealTypes.js";

type ScheduledTimer = {
  callback: () => void;
  delay: number;
  cleared: boolean;
};

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

function subscriptionHit(id: string, userId: string): GameDealSubscriptionHit {
  return {
    subscription: { id, guildId: "guild", channelId: "channel", userId, platform: "steam", targetId: "10", url: "https://example.test/10", title: null, lastStateKey: null, active: true },
    title: "Game", url: "https://example.test/10", imageUrl: null, originalPrice: 1000, currentPrice: 500, discountPercent: 50, stateKey: "steam:10:500:50", platform: "steam",
  };
}

test("subscription hits update each subscription and group matching notifications", async () => {
  const updateCalls: string[][] = [];
  const grouped = await groupSubscriptionNotificationHits(
    [
      subscriptionHit("sub-1", "user-1"),
      subscriptionHit("sub-2", "user-2"),
      subscriptionHit("sub-seen", "user-3"),
    ],
    {
      updateSubscriptionsSeen: async (hits) => {
        updateCalls.push(hits.map((hit) => hit.subscription.id));
        return hits.filter((hit) => hit.subscription.id !== "sub-seen");
      },
    },
  );
  assert.deepEqual(updateCalls, [["sub-1", "sub-2", "sub-seen"]]);
  assert.equal(grouped.detectedCount, 3);
  assert.equal(grouped.groups.size, 1);
  const group = [...grouped.groups.values()][0]!;
  assert.deepEqual(group.subscriptionIds, ["sub-1", "sub-2"]);
  assert.deepEqual([...group.userIds], ["user-1", "user-2"]);
});

test("subscription hit processing stops before state updates when aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let updated = false;
  await assert.rejects(
    groupSubscriptionNotificationHits([subscriptionHit("sub-1", "user-1")], { updateSubscriptionsSeen: async (hits) => { updated = true; return hits; } }, controller.signal),
  );
  assert.equal(updated, false);
});

test("game deal watcher shutdown clears scheduled work and waits for an in-flight tick", async () => {
  const timers: ScheduledTimer[] = [];
  const running = deferred();
  let tickCount = 0;
  const watcher = createGameDealWatcherController({
    intervalMs: 60_000,
    startDelayMs: 8_000,
    stopGraceMs: 1_000,
    setTimeout: (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    },
    clearTimeout: (timer) => { (timer as unknown as ScheduledTimer).cleared = true; },
    setInterval: (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    },
    clearInterval: (timer) => { (timer as unknown as ScheduledTimer).cleared = true; },
    tick: async () => {
      tickCount += 1;
      await running.promise;
    },
  });

  timers.find((timer) => timer.delay === 8_000)!.callback();
  await Promise.resolve();
  const stopped = watcher.stop();
  assert.equal(tickCount, 1);
  assert.equal(timers.filter((timer) => timer.delay !== 1_000).every((timer) => timer.cleared), true);

  running.resolve();
  await stopped;
  timers.find((timer) => timer.delay === 60_000)!.callback();
  await Promise.resolve();
  assert.equal(tickCount, 1);
});

test("game deal watcher aborts an overdue in-flight tick before it finishes shutdown", async () => {
  const stopped = deferred();
  let aborted = false;
  const watcher = createGameDealWatcherController({
    intervalMs: 60_000,
    startDelayMs: 0,
    stopGraceMs: 0,
    tick: async (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        stopped.resolve();
      }, { once: true });
      await stopped.promise;
    },
  });

  await Promise.resolve();
  await watcher.stop();
  assert.equal(aborted, true);
});

async function flushPendingCallbacks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function countLogs(logs: Array<{ message: unknown }>, message: string): number {
  return logs.filter((entry) => entry.message === message).length;
}

async function waitForLog(
  logs: Array<{ message: unknown }>,
  message: string,
  expectedCount: number,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (countLogs(logs, message) >= expectedCount) {
      // tick の後処理（実行中フラグの解除）まで進めてから次の tick を呼ぶ。
      await flushPendingCallbacks();
      return;
    }
    await flushPendingCallbacks();
  }
  assert.fail(`timed out waiting for log: ${message}`);
}

test("game deal watcher skips status writes and logs on idle ticks", async (t) => {
  // 8秒の起動待ちを実際に待たないため、watcher が予約するタイマーだけを捕まえる。
  let fakeNow = Date.now();
  t.mock.method(Date, "now", () => fakeNow);
  const intervalMs = 60_000;
  const startDelayMs = 8_000;
  const scheduledCallbacks: Array<{ delay: number; callback: () => void }> = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  t.mock.method(globalThis, "setTimeout", ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === startDelayMs) {
      scheduledCallbacks.push({ delay: startDelayMs, callback: () => callback(...args) });
      return { unref() {} } as unknown as NodeJS.Timeout;
    }
    return originalSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, "setInterval", ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === intervalMs) {
      scheduledCallbacks.push({ delay: intervalMs, callback: () => callback(...args) });
      return { unref() {} } as unknown as NodeJS.Timeout;
    }
    return originalSetInterval(callback, delay, ...args);
  }) as typeof setInterval);

  // 実ネットワークへ出ないよう fetch を失敗させ、状態保存だけを記録する。
  const originalFetch = globalThis.fetch;
  const statusWrites: string[] = [];
  const logs: Array<{ message: unknown }> = [];
  const recordLog = (...args: unknown[]) => {
    logs.push({ message: args.at(-1) });
  };
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("game_deal_watcher_status") && sql.includes("INSERT")) {
        statusWrites.push(sql);
      }
      return { rows: [] };
    },
  };
  const ctx = {
    config: {
      BOT_PROFILE: "debug",
      GAME_DEAL_STEAM_NOW_INTERVAL_MS: 120_000,
      GAME_DEAL_EPIC_INTERVAL_MS: 180_000,
      GAME_DEAL_SUBSCRIPTION_INTERVAL_MS: 240_000,
    },
    log: {
      debug: recordLog,
      info: recordLog,
      warn: recordLog,
    },
    mainPgPool: pool,
    client: {},
  } as unknown as Parameters<typeof startGameDealWatcher>[0];
  globalThis.fetch = (async () => {
    throw new Error("network is disabled in this test");
  }) as typeof fetch;

  let watcher: ReturnType<typeof startGameDealWatcher> | undefined;
  try {
    watcher = startGameDealWatcher(ctx, intervalMs);
    const startupCallback = scheduledCallbacks.find((entry) => entry.delay === startDelayMs)!.callback;

    // 最初の tick は3つの確認がすべて期限切れなので、状態を書き込んで完了ログを出す。
    startupCallback();
    await waitForLog(logs, "game deal watcher tick completed", 1);
    assert.equal(statusWrites.length, 2);
    assert.equal(countLogs(logs, "game deal watcher tick completed"), 1);
    const writesAfterFirstTick = statusWrites.length;
    const logsAfterFirstTick = logs.length;

    // 60秒後の tick はどの確認も期限前なので、状態もログも増やさない。
    fakeNow += intervalMs;
    startupCallback();
    await flushPendingCallbacks();
    await flushPendingCallbacks();
    assert.equal(statusWrites.length, writesAfterFirstTick);
    assert.equal(logs.length, logsAfterFirstTick);

    // 120秒後は Steam の確認が期限になるので、再び状態を書き込んで完了ログを出す。
    fakeNow += intervalMs;
    startupCallback();
    await waitForLog(logs, "game deal watcher tick completed", 2);
    assert.equal(statusWrites.length, writesAfterFirstTick + 2);
    assert.equal(countLogs(logs, "game deal watcher tick completed"), 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (watcher) await watcher.stop();
  }
});
