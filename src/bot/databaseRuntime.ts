import { ensurePostgresLinkExpansionSchema } from "../features/linkPreviews/shared/linkExpansionRepository.js";
import { sql, type Kysely } from "kysely";
import type { Pool } from "pg";
import type pino from "pino";
import type { AppConfig } from "../core/config.js";
import {
  createPostgresAiHistoryKysely,
  createPostgresAutomoderationKysely,
  createPostgresMainKysely,
  createPostgresTicketKysely,
} from "../core/db/kysely.js";
import { migrateLegacyBooleanColumns } from "../core/db/legacyBooleanColumns.js";
import { LEGACY_FLAG_COLUMNS } from "../core/db/legacyFlagColumns.js";
import { createPgPool } from "../core/db/postgres.js";
import { dropPostgresUnusedEmptyTables, ensurePostgresMainSchema, migratePostgresDetecterIncidentsTimeoutIndex } from "../core/db/postgresMainSchema.js";
import { applyPostgresMigrations, type PostgresMigration } from "../core/db/postgresMigrations.js";
import type { AiHistoryDatabase, AutomoderationDatabase, Database, TicketDatabase } from "../core/db/types.js";
import { ensurePostgresRuntimeUptimeSchema } from "./runtimeUptime.js";
import { ensurePostgresAiHistorySchema } from "../features/ai/aiHistorySchema.js";
import { ensurePostgresAiUserPromptSchema } from "../features/ai/aiUserPromptSchema.js";
import { ensurePostgresAiProviderSchema, migratePostgresAiProviderGeminiSchema, migratePostgresAiProviderOpenRouterBudgetSchema, migratePostgresAiProviderOpenRouterSchema, PostgresAiProviderBudgetRepository, PostgresAiProviderSettingsRepository } from "../features/ai/postgresAiProviderRepository.js";
import { AiProviderRouter } from "../features/ai/aiProviderRouter.js";
import { ensurePostgresDetecterTimeoutRecordSchema, migratePostgresDetecterTimeoutBannedStatus, migratePostgresDetecterTimeoutNeedsRefresh } from "../features/detecter/detecterTimeoutRecordRepo.js";
import { dropPostgresSteamAppListTables, ensurePostgresGameDealSchema } from "../features/gameDeals/postgresGameDealRepository.js";
import { ensurePostgresLolWatcherSchema } from "../features/lolWatcher/lolWatcherRepository.js";
import { migratePostgresAnonymousSurveyFeedback } from "../features/anonymousSurvey/surveySchema.js";
import { migratePostgresGithubPreviewSupport, migratePostgresInstagramPreviewSupport, migratePostgresPreviewTranslationStates, migratePostgresSteamPreviewSupport, migratePostgresTikTokPreviewSupport, migratePostgresWebPreviewSupport } from "../features/linkPreviews/shared/previewStateRepository.js";
import { ensurePostgresPreviewSummarySchema } from "../features/linkPreviews/shared/previewSummaryRepository.js";
import {
  ensurePostgresSteamExchangeRateSchema,
} from "../features/steam/steamExchangeRateRepository.js";
import { prepareMessageAttachmentStorePostgres } from "../features/messageLog/messageAttachmentArchive.js";
import {
  ensurePostgresMessageLogsSchema,
  migratePostgresDropRedundantMessageLogIndexes,
} from "../features/messageLog/messageLogsSchema.js";
import {
  ensurePostgresAutomoderationSchema,
  ensurePostgresRaidSessionSchema,
} from "../features/moderation/automodSchema.js";
import { ensurePostgresPacchiSchema, migratePostgresPacchiBooleanColumns } from "../features/pacchi/pacchiSchema.js";
import { destroyReminderDb } from "../features/reminders/reminderDb.js";
import { ensurePostgresReminderSchema, migratePostgresReminderDueIndex } from "../features/reminders/reminderDbSchema.js";
import { ensurePostgresSenryuSchema } from "../features/senryu/senryuRepository.js";
import { ensurePostgresTicketDatabaseSchema, migratePostgresModmailThreadIndexes } from "../features/tickets/ticketDbSchema.js";
import { ensurePostgresVcTempSchema } from "../features/vc/vcTempPersistence.js";
import { ensurePostgresVcTimeSchema, migratePostgresVcTimeRankingIndex } from "../features/vc/vcTimeSchema.js";
import { ensurePostgresYouTubeWatcherSchema, migratePostgresYouTubeWatcherDurableMedia } from "../features/youtubeWatcher/youtubeWatcherRepository.js";
import { migratePostgresYouTubeVideoCacheReferences } from "../features/youtube/youtubeVideoCacheRepository.js";
import { ensurePostgresBokeruSchema } from "../features/bokeru/bokeruRepository.js";
import { ensurePostgresWrappedSchema } from "../features/wrapped/wrappedSchema.js";
import {
  ensurePostgresModelTrackerSchema,
  migratePostgresModelTrackerReleases,
} from "../features/modelTracker/modelTrackerRepository.js";

export type DatabaseRuntime = {
  db: Kysely<Database>;
  ticketDb: Kysely<TicketDatabase>;
  aiHistoryDb: Kysely<AiHistoryDatabase>;
  automodDb: Kysely<AutomoderationDatabase>;
  messageLogPgPool: Pool;
  mainPgPool: Pool;
  vcTimePgPool: Pool;
  messageAttachmentPgPool: Pool;
  aiRouter: AiProviderRouter;
};

export type DatabaseRuntimeCleanup = () => void | Promise<void>;

export type CreateDatabaseRuntimeOptions = {
  /** 停止時の解放処理を登録する。解放が始まっていれば false を返す。 */
  registerShutdown?: (cleanup: DatabaseRuntimeCleanup) => boolean | void;
};

const DATABASE_RUNTIME_STOPPED_MESSAGE = "database runtime initialization stopped because shutdown started";

/** Registers resources while initializing a database runtime and releases them if initialization fails or shutdown starts. */
export async function createDatabaseRuntimeWithCleanup<T>(
  create: (
    register: (cleanup: DatabaseRuntimeCleanup) => boolean,
    isStopping: () => boolean,
  ) => Promise<T>,
  registerShutdown?: (cleanup: DatabaseRuntimeCleanup) => boolean | void,
): Promise<T> {
  const cleanups: DatabaseRuntimeCleanup[] = [];
  const pendingCleanups = new Set<Promise<void>>();
  const cleanupErrors: unknown[] = [];
  const startup: { promise?: Promise<T> } = {};
  let stopping = false;
  let releasePromise: Promise<void> | undefined;

  const runCleanup = async (cleanup: DatabaseRuntimeCleanup): Promise<void> => {
    try {
      await cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };

  const release = (): Promise<void> => releasePromise ??= (async () => {
    stopping = true;
    // 確保の途中で停止した場合は、実行中の確保が終わってから解放する。
    // 先に資源を閉じると、確保中の処理と競合して解放漏れや二重解放になるため。
    if (startup.promise) {
      await startup.promise.catch(() => undefined);
    }
    while (cleanups.length > 0) {
      await runCleanup(cleanups.pop()!);
    }
    while (pendingCleanups.size > 0) {
      await Promise.all([...pendingCleanups]);
    }
    if (cleanupErrors.length > 0) throw cleanupErrors[0];
  })();

  const register = (cleanup: DatabaseRuntimeCleanup): boolean => {
    if (!stopping) {
      cleanups.push(cleanup);
      return true;
    }
    // 停止開始後に確保された資源も残さない。解放処理の完了を待てるよう記録する。
    const pending = runCleanup(cleanup);
    pendingCleanups.add(pending);
    void pending.then(() => { pendingCleanups.delete(pending); });
    return false;
  };

  const accepted = registerShutdown ? registerShutdown(release) : true;
  if (accepted === false) {
    await release();
    throw new Error(DATABASE_RUNTIME_STOPPED_MESSAGE);
  }

  startup.promise = create(register, () => stopping);
  try {
    const result = await startup.promise;
    if (stopping) {
      await release();
      throw new Error(DATABASE_RUNTIME_STOPPED_MESSAGE);
    }
    return result;
  } catch (error) {
    try {
      await release();
    } catch {
      (error as Error & { cleanupErrors?: unknown[] }).cleanupErrors = [...cleanupErrors];
    }
    throw error;
  }
}

async function pingPostgresKysely<T>(
  label: string,
  db: Kysely<T>,
  expectedSchema: string,
): Promise<void> {
  const result = await sql<{ schema: string | null }>`SELECT current_schema() AS schema`.execute(db);
  const actualSchema = result.rows[0]?.schema ?? null;
  if (actualSchema !== expectedSchema) throw new Error(`PostgreSQL ${label} search_path resolved to ${actualSchema ?? "<none>"}; expected ${expectedSchema}`);
  await sql`SELECT 1 AS ok`.execute(db);
}

async function migrateTemporarySchema(connectionString: string, schema: string, migrations: PostgresMigration[], log: pino.Logger): Promise<void> {
  const pool = await createPgPool(connectionString, schema, log);
  try { await applyPostgresMigrations(pool, migrations); } finally { await pool.end(); }
}

export async function createDatabaseRuntime(
  config: AppConfig,
  log: pino.Logger,
  options?: CreateDatabaseRuntimeOptions,
): Promise<DatabaseRuntime> {
  return createDatabaseRuntimeWithCleanup(
    (register, isStopping) => createDatabaseRuntimeUnsafe(config, log, register, isStopping),
    options?.registerShutdown,
  );
}

async function createDatabaseRuntimeUnsafe(
  config: AppConfig,
  log: pino.Logger,
  register: (cleanup: DatabaseRuntimeCleanup) => boolean,
  isStopping: () => boolean,
): Promise<DatabaseRuntime> {
  const keep = (cleanup: DatabaseRuntimeCleanup): void => {
    if (!register(cleanup)) {
      throw new Error(DATABASE_RUNTIME_STOPPED_MESSAGE);
    }
  };
  const throwIfStopping = (): void => {
    if (isStopping()) {
      throw new Error(DATABASE_RUNTIME_STOPPED_MESSAGE);
    }
  };

  const db = createPostgresMainKysely({ connectionString: config.DATABASE_URL, schema: config.POSTGRES_MAIN_SCHEMA, log });
  keep(() => db.destroy());
  const ticketDb = createPostgresTicketKysely({ connectionString: config.DATABASE_URL, schema: config.POSTGRES_TICKET_SCHEMA, log });
  keep(() => ticketDb.destroy());
  const aiHistoryDb = createPostgresAiHistoryKysely({ connectionString: config.DATABASE_URL, schema: config.POSTGRES_AI_HISTORY_SCHEMA, log });
  keep(() => aiHistoryDb.destroy());
  const automodDb = createPostgresAutomoderationKysely({ connectionString: config.DATABASE_URL, schema: config.POSTGRES_AUTOMOD_SCHEMA, log });
  keep(() => automodDb.destroy());

  const messageLogPgPool = await createPgPool(config.DATABASE_URL, config.POSTGRES_MESSAGE_LOG_SCHEMA, log);
  keep(() => messageLogPgPool.end());
  const mainPgPool = await createPgPool(config.DATABASE_URL, config.POSTGRES_MAIN_SCHEMA, log);
  keep(() => mainPgPool.end());
  const vcTimePgPool = await createPgPool(config.DATABASE_URL, config.POSTGRES_VC_TIME_SCHEMA, log);
  keep(() => vcTimePgPool.end());
  const messageAttachmentPgPool = await createPgPool(config.DATABASE_URL, config.POSTGRES_MESSAGE_ATTACHMENT_SCHEMA, log);
  keep(() => messageAttachmentPgPool.end());
  keep(() => destroyReminderDb());

  await applyPostgresMigrations(mainPgPool, [
    { version: 1, name: "main_core_initial", apply: ensurePostgresMainSchema },
    { version: 2, name: "game_deals_initial", apply: (pool) => ensurePostgresGameDealSchema(pool, config.POSTGRES_MAIN_SCHEMA) },
    { version: 3, name: "ai_provider_initial", apply: (pool) => ensurePostgresAiProviderSchema(pool, config.POSTGRES_MAIN_SCHEMA) },
    { version: 4, name: "senryu_initial", apply: ensurePostgresSenryuSchema },
    { version: 5, name: "lol_watcher_initial", apply: ensurePostgresLolWatcherSchema },
    { version: 6, name: "pacchi_initial", apply: ensurePostgresPacchiSchema },
    { version: 7, name: "polls_state_revision", apply: async (pool) => { await pool.query("ALTER TABLE polls ADD COLUMN IF NOT EXISTS state_revision bigint NOT NULL DEFAULT 0"); } },
    { version: 8, name: "guild_settings_revision", apply: async (pool) => { await pool.query("ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0"); } },
    { version: 9, name: "vx_twitter_preview_states", apply: async (pool) => { await pool.query(`
      CREATE TABLE IF NOT EXISTS vx_twitter_preview_states (
        message_id text PRIMARY KEY, guild_id text NOT NULL, channel_id text NOT NULL, tweet_url text NOT NULL,
        tweet jsonb NOT NULL, translations jsonb NOT NULL, expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_vx_twitter_preview_states_expires ON vx_twitter_preview_states (expires_at);
    `); } },
    { version: 10, name: "youtube_watcher_initial", apply: ensurePostgresYouTubeWatcherSchema },
    { version: 11, name: "pacchi_boolean_columns", apply: migratePostgresPacchiBooleanColumns },
    { version: 12, name: "drop_steam_app_list_tables", apply: (pool) => dropPostgresSteamAppListTables(pool, config.POSTGRES_MAIN_SCHEMA) },
    { version: 13, name: "youtube_watcher_durable_media", apply: migratePostgresYouTubeWatcherDurableMedia },
    { version: 14, name: "youtube_video_cache_references", apply: migratePostgresYouTubeVideoCacheReferences },
    { version: 15, name: "preview_translation_states", apply: migratePostgresPreviewTranslationStates },
    { version: 16, name: "steam_link_preview", apply: async (pool) => {
      await migratePostgresSteamPreviewSupport(pool);
      await ensurePostgresSteamExchangeRateSchema(pool);
    } },
    { version: 17, name: "runtime_uptime_sessions", apply: ensurePostgresRuntimeUptimeSchema },
    { version: 18, name: "github_link_preview", apply: migratePostgresGithubPreviewSupport },
    { version: 19, name: "tiktok_link_preview", apply: migratePostgresTikTokPreviewSupport },
    { version: 20, name: "anonymous_survey_feedback", apply: migratePostgresAnonymousSurveyFeedback },
    { version: 21, name: "instagram_link_preview", apply: migratePostgresInstagramPreviewSupport },
    { version: 22, name: "bokeru_initial", apply: ensurePostgresBokeruSchema },
    { version: 23, name: "link_expansion_tracking", apply: ensurePostgresLinkExpansionSchema },
    { version: 24, name: "web_link_preview", apply: async (pool) => {
      await migratePostgresWebPreviewSupport(pool);
      await ensurePostgresPreviewSummarySchema(pool);
    } },
    { version: 25, name: "ai_provider_openrouter", apply: (pool) => migratePostgresAiProviderOpenRouterSchema(pool, config.POSTGRES_MAIN_SCHEMA) },
    { version: 26, name: "ai_provider_openrouter_budget", apply: (pool) => migratePostgresAiProviderOpenRouterBudgetSchema(pool, config.POSTGRES_MAIN_SCHEMA) },
    // version 11 で漏れていた、SQLite 由来の bigint フラグ列を boolean に直す。
    { version: 27, name: "legacy_flag_columns", apply: (pool) => migrateLegacyBooleanColumns(pool, LEGACY_FLAG_COLUMNS) },
    { version: 28, name: "detecter_timeout_records", apply: ensurePostgresDetecterTimeoutRecordSchema },
    { version: 29, name: "detecter_timeout_needs_refresh", apply: migratePostgresDetecterTimeoutNeedsRefresh },
    { version: 30, name: "detecter_timeout_banned_status", apply: migratePostgresDetecterTimeoutBannedStatus },
    { version: 31, name: "wrapped_telemetry_initial", apply: ensurePostgresWrappedSchema },
    { version: 32, name: "model_tracker_initial", apply: ensurePostgresModelTrackerSchema },
    { version: 33, name: "model_tracker_releases", apply: migratePostgresModelTrackerReleases },
    { version: 34, name: "detecter_incidents_timeout_index", apply: migratePostgresDetecterIncidentsTimeoutIndex },
    { version: 35, name: "ai_provider_gemini", apply: (pool) => migratePostgresAiProviderGeminiSchema(pool, config.POSTGRES_MAIN_SCHEMA) },
    { version: 36, name: "drop_unused_empty_tables", apply: dropPostgresUnusedEmptyTables },
    { version: 37, name: "ai_user_prompts", apply: ensurePostgresAiUserPromptSchema },
  ]);
  // 停止が始まったら、次のスキーマの migration を始めない。
  // 実行中の migration はトランザクション単位で完了またはロールバックしてから接続を閉じる。
  throwIfStopping();
  await migrateTemporarySchema(config.DATABASE_URL, config.POSTGRES_TICKET_SCHEMA, [
    { version: 1, name: "ticket_initial", apply: ensurePostgresTicketDatabaseSchema },
    { version: 2, name: "modmail_threads_query_indexes", apply: migratePostgresModmailThreadIndexes },
  ], log);
  throwIfStopping();
  await migrateTemporarySchema(config.DATABASE_URL, config.POSTGRES_AI_HISTORY_SCHEMA, [{ version: 1, name: "ai_history_initial", apply: ensurePostgresAiHistorySchema }], log);
  throwIfStopping();
  await migrateTemporarySchema(
    config.DATABASE_URL,
    config.POSTGRES_AUTOMOD_SCHEMA,
    [
      { version: 1, name: "automod_initial", apply: ensurePostgresAutomoderationSchema },
      { version: 2, name: "raid_sessions", apply: ensurePostgresRaidSessionSchema },
    ],
    log,
  );
  throwIfStopping();
  await migrateTemporarySchema(config.DATABASE_URL, config.POSTGRES_REMINDER_SCHEMA, [
    { version: 1, name: "reminder_initial", apply: ensurePostgresReminderSchema },
    { version: 2, name: "reminder_due_pending_index", apply: migratePostgresReminderDueIndex },
  ], log);
  throwIfStopping();
  await applyPostgresMigrations(vcTimePgPool, [
    { version: 1, name: "vc_time_sessions_initial", apply: ensurePostgresVcTimeSchema },
    { version: 2, name: "vc_temp_initial", apply: ensurePostgresVcTempSchema },
    { version: 3, name: "vc_time_sessions_ended_at_index", apply: migratePostgresVcTimeRankingIndex },
  ]);
  throwIfStopping();
  await applyPostgresMigrations(messageLogPgPool, [
    { version: 1, name: "message_logs_initial", apply: ensurePostgresMessageLogsSchema },
    { version: 2, name: "drop_redundant_message_log_indexes", apply: migratePostgresDropRedundantMessageLogIndexes },
  ]);
  throwIfStopping();
  await applyPostgresMigrations(messageAttachmentPgPool, [{ version: 1, name: "message_attachments_initial", apply: prepareMessageAttachmentStorePostgres }]);
  throwIfStopping();

  await pingPostgresKysely("main", db, config.POSTGRES_MAIN_SCHEMA);
  await pingPostgresKysely("ticket", ticketDb, config.POSTGRES_TICKET_SCHEMA);
  await pingPostgresKysely("aiHistory", aiHistoryDb, config.POSTGRES_AI_HISTORY_SCHEMA);
  await pingPostgresKysely("automod", automodDb, config.POSTGRES_AUTOMOD_SCHEMA);
  throwIfStopping();

  const aiRouter = new AiProviderRouter(
    config,
    new PostgresAiProviderSettingsRepository(mainPgPool),
    new PostgresAiProviderBudgetRepository(mainPgPool),
  );
  log.debug({
    mainSchema: config.POSTGRES_MAIN_SCHEMA,
    ticketSchema: config.POSTGRES_TICKET_SCHEMA,
    messageLogSchema: config.POSTGRES_MESSAGE_LOG_SCHEMA,
    vcTimeSchema: config.POSTGRES_VC_TIME_SCHEMA,
  }, "database connection ok (postgres runtime)");
  log.info("Database runtime initialized successfully.");
  return { db, ticketDb, aiHistoryDb, automodDb, messageLogPgPool, mainPgPool, vcTimePgPool, messageAttachmentPgPool, aiRouter };
}

export async function closeDatabaseRuntime(runtime: DatabaseRuntime): Promise<void> {
  const errors: unknown[] = [];
  const close = async (operation: () => void | Promise<void>) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  await close(() => runtime.db.destroy());
  await close(() => runtime.ticketDb.destroy());
  await close(() => runtime.aiHistoryDb.destroy());
  await close(() => runtime.automodDb.destroy());
  await close(() => runtime.messageLogPgPool.end());
  await close(() => runtime.mainPgPool.end());
  await close(() => runtime.vcTimePgPool.end());
  await close(() => runtime.messageAttachmentPgPool.end());
  await close(() => destroyReminderDb());
  if (errors.length > 0) throw errors[0];
}
