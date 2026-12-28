import assert from "node:assert/strict";
import { test } from "node:test";
import { ComponentCardBuilder } from "../../core/componentCard.js";
import {
  createGameDealWatcherController,
  groupSubscriptionNotificationHits,
  notifyFreeGameDealItems,
  notifySubscriptionHits,
  startGameDealWatcher,
} from "./gameDealWatcher.js";
import type {
  GameDealFreeItem,
  GameDealSubscription,
  GameDealSubscriptionHit,
} from "./gameDealTypes.js";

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

test("epic free notification is marked only after a successful send and retries after failure", async () => {
  const notifiedKeys = new Set<string>();
  const repo = {
    listEnabledNotifyChannels: async () => [{ guildId: "guild-1", channelId: "channel-1", enabled: true }],
    upsertFreeSeen: async (item: { dedupeKey: string }) => ({ shouldNotify: !notifiedKeys.has(item.dedupeKey) }),
    markFreeNotified: async (keys: string[]) => {
      for (const key of keys) notifiedKeys.add(key);
    },
    markSteamFreeEventsNotified: async () => undefined,
  } as unknown as Parameters<typeof notifyFreeGameDealItems>[1];
  let failSend = true;
  let sendCount = 0;
  const payloads: string[] = [];
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: unknown) {
      sendCount += 1;
      payloads.push(JSON.stringify(payload));
      if (failSend) throw new Error("send failed");
      return { id: `message-${sendCount}` };
    },
  };
  const warnings: string[] = [];
  const ctx = {
    config: { BOT_PROFILE: "debug", GAME_DEAL_CHANNEL_ID: "channel-1", GAME_DEAL_NOTIFY_ROLE_ID: "role-1" },
    log: {
      warn: (...args: unknown[]) => {
        warnings.push(String(args.at(-1)));
      },
    },
    client: { channels: { fetch: async () => channel } },
  } as unknown as Parameters<typeof notifyFreeGameDealItems>[0];
  const item: GameDealFreeItem = {
    platform: "epic",
    title: "Epic Free Game",
    dedupeKey: "epic:free-game",
    embed: new ComponentCardBuilder().setTitle("Epic Free Game"),
  };

  assert.equal(await notifyFreeGameDealItems(ctx, repo, [item]), 0);
  assert.equal(notifiedKeys.has(item.dedupeKey), false);
  assert.equal(payloads.length, 1);
  assert.equal(payloads.some((payload) => payload.includes("<@&role-1>")), false);
  assert.equal(warnings.includes("game deal free notification send failed"), true);

  failSend = false;
  assert.equal(await notifyFreeGameDealItems(ctx, repo, [item]), 1);
  assert.equal(notifiedKeys.has(item.dedupeKey), true);
  assert.equal(payloads.length, 3);
  assert.equal(payloads[1]!.includes("<@&role-1>"), false);
  assert.equal(payloads[2]!.includes("<@&role-1>"), true);
  assert.equal(payloads.filter((payload) => payload.includes("<@&role-1>")).length, 1);
  const sendsAfterSuccess = sendCount;

  assert.equal(await notifyFreeGameDealItems(ctx, repo, [item]), 0);
  assert.equal(sendCount, sendsAfterSuccess);
});

test("free notification marks delivered cards when the signal is aborted during sending", async () => {
  const notifiedKeys = new Set<string>();
  const repo = {
    listEnabledNotifyChannels: async () => [{ guildId: "guild-1", channelId: "channel-1", enabled: true }],
    upsertFreeSeen: async (item: { dedupeKey: string }) => ({ shouldNotify: !notifiedKeys.has(item.dedupeKey) }),
    markFreeNotified: async (keys: string[]) => {
      for (const key of keys) notifiedKeys.add(key);
    },
    markSteamFreeEventsNotified: async () => undefined,
  } as unknown as Parameters<typeof notifyFreeGameDealItems>[1];
  const controller = new AbortController();
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send() {
      controller.abort();
      return { id: "message-1" };
    },
  };
  const ctx = {
    config: { BOT_PROFILE: "debug", GAME_DEAL_CHANNEL_ID: "channel-1" },
    log: { warn: () => undefined },
    client: { channels: { fetch: async () => channel } },
  } as unknown as Parameters<typeof notifyFreeGameDealItems>[0];
  const item: GameDealFreeItem = {
    platform: "epic",
    title: "Epic Free Game",
    dedupeKey: "epic:free-game",
    embed: new ComponentCardBuilder().setTitle("Epic Free Game"),
  };

  await assert.rejects(notifyFreeGameDealItems(ctx, repo, [item], controller.signal));
  assert.equal(notifiedKeys.has(item.dedupeKey), true);
});

function subscriptionRow(id: string, userId: string, targetId: string): GameDealSubscription {
  return {
    id,
    guildId: "guild-1",
    channelId: "channel-1",
    userId,
    platform: "steam",
    targetId,
    url: `https://example.test/${targetId}`,
    title: null,
    lastStateKey: null,
    active: true,
  };
}

test("subscription notification records only sent groups and retries failed ones", async () => {
  const subscriptions = [
    subscriptionRow("sub-a1", "user-1", "10"),
    subscriptionRow("sub-a2", "user-2", "10"),
    subscriptionRow("sub-b", "user-3", "20"),
  ];
  const rows = new Map(subscriptions.map((sub) => [sub.id, { title: sub.title, lastStateKey: sub.lastStateKey }]));
  let notificationSequence = 0;
  const repo = {
    async updateSubscriptionsSeen(hits: GameDealSubscriptionHit[]): Promise<GameDealSubscriptionHit[]> {
      const changed: GameDealSubscriptionHit[] = [];
      for (const hit of hits) {
        const row = rows.get(hit.subscription.id)!;
        row.title = hit.title;
        if (hit.subscription.lastStateKey !== hit.stateKey) changed.push(hit);
      }
      return changed;
    },
    async markSubscriptionsNotified(subscriptionIds: string[], stateKey: string): Promise<void> {
      for (const id of subscriptionIds) rows.get(id)!.lastStateKey = stateKey;
    },
    async createTargetNotification(): Promise<string> {
      notificationSequence += 1;
      return `notification-${notificationSequence}`;
    },
    async setNotificationMessage(): Promise<void> {},
  } as unknown as Parameters<typeof notifySubscriptionHits>[1];

  const hit = (subscription: GameDealSubscription, title: string, stateKey: string): GameDealSubscriptionHit => ({
    subscription: { ...subscription, title: rows.get(subscription.id)!.title, lastStateKey: rows.get(subscription.id)!.lastStateKey },
    title,
    url: subscription.url,
    imageUrl: null,
    originalPrice: 1000,
    currentPrice: 500,
    discountPercent: 50,
    stateKey,
    platform: "steam",
  });
  const makeHits = (): GameDealSubscriptionHit[] => [
    hit(subscriptions[0]!, "Game A", "steam:10:500:50"),
    hit(subscriptions[1]!, "Game A", "steam:10:500:50"),
    hit(subscriptions[2]!, "Game B", "steam:20:500:50"),
  ];

  let failAll = true;
  let failGameB = true;
  const sentPayloads: string[] = [];
  const attemptedMentions: string[] = [];
  const sendLog: Array<{ kind: "card" | "mention" }> = [];
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: unknown) {
      const json = JSON.stringify(payload);
      const isMention = typeof (payload as { content?: unknown }).content === "string";
      if (isMention) attemptedMentions.push(json);
      sendLog.push({ kind: isMention ? "mention" : "card" });
      const isGameB = json.includes("Game B") || json.includes("user-3");
      if (failAll || (failGameB && isGameB)) throw new Error("send failed");
      sentPayloads.push(json);
      return { id: `message-${sentPayloads.length}` };
    },
  };
  const ctx = {
    config: { BOT_PROFILE: "debug", GAME_DEAL_CHANNEL_ID: "channel-1" },
    log: { warn: () => undefined },
    client: { channels: { fetch: async () => channel } },
  } as unknown as Parameters<typeof notifySubscriptionHits>[0];

  assert.equal(await notifySubscriptionHits(ctx, repo, makeHits()), 3);
  assert.equal(rows.get("sub-a1")!.lastStateKey, null);
  assert.equal(rows.get("sub-a2")!.lastStateKey, null);
  assert.equal(rows.get("sub-b")!.lastStateKey, null);
  assert.equal(sentPayloads.length, 0);
  assert.equal(attemptedMentions.length, 0);

  failAll = false;
  sendLog.length = 0;
  assert.equal(await notifySubscriptionHits(ctx, repo, makeHits()), 3);
  assert.equal(rows.get("sub-a1")!.lastStateKey, "steam:10:500:50");
  assert.equal(rows.get("sub-a2")!.lastStateKey, "steam:10:500:50");
  assert.equal(rows.get("sub-b")!.lastStateKey, null);
  assert.equal(sentPayloads.length, 2);
  // Game A はカード→メンションの順に送り、カード送信に失敗した Game B にはメンションを送らない。
  assert.deepEqual(sendLog, [{ kind: "card" }, { kind: "mention" }, { kind: "card" }]);
  assert.equal(attemptedMentions.some((payload) => payload.includes("user-3")), false);

  failGameB = false;
  sendLog.length = 0;
  assert.equal(await notifySubscriptionHits(ctx, repo, makeHits()), 3);
  assert.equal(rows.get("sub-b")!.lastStateKey, "steam:20:500:50");
  assert.equal(sentPayloads.length, 4);
  assert.deepEqual(sendLog, [{ kind: "card" }, { kind: "mention" }]);

  assert.equal(await notifySubscriptionHits(ctx, repo, makeHits()), 3);
  assert.equal(sentPayloads.length, 4);
});
