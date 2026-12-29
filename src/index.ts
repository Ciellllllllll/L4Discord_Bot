import { execSync } from "node:child_process";

if (process.platform === "win32") {
  try {
    execSync("cmd /c chcp 65001>nul", { stdio: "ignore", windowsHide: true });
  } catch {}
}

import { PostgresVcRankingRepository } from "./adapters/legacyDb/postgresVcRankingRepository.js";
import { botLinkAppealToDetecterIncident } from "./bot/appealDetecterWiring.js";
import { botCancelPendingModmailReplies } from "./bot/appealModmailWiring.js";
import { createYouTubeWatcherPreviewTranslator } from "./bot/youtubeWatcherTranslationWiring.js";
import { botTicketUsageQueries } from "./bot/ticketUsageWiring.js";
import { botWrappedLegacyQueries } from "./bot/wrappedLegacyWiring.js";
import { CLIENT_INTENT_NAMES, createDiscordClient } from "./bot/createClient.js";
import type { BotContext, BotContextDeps } from "./bot/context.js";
import { createDatabaseRuntime, type DatabaseRuntime } from "./bot/databaseRuntime.js";
import { FEATURE_MODULES } from "./bot/features.js";
import { buildSlashCommands } from "./commands/buildSlashCommands.js";
import { registerRuntimeHandlers, type RuntimeHandlerHandle } from "./bot/registerRuntimeHandlers.js";
import { initializeRuntimeHandlersWithCleanup } from "./bot/registerWithCleanup.js";
import { loginWithCleanup } from "./bot/loginWithCleanup.js";
import { createShutdownController, installShutdownSignalHandlers } from "./bot/shutdownWithCleanup.js";
import { deleteExpiredSessionsOnStartup } from "./bot/startupSessionCleanup.js";
import { loadConfig } from "./core/config.js";
import { createLogger } from "./core/logger.js";
import { createFeatureRegistry } from "./core/featureRegistry.js";
import { getReleaseBundleForLog } from "./core/releaseVersions.js";
import { copyAutomodFromGuildSettingsIfMissing } from "./features/moderation/copyAutomodFromGuildSettings.js";
import { importUserPromptFiles } from "./features/ai/userPromptStore.js";
import { bindPostgresSenryuRepository } from "./features/senryu/senryuMessageHandler.js";
import { VcTemporaryChannelManager } from "./features/vc/vcTemporaryChannelManager.js";
import { createPostgresVcTempPersistence } from "./features/vc/vcTempPersistence.js";
import { setMediaWorkerBaseUrl } from "./features/youtube/mediaWorkerClient.js";
import { setYouTubeMediaLogger } from "./features/youtube/youtubeVideoMedia.js";

let mainStarted = false;

async function main(): Promise<void> {
  if (mainStarted) {
    console.error("main() は既に起動済みです。二重起動を無視します。");
    return;
  }
  mainStarted = true;

  const config = loadConfig();
  const log = createLogger(config);
  const shutdownController = createShutdownController({
    warn: (error, message) => log.warn({ err: error }, message),
  });
  // 資源を確保し始める前から停止シグナルを受け取り、確保済みの分だけを解放する。
  installShutdownSignalHandlers({
    shutdown: () => shutdownController.shutdown(),
    exit: (code) => process.exit(code),
    log: {
      info: (message) => log.info(message),
      error: (error, message) => log.error({ err: error }, message),
    },
  });
  // YouTube の動画取得の失敗原因を Bot のログに残し、media-worker の接続先を設定する。
  setMediaWorkerBaseUrl(config.MEDIA_WORKER_URL);
  setYouTubeMediaLogger(log);
  process.on("unhandledRejection", (reason) => {
    log.error({ err: reason }, "unhandled promise rejection");
  });
  process.on("uncaughtException", (err) => {
    log.fatal({ err }, "uncaught exception; exiting");
    process.exit(1);
  });
  log.debug(
    {
      botProfile: config.BOT_PROFILE,
      effectiveBotVersion: config.BOT_VERSION,
      guildId: config.GUILD_ID,
      messageAttachmentFilesDir: config.MESSAGE_ATTACHMENT_FILES_DIR,
      messageAttachmentArchiveEnabled: config.MESSAGE_ATTACHMENT_ARCHIVE_ENABLED,
      gameDealChannelId: config.GAME_DEAL_CHANNEL_ID ?? null,
      gameDealNotifyRoleId: config.GAME_DEAL_NOTIFY_ROLE_ID ?? null,
      vcRankingTimeZone: config.VC_TIME_RANKING_TIMEZONE,
      release: getReleaseBundleForLog(),
    },
    "config loaded (BOT_VERSION = code default or env override; release bundle from TypeScript)",
  );
  log.info("Configuration loaded successfully.");

  let cleanupDatabase: () => Promise<void> = () => Promise.resolve();
  let runtime: DatabaseRuntime;
  try {
    runtime = await createDatabaseRuntime(config, log, {
      registerShutdown: (cleanup) => {
        cleanupDatabase = async () => { await cleanup(); };
        return shutdownController.register(cleanup);
      },
    });
  } catch (err) {
    if (shutdownController.isShuttingDown()) return;
    throw err;
  }
  if (shutdownController.isShuttingDown()) return;
  const {
    db, ticketDb, aiHistoryDb, automodDb, messageLogPgPool, mainPgPool,
    vcTimePgPool, messageAttachmentPgPool, aiRouter,
  } = runtime;

  const client = createDiscordClient();
  let clientDestroyPromise: Promise<void> | undefined;
  const destroyClient = (): Promise<void> => clientDestroyPromise ??= Promise.resolve(client.destroy());
  // ハンドラーのライフサイクルより先に作られるため、単独でも解放できるようにする。
  shutdownController.register(destroyClient);
  log.debug({ intents: CLIENT_INTENT_NAMES }, "discord client created");
  log.info("Discord client created successfully.");
  const vcTemp = new VcTemporaryChannelManager(
    log,
    client,
    config,
    createPostgresVcTempPersistence(vcTimePgPool),
  );
  bindPostgresSenryuRepository(mainPgPool);

  const ctxDeps: BotContextDeps = {
    config,
    db,
    ticketDb,
    messageLogPgPool,
    messageAttachmentPgPool,
    vcTimePgPool,
    aiHistoryDb,
    automodDb,
    log,
    client,
    aiRouter,
    mainPgPool,
    vcRanking: new PostgresVcRankingRepository(vcTimePgPool, config.VC_TIME_RANKING_TIMEZONE),
    vcTemp,
    cancelPendingModmailReplies: botCancelPendingModmailReplies,
    linkAppealToDetecterIncident: botLinkAppealToDetecterIncident,
    translateYouTubeWatcherPreview: createYouTubeWatcherPreviewTranslator({ config, log, aiRouter }),
    ticketUsageQueries: botTicketUsageQueries,
    wrappedLegacyQueries: botWrappedLegacyQueries,
  };
  const features = createFeatureRegistry(FEATURE_MODULES, ctxDeps);
  const ctx: BotContext = { ...ctxDeps, features };
  // モジュールのコマンドが旧定義と重複していないか、Discord へログインする前に両プロファイルで確認する。
  for (const profile of ["production", "debug"] as const) {
    buildSlashCommands(profile, features.getSlashCommandDefinitions(profile));
  }
  log.debug("repositories: PostgreSQL schemas selected for tickets, message log, attachments, VC, AI history, automoderation, reminders");

  try {
    await copyAutomodFromGuildSettingsIfMissing(ctx, config.GUILD_ID);
  } catch (e) {
    if (shutdownController.isShuttingDown()) return;
    log.warn({ err: e }, "automod migration from guild_settings skipped or failed");
  }
  if (shutdownController.isShuttingDown()) return;
  try {
    await importUserPromptFiles({
      db,
      userPromptDir: config.USER_PROMPT_DIR,
      warn: (meta, message) => log.warn(meta, message),
    });
  } catch (e) {
    if (shutdownController.isShuttingDown()) return;
    log.warn({ err: e }, "user prompt import skipped or failed");
  }
  if (shutdownController.isShuttingDown()) return;
  // 停止が始まっていたら掃除を始めない。途中で停止した場合も、DB の解放は
  // 実行中の問い合わせが終わってから pool.end() で閉じる。
  await deleteExpiredSessionsOnStartup(db, log);
  if (shutdownController.isShuttingDown()) return;

  let runtimeHandlers: RuntimeHandlerHandle;
  try {
    runtimeHandlers = await initializeRuntimeHandlersWithCleanup({
      registerHandlers: () => registerRuntimeHandlers(ctx, {
        destroyClient,
        registerShutdown: (cleanup) => shutdownController.register(cleanup),
      }),
      closeDatabase: () => cleanupDatabase(),
      destroyClient: () => destroyClient(),
      warn: (err, message) => log.warn({ err }, message),
    });
  } catch (err) {
    if (shutdownController.isShuttingDown()) return;
    throw err;
  }
  let runtimeHandlersShutdownPromise: Promise<void> | undefined;
  const shutdownRuntimeHandlers = (): Promise<void> =>
    runtimeHandlersShutdownPromise ??= Promise.resolve(runtimeHandlers.shutdown());
  // 登録の途中で停止が始まった場合に備え、登録完了後にもう一度登録する。
  // 停止中なら register がその場で eventHandle の解放（テレメトリの停止・フラッシュ）を実行する。
  shutdownController.register(shutdownRuntimeHandlers);
  if (shutdownController.isShuttingDown()) return;
  log.info("connecting to Discord (login)…");
  try {
    await loginWithCleanup({
      login: () => client.login(config.DISCORD_TOKEN),
      shutdownHandlers: shutdownRuntimeHandlers,
      closeDatabase: () => cleanupDatabase(),
      warn: (err, message) => log.warn({ err }, message),
    });
  } catch (err) {
    if (shutdownController.isShuttingDown()) return;
    if (err instanceof Error && (err as { code?: unknown }).code === "TokenInvalid") {
      throw new Error(
        "DISCORD_TOKEN was rejected by Discord. Regenerate the bot token in Discord Developer Portal > Bot > Reset Token, paste only the raw token into .env, then restart the bot.",
        { cause: err },
      );
    }
    throw err;
  }
  if (shutdownController.isShuttingDown()) return;
  log.info("discord login call returned (awaiting clientReady for full readiness)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
