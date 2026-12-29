import type { BotContext } from "./context.js";
import {
  createRuntimeResourceLifecycle,
  shutdownModerationFlowRuntimes,
  startFeatureCleanupTimers,
  stopFeatureTimers,
  type RuntimeHandlerHandle,
} from "./runtimeLifecycle.js";
import { stopAiHistoryAdminPanelUpdates } from "../features/ai/aiHistoryAdminPanelCoalescer.js";
import { createLinkPreviewRuntime } from "./linkPreviewRuntime.js";
import { registerClientReadyHandler } from "./clientReadyHandler.js";
import { registerClientEventHandlers } from "./clientEventHandlers.js";
import { startHealthMonitor } from "./healthMonitor.js";

export type { RuntimeHandlerHandle } from "./runtimeLifecycle.js";
export {
  createRuntimeShutdown,
  createRuntimeResourceLifecycle,
  shutdownModerationFlowRuntimes,
} from "./runtimeLifecycle.js";
export {
  shouldStartYouTubeVideoCacheMaintenance,
  startPreviewStateCleanup,
  startClientReadyBackgroundServices,
  initializeJapaneseRuntime,
} from "./clientReadyServices.js";
export { respondToInteractionError } from "./interactionErrors.js";

// 起動時のハンドラ登録。

export async function registerRuntimeHandlers(
  ctx: BotContext,
  options?: {
    destroyClient?: () => void | Promise<void>;
    registerShutdown?: (cleanup: () => void | Promise<void>) => boolean | void;
  },
): Promise<RuntimeHandlerHandle> {
  const { log, client } = ctx;
  // リンクプレビュー関連オブジェクトの生成は linkPreviewRuntime モジュール (bot 側) で行う。
  // 生成の順番と、メッセージ処理の順番・条件は utilitiesMessage にあったときと同じ。
  const utilitiesBundle = createLinkPreviewRuntime(ctx);
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: ctx.vcTemp,
    client: options?.destroyClient ? { destroy: options.destroyClient } : client,
    shutdownModerationFlows: async () => {
      stopAiHistoryAdminPanelUpdates(ctx);
      stopFeatureTimers();
      await ctx.features.stop();
      await utilitiesBundle.coldLaugh.flushColdLaughCounts();
      await utilitiesBundle.expansions.stop();
      await shutdownModerationFlowRuntimes();
    },
  });

  let settleRegistration!: () => void;
  const registrationSettled = new Promise<void>((resolve) => { settleRegistration = resolve; });
  const shutdownRegisteredResources = async (): Promise<void> => {
    const shutdown = lifecycle.shutdown();
    // 登録中の初期化処理などが終わって lifecycle に登録された資源も止まるまで待つ。
    await registrationSettled;
    await shutdown;
  };
  const shutdownAccepted = options?.registerShutdown?.(shutdownRegisteredResources);
  try {
    if (shutdownAccepted === false) {
      throw new Error("runtime handler registration stopped because shutdown started");
    }
    registerClientReadyHandler(ctx, lifecycle, utilitiesBundle);
    const eventHandle = await registerClientEventHandlers(ctx, lifecycle, utilitiesBundle);
    if (!lifecycle.isClosed()) {
      startFeatureCleanupTimers();
      const healthMonitor = startHealthMonitor({ client, pool: ctx.mainPgPool, log });
      await lifecycle.setClientReadyResources({ healthMonitor });
    }

    log.debug(
      {
        events: [
          "interactionCreate",
          "messageCreate",
          "messageUpdate",
          "messageDelete",
          "messageDeleteBulk",
          "messageReactionAdd",
          "voiceStateUpdate",
          "guildBanAdd",
          "guildMemberUpdate",
          "guildMemberRemove",
        ],
      },
      "discord client event listeners registered",
    );

    return eventHandle;
  } finally {
    settleRegistration();
  }
}
