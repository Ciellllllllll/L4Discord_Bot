import type { BotContext } from "./context.js";
import type { GameDealWatcherController } from "../features/gameDeals/gameDealWatcher.js";
import type { JapaneseWorkerController } from "../features/japaneseAnalysis/japaneseWorkerProcess.js";
import type { ModelTrackerWatcherController } from "../features/modelTracker/modelTrackerWatcher.js";
import type { YouTubeVideoCacheMaintenanceController } from "../features/youtube/youtubeVideoCacheMaintenance.js";
import { type RuntimeUptimeController } from "./runtimeUptime.js";
import type { SteamExchangeRateUpdaterController } from "../features/steam/steamExchangeRateUpdater.js";
import type { createRuntimeResourceLifecycle } from "./runtimeLifecycle.js";

// clientReady 後のバックグラウンドサービス起動。

type StoppableReminderHandle = NodeJS.Timeout | { stop(): void | Promise<void> };

export function shouldStartYouTubeVideoCacheMaintenance(config: Pick<BotContext["config"], "BOT_PROFILE" | "YOUTUBE_PREVIEW_ENABLED" | "ADHD_WATCHER_ENABLED">): boolean {
  return config.YOUTUBE_PREVIEW_ENABLED || config.ADHD_WATCHER_ENABLED;
}

export function startPreviewStateCleanup(options: {
  deleteCommon(): Promise<unknown>;
  deleteLegacy(): Promise<unknown>;
  /** 起動時は全件 (full=true)、毎時は未完了だけ (full=false) を確認する。 */
  reconcileExpansions?(full: boolean): Promise<unknown>;
  logWarning(error: unknown, message: string): void;
  setInterval?: (callback: () => void, delay: number) => NodeJS.Timeout;
}): NodeJS.Timeout {
  const run = (full: boolean) => {
    void options.deleteCommon().catch((error) => options.logWarning(error, "preview translation state cleanup failed"));
    void options.deleteLegacy().catch((error) => options.logWarning(error, "vxtwitter preview state cleanup failed"));
    void options.reconcileExpansions?.(full).catch((error) => options.logWarning(error, "link expansion reconciliation failed"));
  };
  run(true);
  return (options.setInterval ?? setInterval)(() => run(false), 60 * 60 * 1_000);
}

// 1つのサービスの起動失敗をサービス名付きで記録し、他のサービスの起動は続ける。
async function startBackgroundService(
  name: string,
  start: () => void | Promise<void>,
  logError: (error: unknown, message: string) => void,
): Promise<boolean> {
  try {
    await start();
    return true;
  } catch (error) {
    logError(error, `background service startup failed: ${name}`);
    return false;
  }
}

export async function startClientReadyBackgroundServices(options: {
  lifecycle: ReturnType<typeof createRuntimeResourceLifecycle>;
  startUptime?(): Promise<RuntimeUptimeController>;
  startPresence(getUptimeSeconds?: () => number): NodeJS.Timeout;
  startReminder(): StoppableReminderHandle;
  startVxTwitterPreviewCleanup?(): NodeJS.Timeout;
  startGameDeal(): GameDealWatcherController;
  startSteamExchangeRateUpdater?(): SteamExchangeRateUpdaterController;
  startYouTubeVideoCacheMaintenance?(): Promise<YouTubeVideoCacheMaintenanceController>;
  startLolWatcher(): Promise<{ stop(): void | Promise<void> } | null>;
  startYouTubeWatcher(): { stop(): void | Promise<void> } | null;
  startModelTracker?(): ModelTrackerWatcherController;
  logError(error: unknown, message: string): void;
}): Promise<boolean> {
  if (options.lifecycle.isClosed()) return false;
  let uptimeController: RuntimeUptimeController | undefined;
  const startedServices: boolean[] = [];

  startedServices.push(await startBackgroundService("uptime", async () => {
    const controller = await options.startUptime?.();
    if (!controller) return;
    await options.lifecycle.setClientReadyResources({ uptimeController: controller });
    uptimeController = controller;
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("presence", async () => {
    const presenceTimer = options.startPresence(uptimeController?.getUptimeSeconds);
    await options.lifecycle.setClientReadyResources({ presenceTimer });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("reminder", async () => {
    const reminderTimer = options.startReminder();
    await options.lifecycle.setClientReadyResources({ reminderTimer });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("vxTwitterPreviewCleanup", async () => {
    const vxTwitterPreviewCleanupTimer = options.startVxTwitterPreviewCleanup?.();
    if (!vxTwitterPreviewCleanupTimer) return;
    await options.lifecycle.setClientReadyResources({ vxTwitterPreviewCleanupTimer });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("gameDealWatcher", async () => {
    const gameDealWatcher = options.startGameDeal();
    await options.lifecycle.setClientReadyResources({ gameDealWatcher });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("steamExchangeRateUpdater", async () => {
    const steamExchangeRateUpdater = options.startSteamExchangeRateUpdater?.() ?? null;
    await options.lifecycle.setClientReadyResources({ steamExchangeRateUpdater });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("youtubeVideoCacheMaintenance", async () => {
    const youtubeVideoCacheMaintenance = await options.startYouTubeVideoCacheMaintenance?.();
    await options.lifecycle.setClientReadyResources({
      youtubeVideoCacheMaintenance: youtubeVideoCacheMaintenance ?? null,
    });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("lolWatcher", async () => {
    const lolWatcher = await options.startLolWatcher();
    await options.lifecycle.setClientReadyResources({ lolWatcher });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("youtubeWatcher", async () => {
    const youtubeWatcher = options.startYouTubeWatcher();
    await options.lifecycle.setClientReadyResources({ youtubeWatcher });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  startedServices.push(await startBackgroundService("modelTrackerWatcher", async () => {
    const modelTrackerWatcher = options.startModelTracker?.() ?? null;
    await options.lifecycle.setClientReadyResources({ modelTrackerWatcher });
  }, options.logError));
  if (options.lifecycle.isClosed()) return false;

  return startedServices.every((started) => started);
}

/**
 * 登録中に形態素解析器の起動が失敗した場合、既に登録済みのlistener資源を残さない。
 * workerの起動失敗はログへ記録し、workerなしで起動を続ける。
 * lifecycle.shutdown の失敗は元の起動失敗を隠さずログへ記録する。
 */
export async function initializeJapaneseRuntime(options: {
  lifecycle: ReturnType<typeof createRuntimeResourceLifecycle>;
  initTokenizer(): Promise<void>;
  startWorker(): Promise<JapaneseWorkerController | null>;
  logError(error: unknown, message: string): void;
}): Promise<void> {
  if (options.lifecycle.isClosed()) return;

  try {
    await options.initTokenizer();
  } catch (error) {
    await options.lifecycle.shutdown().catch((cleanupError) => {
      options.logError(cleanupError, "runtime lifecycle shutdown after Japanese runtime startup failure failed");
    });
    throw error;
  }
  // 形態素解析器の読み込み中に停止が始まった場合は、worker を起動しない。
  if (options.lifecycle.isClosed()) return;

  try {
    const worker = await options.startWorker();
    await options.lifecycle.setJapaneseWorker(worker);
  } catch (error) {
    options.logError(error, "japanese worker startup failed; continuing without managed worker");
  }
}
