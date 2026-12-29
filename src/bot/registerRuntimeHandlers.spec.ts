import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BotContext } from "./context.js";
import { loadConfig } from "../core/config.js";
import { createRuntimeResourceLifecycle, createRuntimeShutdown, initializeJapaneseRuntime, registerRuntimeHandlers, respondToInteractionError, shouldStartYouTubeVideoCacheMaintenance, startClientReadyBackgroundServices, startPreviewStateCleanup } from "./registerRuntimeHandlers.js";

test("preview state cleanup runs common and legacy cleanup immediately and every hour", async () => {
  const calls: string[] = [];
  let scheduled: (() => void) | undefined;
  const timer = startPreviewStateCleanup({
    deleteCommon: async () => { calls.push("common"); },
    deleteLegacy: async () => { calls.push("legacy"); },
    logWarning: () => undefined,
    setInterval: (callback, delay) => {
      assert.equal(delay, 60 * 60 * 1_000);
      scheduled = callback;
      return { marker: "cleanup" } as unknown as NodeJS.Timeout;
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["common", "legacy"]);
  scheduled?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["common", "legacy", "common", "legacy"]);
  assert.equal((timer as unknown as { marker: string }).marker, "cleanup");
});

void test("expansion reconciliation runs full at startup and incomplete hourly even when translation cleanup fails", async () => {
  const calls: string[] = [];
  let scheduled!: () => void;
  startPreviewStateCleanup({
    deleteCommon: async () => { throw new Error("translation cleanup failed"); },
    deleteLegacy: async () => { calls.push("legacy"); },
    reconcileExpansions: async (full) => { calls.push(`expansions:${full}`); },
    logWarning: () => { calls.push("warning"); },
    setInterval: (callback) => { scheduled = callback; return {} as NodeJS.Timeout; },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["legacy", "expansions:true", "warning"]);
  scheduled();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["legacy", "expansions:true", "warning", "legacy", "expansions:false", "warning"]);
});

test("interaction errors reply, edit deferred replies, and fall back to follow-up", async () => {
  const calls: string[] = [];
  await respondToInteractionError({
    replied: false,
    deferred: false,
    reply: async () => { calls.push("reply"); },
  } as never);
  await respondToInteractionError({
    replied: false,
    deferred: true,
    editReply: async () => { calls.push("edit"); },
  } as never);
  await respondToInteractionError({
    replied: true,
    deferred: false,
    followUp: async () => { calls.push("followUp"); },
  } as never);
  await respondToInteractionError({
    replied: false,
    deferred: true,
    editReply: async () => { calls.push("editFail"); throw new Error("edit failed"); },
    followUp: async () => { calls.push("fallback"); },
  } as never);
  const failures: string[] = [];
  await respondToInteractionError({
    replied: false,
    deferred: false,
    reply: async () => { throw new Error("reply failed"); },
    followUp: async () => { calls.push("replyFallback"); },
  } as never, (_error, method) => { failures.push(method); });
  assert.deepEqual(calls, ["reply", "edit", "followUp", "editFail", "fallback", "replyFallback"]);
  assert.deepEqual(failures, ["reply"]);
});

test("interaction errors stop after Discord reports an unknown interaction", async () => {
  const calls: string[] = [];
  const failures: string[] = [];
  const unknownInteraction = Object.assign(new Error("Unknown interaction"), { code: 10062 });
  await respondToInteractionError({
    replied: false,
    deferred: false,
    reply: async () => { calls.push("reply"); throw unknownInteraction; },
    followUp: async () => { calls.push("followUp"); },
  } as never, (_error, method) => { failures.push(method); });
  await respondToInteractionError({
    replied: false,
    deferred: true,
    editReply: async () => { calls.push("edit"); throw unknownInteraction; },
    followUp: async () => { calls.push("followUp"); },
  } as never, (_error, method) => { failures.push(method); });
  assert.deepEqual(calls, ["reply", "edit"]);
  assert.deepEqual(failures, ["reply", "editReply"]);
});

test("runtime shutdown stops timers, watcher, VC sweep, and Discord client", async () => {
  const calls: string[] = [];
  const shutdown = createRuntimeShutdown({
    presenceTimer: { marker: "presence" } as unknown as NodeJS.Timeout,
    reminderTimer: { marker: "reminder" } as unknown as NodeJS.Timeout,
    gameDealWatcher: { stop: async () => { calls.push("deals"); } },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
    lolWatcher: { stop: async () => { calls.push("lol"); } },
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });
  await shutdown();
  assert.deepEqual(calls, ["presence", "reminder", "deals", "lol", "vc", "client"]);
});

test("runtime shutdown awaits async reminder scheduler stop before destroying Discord client", async () => {
  const calls: string[] = [];
  const shutdown = createRuntimeShutdown({
    reminderTimer: {
      stop: async () => {
        calls.push("reminder:start");
        await new Promise((resolve) => setTimeout(resolve, 15));
        calls.push("reminder:done");
      },
    },
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });
  await shutdown();
  assert.deepEqual(calls, ["reminder:start", "reminder:done", "vc", "client"]);
});

test("runtime shutdown stops the health monitor before destroying the Discord client", async () => {
  const calls: string[] = [];
  const shutdown = createRuntimeShutdown({
    healthMonitor: { stop: () => { calls.push("health"); } },
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });

  await shutdown();
  assert.deepEqual(calls, ["health", "vc", "client"]);
});

test("runtime shutdown stops the uptime controller before destroying the Discord client", async () => {
  const calls: string[] = [];
  const shutdown = createRuntimeShutdown({
    uptimeController: { getUptimeSeconds: () => 0, stop: async () => { calls.push("uptime"); } },
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });

  await shutdown();
  assert.deepEqual(calls, ["uptime", "vc", "client"]);
});

test("runtime shutdown stops resources registered after clientReady", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });

  await lifecycle.setClientReadyResources({
    presenceTimer: { marker: "presence" } as unknown as NodeJS.Timeout,
    reminderTimer: { marker: "reminder" } as unknown as NodeJS.Timeout,
    gameDealWatcher: { stop: async () => { calls.push("deals"); } },
    lolWatcher: { stop: async () => { calls.push("lol"); } },
  });

  await lifecycle.shutdown();
  assert.deepEqual(calls, ["presence", "reminder", "deals", "lol", "vc", "client"]);
});

// AI モデルの定期確認は、Bot の終了時に1回だけ止める
test("shutdown stops the model tracker watcher once", async () => {
  let stopCount = 0;
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
  });
  await lifecycle.setClientReadyResources({
    modelTrackerWatcher: {
      stop: async () => {
        stopCount += 1;
      },
    },
  });

  await lifecycle.shutdown();
  await lifecycle.shutdown();
  assert.equal(stopCount, 1);
});

test("runtime shutdown attempts every resource when a watcher stop fails", async () => {
  const calls: string[] = [];
  const shutdown = createRuntimeShutdown({
    presenceTimer: { marker: "presence" } as unknown as NodeJS.Timeout,
    clearInterval: () => { calls.push("presence"); },
    lolWatcher: { stop: async () => { calls.push("lol"); throw new Error("lol stop failed"); } },
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });

  await assert.rejects(shutdown(), /lol stop failed/);
  assert.deepEqual(calls, ["presence", "lol", "vc", "client"]);
});

test("resources registered after shutdown are stopped instead of being retained", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });

  await lifecycle.shutdown();
  await lifecycle.setClientReadyResources({
    presenceTimer: { marker: "presence" } as unknown as NodeJS.Timeout,
    lolWatcher: { stop: async () => { calls.push("lol"); } },
  });

  assert.deepEqual(calls, ["vc", "client", "presence", "lol"]);
});

test("lifecycle clears deferred command synchronization timer during shutdown", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
    setTimeout: () => ({ marker: "sync" } as unknown as NodeJS.Timeout),
    clearTimeout: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });

  lifecycle.scheduleTimeout(() => { calls.push("callback"); }, 100);
  await lifecycle.shutdown();

  assert.equal(lifecycle.isClosed(), true);
  assert.deepEqual(calls, ["sync", "vc", "client"]);
});

test("runtime lifecycle runs moderation flow cleanup before destroying the Discord client", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
    shutdownModerationFlows: () => { calls.push("flows"); },
  });

  await lifecycle.shutdown();

  assert.deepEqual(calls, ["flows", "vc", "client"]);
});

test("closed lifecycle prevents clientReady background services from starting", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
  });
  await lifecycle.shutdown();

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => { calls.push("presence"); return {} as NodeJS.Timeout; },
    startReminder: () => { calls.push("reminder"); return {} as NodeJS.Timeout; },
    startGameDeal: () => { calls.push("deals"); return { stop: async () => undefined }; },
    startLolWatcher: async () => { calls.push("lol"); return null; },
    startYouTubeWatcher: () => { calls.push("youtube"); return null; },
    logError: () => undefined,
  });

  assert.equal(started, false);
  assert.deepEqual(calls, []);
});

test("clientReady background services start uptime before Presence and stop it with the lifecycle", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
  });
  const uptimeController = {
    getUptimeSeconds: () => 12,
    stop: async () => { calls.push("uptime:stop"); },
  };

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startUptime: async () => { calls.push("uptime:start"); return uptimeController; },
    startPresence: (getUptimeSeconds) => {
      assert.equal(getUptimeSeconds?.(), 12);
      calls.push("presence");
      return {} as NodeJS.Timeout;
    },
    startReminder: () => ({} as NodeJS.Timeout),
    startGameDeal: () => ({ stop: async () => undefined }),
    startLolWatcher: async () => null,
    startYouTubeWatcher: () => null,
    logError: () => undefined,
  });

  assert.equal(started, true);
  assert.deepEqual(calls, ["uptime:start", "presence"]);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["uptime:start", "presence", "uptime:stop"]);
});

test("Lol watcher startup failure is logged with the service name and other services keep running", async () => {
  const calls: string[] = [];
  const errors: unknown[] = [];
  const messages: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as unknown as NodeJS.Timeout),
    startReminder: () => ({ marker: "reminder" } as unknown as NodeJS.Timeout),
    startGameDeal: () => ({ stop: async () => { calls.push("deals"); } }),
    startLolWatcher: async () => { throw new Error("Lol startup failed"); },
    startYouTubeWatcher: () => ({ stop: () => { calls.push("youtube"); } }),
    logError: (error, message) => { errors.push(error); messages.push(message); },
  });

  assert.equal(started, false);
  assert.equal(errors.length, 1);
  assert.match(messages[0], /lolWatcher/);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["presence", "reminder", "deals", "youtube"]);
});

test("uptime startup failure still starts presence without an uptime source", async () => {
  const calls: string[] = [];
  const messages: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
  });
  let receivedGetUptimeSeconds: (() => number) | undefined = () => 1;

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startUptime: async () => { throw new Error("database unavailable"); },
    startPresence: (getUptimeSeconds) => {
      receivedGetUptimeSeconds = getUptimeSeconds;
      calls.push("presence");
      return {} as NodeJS.Timeout;
    },
    startReminder: () => ({} as NodeJS.Timeout),
    startGameDeal: () => ({ stop: async () => undefined }),
    startLolWatcher: async () => null,
    startYouTubeWatcher: () => null,
    logError: (_error, message) => { messages.push(message); },
  });

  assert.equal(started, false);
  assert.equal(receivedGetUptimeSeconds, undefined);
  assert.deepEqual(calls, ["presence"]);
  assert.match(messages[0], /uptime/);
});

test("Japanese runtime startup failure shuts down the lifecycle before propagating", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });

  await assert.rejects(
    () => initializeJapaneseRuntime({
      lifecycle,
      initTokenizer: async () => { throw new Error("kuromoji unavailable"); },
      logError: () => undefined,
    }),
    /kuromoji unavailable/,
  );
  assert.deepEqual(calls, ["vc", "client"]);
  assert.equal(lifecycle.isClosed(), true);
});

test("Japanese runtime only initializes the tokenizer at startup", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { throw new Error("lifecycle must stay open"); } },
    client: { destroy: () => { throw new Error("lifecycle must stay open"); } },
  });

  await initializeJapaneseRuntime({
    lifecycle,
    initTokenizer: async () => { calls.push("tokenizer"); },
    logError: () => { calls.push("error"); },
  });

  assert.deepEqual(calls, ["tokenizer"]);
  assert.equal(lifecycle.isClosed(), false);
});

test("Japanese runtime does not start tokenizer when shutdown has already closed the lifecycle", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });
  await lifecycle.shutdown();

  await initializeJapaneseRuntime({
    lifecycle,
    initTokenizer: async () => { calls.push("tokenizer"); },
    logError: () => { calls.push("error"); },
  });

  assert.deepEqual(calls, ["vc", "client"]);
});

test("YouTube cache maintenance starts in debug and production when either preview path is enabled", async () => {
  assert.equal(shouldStartYouTubeVideoCacheMaintenance({
    BOT_PROFILE: "production", YOUTUBE_PREVIEW_ENABLED: true, ADHD_WATCHER_ENABLED: false,
  } as never), true);
  assert.equal(shouldStartYouTubeVideoCacheMaintenance({
    BOT_PROFILE: "production", YOUTUBE_PREVIEW_ENABLED: false, ADHD_WATCHER_ENABLED: true,
  } as never), true);
  assert.equal(shouldStartYouTubeVideoCacheMaintenance({
    BOT_PROFILE: "production", YOUTUBE_PREVIEW_ENABLED: false, ADHD_WATCHER_ENABLED: false,
  } as never), false);
  assert.equal(shouldStartYouTubeVideoCacheMaintenance({
    BOT_PROFILE: "debug", YOUTUBE_PREVIEW_ENABLED: true, ADHD_WATCHER_ENABLED: true,
  } as never), true);
  assert.equal(shouldStartYouTubeVideoCacheMaintenance({
    BOT_PROFILE: "debug", YOUTUBE_PREVIEW_ENABLED: false, ADHD_WATCHER_ENABLED: false,
  } as never), false);
});

test("cache maintenance starts before the watcher and lifecycle shutdown stops it", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => { calls.push("vc"); } },
    client: { destroy: () => { calls.push("client"); } },
  });
  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => ({ marker: "reminder" } as never),
    startGameDeal: () => ({ stop: async () => { calls.push("deals"); } }),
    startYouTubeVideoCacheMaintenance: async () => {
      calls.push("maintenance:start");
      return { stop: () => { calls.push("maintenance:stop"); } };
    },
    startLolWatcher: async () => { calls.push("lol"); return null; },
    startYouTubeWatcher: () => { calls.push("youtube"); return { stop: () => { calls.push("youtube:stop"); } }; },
    logError: () => undefined,
  });
  assert.equal(started, true);
  assert.deepEqual(calls.slice(0, 3), ["maintenance:start", "lol", "youtube"]);
  await lifecycle.shutdown();
  assert.equal(calls.includes("maintenance:stop"), true);
});

test("cache maintenance startup failure does not stop later services or clear earlier ones", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });
  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => ({ marker: "reminder" } as never),
    startGameDeal: () => ({ stop: async () => { calls.push("deals"); } }),
    startYouTubeVideoCacheMaintenance: async () => { throw new Error("cleanup unavailable"); },
    startLolWatcher: async () => {
      calls.push("lol");
      return { stop: async () => { calls.push("lol:stop"); } };
    },
    startYouTubeWatcher: () => null,
    logError: () => undefined,
  });
  assert.equal(started, false);
  assert.deepEqual(calls, ["lol"]);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["lol", "presence", "reminder", "deals", "lol:stop"]);
});

test("failing reminder startup still starts and registers the services after it", async () => {
  const calls: string[] = [];
  const messages: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });
  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => { throw new Error("reminder failed"); },
    startGameDeal: () => ({ stop: async () => { calls.push("deals"); } }),
    startLolWatcher: async () => null,
    startYouTubeWatcher: () => null,
    logError: (_error, message) => { messages.push(message); },
  });
  assert.equal(started, false);
  assert.match(messages[0], /reminder/);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["presence", "deals"]);
});

test("YouTube watcher startup failure keeps lolWatcher and earlier timers running", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });
  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => ({ marker: "reminder" } as never),
    startGameDeal: () => ({ stop: async () => { calls.push("deals"); } }),
    startLolWatcher: async () => ({ stop: async () => { calls.push("lol"); } }),
    startYouTubeWatcher: () => { throw new Error("youtube failed"); },
    logError: () => undefined,
  });
  assert.equal(started, false);
  assert.deepEqual(calls, []);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["presence", "reminder", "deals", "lol"]);
});

test("clientReady background services start nothing further once the lifecycle closes mid-startup", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });
  let shutdownDuringStartup: Promise<void> | undefined;

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => {
      shutdownDuringStartup = lifecycle.shutdown();
      return { marker: "reminder" } as never;
    },
    startGameDeal: () => { calls.push("deals"); return { stop: async () => undefined }; },
    startLolWatcher: async () => { calls.push("lol"); return null; },
    startYouTubeWatcher: () => { calls.push("youtube"); return null; },
    logError: () => undefined,
  });

  assert.equal(started, false);
  await shutdownDuringStartup;
  assert.equal(calls.includes("deals"), false);
  assert.equal(calls.includes("lol"), false);
  assert.equal(calls.includes("youtube"), false);
  assert.equal(calls.includes("presence"), true);
  assert.equal(calls.includes("reminder"), true);
});

test("a service started during shutdown is stopped and released instead of retained", async () => {
  const calls: string[] = [];
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
    clearInterval: (timer) => { calls.push((timer as unknown as { marker: string }).marker); },
  });

  const started = await startClientReadyBackgroundServices({
    lifecycle,
    startPresence: () => ({ marker: "presence" } as never),
    startReminder: () => ({ marker: "reminder" } as never),
    startGameDeal: () => ({ stop: async () => undefined }),
    startLolWatcher: async () => {
      await lifecycle.shutdown();
      return { stop: async () => { calls.push("lol:stop"); } };
    },
    startYouTubeWatcher: () => { calls.push("youtube"); return null; },
    logError: () => undefined,
  });

  assert.equal(started, false);
  assert.equal(calls.includes("presence"), true);
  assert.equal(calls.includes("reminder"), true);
  assert.equal(calls.includes("lol:stop"), true);
  assert.equal(calls.includes("youtube"), false);
});

test("runtime shutdown awaits feature module stop before stopping vcTemp and the Discord client", async () => {
  const calls: string[] = [];
  type TestClient = EventEmitter & {
    user: { id: string } | null;
    isReady(): boolean;
    destroy(): void;
  };
  const client: TestClient = Object.assign(new EventEmitter(), {
    user: { id: "bot-1" },
    isReady: () => false,
    destroy: () => {
      calls.push("client:destroy");
    },
  });
  const config: BotContext["config"] = {
    ...loadConfig({
      BOT_PROFILE: "production",
      DISCORD_TOKEN: "token",
      DISCORD_CLIENT_ID: "client",
      GUILD_ID: "guild-1",
      OWNER_ID: "owner",
      ADMIN_ROLE_ID: "admin",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
    }),
    SENRYU_ENABLED: false,
    COLD_LAUGH_STORE_PATH: join(tmpdir(), `register-runtime-${process.pid}-${Date.now()}.json`),
  };
  const mainPgPool: { query(sql: string): Promise<{ rows: unknown[] }> } = {
    query: async () => ({ rows: [] }),
  };
  const log = {
    debug(_fields: Record<string, unknown>, _message?: string) {},
    info(_fields: Record<string, unknown>, _message?: string) {},
    warn(_fields: Record<string, unknown>, _message?: string) {},
    error(_fields: Record<string, unknown>, _message?: string) {},
  };
  const context = {
    client,
    config,
    mainPgPool,
    log,
    vcTemp: {
      stopSweep: () => {
        calls.push("vc:stop");
      },
    },
    features: {
      async stop() {
        calls.push("features:stop:start");
        await new Promise((resolve) => setTimeout(resolve, 0));
        calls.push("features:stop:done");
      },
    },
  };
  const ctx = context as BotContext;
  const handle = await registerRuntimeHandlers(ctx, {
    destroyClient: () => {
      calls.push("client:destroy");
    },
  });

  await handle.shutdown();

  assert.deepEqual(calls, [
    "features:stop:start",
    "features:stop:done",
    "vc:stop",
    "client:destroy",
  ]);
});
