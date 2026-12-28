import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sql } from "kysely";
import pino from "pino";
import { loadConfig } from "../core/config.js";
import { createPostgresMainKysely } from "../core/db/kysely.js";
import {
  createPgPool,
  PG_MAIN_POOL_MAX,
  PG_MESSAGE_ATTACHMENT_POOL_MAX,
  PG_MESSAGE_LOG_POOL_MAX,
  PG_VC_TIME_POOL_MAX,
  quotePgIdent,
} from "../core/db/postgres.js";
import { ensurePostgresMainSchema, migratePostgresDetecterIncidentsTimeoutIndex } from "../core/db/postgresMainSchema.js";
import { getGuildSettingsData, upsertGuildSettingsData } from "../core/guildSettings.js";
import { PostgresPacchiRepository } from "../features/pacchi/postgresPacchiRepository.js";
import {
  ensurePostgresMessageLogsSchema,
  migratePostgresDropRedundantMessageLogIndexes,
} from "../features/messageLog/messageLogsSchema.js";
import { ensurePostgresReminderSchema, migratePostgresReminderDueIndex } from "../features/reminders/reminderDbSchema.js";
import { ensurePostgresTicketDatabaseSchema, migratePostgresModmailThreadIndexes } from "../features/tickets/ticketDbSchema.js";
import { ensurePostgresVcTimeSchema, migratePostgresVcTimeRankingIndex } from "../features/vc/vcTimeSchema.js";
import { getOptionalPostgresTestUrl } from "../test/postgresTestEnv.js";
import { createDatabaseRuntime, createDatabaseRuntimeWithCleanup } from "./databaseRuntime.js";
import { startRuntimeUptime } from "./runtimeUptime.js";
import { createShutdownController } from "./shutdownWithCleanup.js";

const silentLogger = pino({ enabled: false });

function runtimeConfig(overrides: NodeJS.ProcessEnv) {
  return loadConfig({
    DISCORD_TOKEN: "test-token",
    DISCORD_CLIENT_ID: "test-client",
    GUILD_ID: "123456789012345678",
    OWNER_ID: "123456789012345679",
    ADMIN_ROLE_ID: "123456789012345680",
    BOT_PROFILE: "production",
    ...overrides,
  });
}

test("ensurePostgresMainSchema creates polls with a bigint state revision", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const schema = `runtime_polls_initial_${process.pid}_${Date.now()}`;
  const adminPool = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, schema);
  try {
    await ensurePostgresMainSchema(pool);
    const result = await adminPool.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'polls' AND column_name = 'state_revision'`,
      [schema],
    );
    assert.deepEqual(result.rows, [{ data_type: "bigint", is_nullable: "NO", column_default: "0" }]);
    const misplaced = await adminPool.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'werewolf_games' AND column_name = 'state_revision'`,
      [schema],
    );
    assert.equal(misplaced.rowCount, 0);
  } finally {
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await adminPool.end();
  }
});

test("createDatabaseRuntime initializes, pings, and closes all PostgreSQL schemas", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const root = mkdtempSync(join(tmpdir(), "l4-runtime-postgres-"));
  const suffix = `${process.pid}_${Date.now()}`;
  const schemas = {
    main: `runtime_main_${suffix}`,
    ticket: `runtime_ticket_${suffix}`,
    messageLog: `runtime_message_log_${suffix}`,
    messageAttachment: `runtime_message_attachment_${suffix}`,
    vcTime: `runtime_vc_time_${suffix}`,
    aiHistory: `runtime_ai_history_${suffix}`,
    automod: `runtime_automod_${suffix}`,
    reminder: `runtime_reminder_${suffix}`,
  };
  const adminPool = await createPgPool(connectionString);
  let cleanupRuntime: (() => void | Promise<void>) | undefined;
  try {
    const runtime = await createDatabaseRuntime(runtimeConfig({
      DATABASE_URL: connectionString,
      POSTGRES_MAIN_SCHEMA: schemas.main,
      POSTGRES_TICKET_SCHEMA: schemas.ticket,
      POSTGRES_MESSAGE_LOG_SCHEMA: schemas.messageLog,
      POSTGRES_MESSAGE_ATTACHMENT_SCHEMA: schemas.messageAttachment,
      POSTGRES_VC_TIME_SCHEMA: schemas.vcTime,
      POSTGRES_AI_HISTORY_SCHEMA: schemas.aiHistory,
      POSTGRES_AUTOMOD_SCHEMA: schemas.automod,
      POSTGRES_REMINDER_SCHEMA: schemas.reminder,
    }), silentLogger, {
      registerShutdown: (cleanup) => {
        cleanupRuntime = cleanup;
        return true;
      },
    });
    assert.equal("usePostgres" in runtime, false);
    assert.equal(runtime.mainPgPool.options.max, PG_MAIN_POOL_MAX);
    assert.equal(runtime.messageLogPgPool.options.max, PG_MESSAGE_LOG_POOL_MAX);
    assert.equal(runtime.vcTimePgPool.options.max, PG_VC_TIME_POOL_MAX);
    assert.equal(runtime.messageAttachmentPgPool.options.max, PG_MESSAGE_ATTACHMENT_POOL_MAX);
    let mainPoolEndCount = 0;
    const endMainPool = runtime.mainPgPool.end.bind(runtime.mainPgPool);
    runtime.mainPgPool.end = async () => {
      mainPoolEndCount += 1;
      if (mainPoolEndCount > 1) throw new Error("main pool ended more than once");
      await endMainPool();
    };
    for (const schema of Object.values(schemas)) {
      const history = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM ${quotePgIdent(schema)}.postgres_schema_migrations`,
      );
      assert.ok(Number(history.rows[0]?.count ?? 0) > 0, `${schema} should have migration history`);
    }
    for (const pool of [runtime.mainPgPool, runtime.messageLogPgPool, runtime.vcTimePgPool, runtime.messageAttachmentPgPool]) {
      assert.equal((await pool.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]?.ok, 1);
    }
    for (const [database, schema] of [
      [runtime.db, schemas.main],
      [runtime.ticketDb, schemas.ticket],
      [runtime.aiHistoryDb, schemas.aiHistory],
      [runtime.automodDb, schemas.automod],
    ] as const) {
      const result = await sql<{ schema: string | null }>`SELECT current_schema() AS schema`.execute(database);
      assert.equal(result.rows[0]?.schema, schema);
    }
    const steamPrimaryKey = await adminPool.query<{ columns: string[] }>(
      `SELECT json_agg(attribute.attname ORDER BY attribute.attnum) AS columns
       FROM pg_index AS index_data
       JOIN pg_class AS table_object ON table_object.oid = index_data.indrelid
       JOIN pg_namespace AS namespace ON namespace.oid = table_object.relnamespace
       JOIN pg_attribute AS attribute ON attribute.attrelid = table_object.oid AND attribute.attnum = ANY(index_data.indkey)
       WHERE index_data.indisprimary AND namespace.nspname = $1 AND table_object.relname = 'steam_exchange_rates'
       GROUP BY index_data.indexrelid`,
      [schemas.main],
    );
    assert.deepEqual(steamPrimaryKey.rows, [{ columns: ["rate_date"] }]);
    const steamLatestIndex = await adminPool.query<{ indexdef: string }>(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = $1 AND tablename = 'steam_exchange_rates' AND indexname = 'idx_steam_exchange_rates_latest'`,
      [schemas.main],
    );
    assert.equal(steamLatestIndex.rows.length, 1);
    assert.match(steamLatestIndex.rows[0]!.indexdef, /\(rate_date DESC\)/i);
    assert.doesNotMatch(steamLatestIndex.rows[0]!.indexdef, /symbol/i);
    const steamMigrations = await adminPool.query<{ version: number; name: string }>(
      `SELECT version, name
       FROM ${quotePgIdent(schemas.main)}.postgres_schema_migrations
       WHERE version >= 16
       ORDER BY version`,
    );
    assert.deepEqual(steamMigrations.rows, [
      { version: 16, name: "steam_link_preview" },
      { version: 17, name: "runtime_uptime_sessions" },
      { version: 18, name: "github_link_preview" },
      { version: 19, name: "tiktok_link_preview" },
      { version: 20, name: "anonymous_survey_feedback" },
      { version: 21, name: "instagram_link_preview" },
      { version: 22, name: "bokeru_initial" },
      { version: 23, name: "link_expansion_tracking" },
      { version: 24, name: "web_link_preview" },
      { version: 25, name: "ai_provider_openrouter" },
      { version: 26, name: "ai_provider_openrouter_budget" },
      { version: 27, name: "legacy_flag_columns" },
      { version: 28, name: "detecter_timeout_records" },
      { version: 29, name: "detecter_timeout_needs_refresh" },
      { version: 30, name: "detecter_timeout_banned_status" },
      { version: 31, name: "wrapped_telemetry_initial" },
      { version: 32, name: "model_tracker_initial" },
      { version: 33, name: "model_tracker_releases" },
      { version: 34, name: "detecter_incidents_timeout_index" },
      { version: 35, name: "ai_provider_gemini" },
      { version: 36, name: "drop_unused_empty_tables" },
      { version: 37, name: "ai_user_prompts" },
    ]);
    const automodMigrations = await adminPool.query<{ version: number; name: string }>(
      `SELECT version, name
       FROM ${quotePgIdent(schemas.automod)}.postgres_schema_migrations
       ORDER BY version`,
    );
    assert.deepEqual(automodMigrations.rows, [
      { version: 1, name: "automod_initial" },
      { version: 2, name: "raid_sessions" },
      { version: 3, name: "automod_guild_settings_revision" },
    ]);
    const automodRevisionColumn = await adminPool.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'automod_guild_settings' AND column_name = 'revision'`,
      [schemas.automod],
    );
    assert.deepEqual(automodRevisionColumn.rows, [
      { data_type: "integer", is_nullable: "NO", column_default: "0" },
    ]);
    const indexMigrationVersions = await Promise.all([
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.main)}.postgres_schema_migrations WHERE version = 34`,
      ),
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.ticket)}.postgres_schema_migrations WHERE version = 2`,
      ),
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.reminder)}.postgres_schema_migrations WHERE version = 2`,
      ),
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.vcTime)}.postgres_schema_migrations WHERE version = 3`,
      ),
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.messageLog)}.postgres_schema_migrations WHERE version = 2`,
      ),
      adminPool.query<{ version: number }>(
        `SELECT version FROM ${quotePgIdent(schemas.automod)}.postgres_schema_migrations WHERE version = 3`,
      ),
    ]);
    for (const result of indexMigrationVersions) {
      assert.equal(result.rows.length, 1);
    }
    await Promise.all([
      upsertGuildSettingsData(runtime.db, "guild", { ai_thinking_enabled: true }),
      upsertGuildSettingsData(runtime.db, "guild", { member_leave_channel_id: "channel" }),
    ]);
    assert.deepEqual(await getGuildSettingsData(runtime.db, "guild"), {
      ai_thinking_enabled: true,
      member_leave_channel_id: "channel",
    });
    const settingsRevision = await runtime.mainPgPool.query<{ revision: number }>("SELECT revision FROM guild_settings WHERE guild_id = $1", ["guild"]);
    assert.equal(settingsRevision.rows[0]?.revision, 2);

    let now = Date.parse("2026-08-21T01:00:00.000Z");
    const firstSession = await startRuntimeUptime({
      pool: runtime.mainPgPool,
      runtimeKey: "database-runtime-spec",
      botVersion: "2.0.14",
      now: () => now,
      createSessionId: () => "database-runtime-session-1",
      setInterval: () => ({}) as NodeJS.Timeout,
    });
    now += 6_000;
    await firstSession.stop();
    const firstRow = await runtime.mainPgPool.query<{ active_seconds: string; bot_version: string; end_reason: string }>(
      "SELECT active_seconds, bot_version, end_reason FROM bot_runtime_sessions WHERE session_id = $1",
      ["database-runtime-session-1"],
    );
    assert.deepEqual(firstRow.rows, [{ active_seconds: "6", bot_version: "2.0.14", end_reason: "graceful" }]);

    now += 60 * 60 * 1_000;
    const secondSession = await startRuntimeUptime({
      pool: runtime.mainPgPool,
      runtimeKey: "database-runtime-spec",
      botVersion: "2.0.15",
      now: () => now,
      createSessionId: () => "database-runtime-session-2",
      setInterval: () => ({}) as NodeJS.Timeout,
    });
    assert.equal(secondSession.getUptimeSeconds(), 6);
    await secondSession.stop();
    assert.equal(Number((await runtime.mainPgPool.query("SELECT COUNT(*) AS count FROM bot_runtime_sessions WHERE runtime_key = $1", ["database-runtime-spec"])).rows[0]?.count), 2);

    await cleanupRuntime?.();
    assert.equal(mainPoolEndCount, 1);
    await assert.rejects(runtime.mainPgPool.query("SELECT 1"));
    await assert.rejects(runtime.messageLogPgPool.query("SELECT 1"));
    await assert.rejects(runtime.vcTimePgPool.query("SELECT 1"));
    await assert.rejects(runtime.messageAttachmentPgPool.query("SELECT 1"));
    await assert.rejects(sql`SELECT 1`.execute(runtime.db));
    await assert.rejects(sql`SELECT 1`.execute(runtime.ticketDb));
    await assert.rejects(sql`SELECT 1`.execute(runtime.aiHistoryDb));
    await assert.rejects(sql`SELECT 1`.execute(runtime.automodDb));
  } finally {
    for (const schema of Object.values(schemas)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    }
    await adminPool.end();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("createDatabaseRuntime closes the shared main pool once when initialization fails", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const suffix = `${process.pid}_${Date.now()}`;
  const schemas = {
    main: `runtime_fail_main_${suffix}`,
    ticket: `runtime_fail_ticket_${suffix}`,
    messageLog: `runtime_fail_message_log_${suffix}`,
    messageAttachment: `runtime_fail_message_attachment_${suffix}`,
    vcTime: `runtime_fail_vc_time_${suffix}`,
    aiHistory: `runtime_fail_ai_history_${suffix}`,
    automod: `runtime_fail_automod_${suffix}`,
    reminder: `runtime_fail_reminder_${suffix}`,
  };
  const adminPool = await createPgPool(connectionString);
  try {
    // ticket の移行表から name 列を欠けさせて移行を失敗させ、作成済みの全資源を後始末させる。
    await adminPool.query(`CREATE SCHEMA ${quotePgIdent(schemas.ticket)}`);
    await adminPool.query(
      `CREATE TABLE ${quotePgIdent(schemas.ticket)}.postgres_schema_migrations (version integer PRIMARY KEY)`,
    );
    let failure: unknown;
    try {
      await createDatabaseRuntime(runtimeConfig({
        DATABASE_URL: connectionString,
        POSTGRES_MAIN_SCHEMA: schemas.main,
        POSTGRES_TICKET_SCHEMA: schemas.ticket,
        POSTGRES_MESSAGE_LOG_SCHEMA: schemas.messageLog,
        POSTGRES_MESSAGE_ATTACHMENT_SCHEMA: schemas.messageAttachment,
        POSTGRES_VC_TIME_SCHEMA: schemas.vcTime,
        POSTGRES_AI_HISTORY_SCHEMA: schemas.aiHistory,
        POSTGRES_AUTOMOD_SCHEMA: schemas.automod,
        POSTGRES_REMINDER_SCHEMA: schemas.reminder,
      }), silentLogger);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "createDatabaseRuntime should fail when a migration fails");
    // 共有プールを二重に end すると cleanupErrors に残るため、後始末が1回だけ成功したことを確かめる。
    assert.equal((failure as Error & { cleanupErrors?: unknown[] }).cleanupErrors, undefined);
  } finally {
    for (const schema of Object.values(schemas)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    }
    await adminPool.end();
  }
});

test("createDatabaseRuntime applies pending polls and guild settings revision migrations", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const root = mkdtempSync(join(tmpdir(), "l4-runtime-postgres-v7-"));
  const suffix = `${process.pid}_${Date.now()}`;
  const schemas = {
    main: `runtime_main_v7_${suffix}`,
    ticket: `runtime_ticket_v7_${suffix}`,
    messageLog: `runtime_message_log_v7_${suffix}`,
    messageAttachment: `runtime_message_attachment_v7_${suffix}`,
    vcTime: `runtime_vc_time_v7_${suffix}`,
    aiHistory: `runtime_ai_history_v7_${suffix}`,
    automod: `runtime_automod_v7_${suffix}`,
    reminder: `runtime_reminder_v7_${suffix}`,
  };
  const adminPool = await createPgPool(connectionString);
  let cleanupRuntime: (() => void | Promise<void>) | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA ${quotePgIdent(schemas.main)}`);
    await adminPool.query(`CREATE TABLE ${quotePgIdent(schemas.main)}.polls (id text PRIMARY KEY)`);
    await adminPool.query(`CREATE TABLE ${quotePgIdent(schemas.main)}.guild_settings (guild_id text PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await adminPool.query(`
      CREATE TABLE ${quotePgIdent(schemas.main)}.detecter_incidents (
        id text PRIMARY KEY,
        guild_id text NOT NULL,
        target_id text NOT NULL,
        action_type text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await adminPool.query(`
      CREATE TABLE ${quotePgIdent(schemas.main)}.postgres_schema_migrations (
        version integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await adminPool.query(
      `INSERT INTO ${quotePgIdent(schemas.main)}.postgres_schema_migrations (version, name)
       SELECT version, 'pre-v7' FROM generate_series(1, 6) AS version`,
    );

    await createDatabaseRuntime(runtimeConfig({
      DATABASE_URL: connectionString,
      POSTGRES_MAIN_SCHEMA: schemas.main,
      POSTGRES_TICKET_SCHEMA: schemas.ticket,
      POSTGRES_MESSAGE_LOG_SCHEMA: schemas.messageLog,
      POSTGRES_MESSAGE_ATTACHMENT_SCHEMA: schemas.messageAttachment,
      POSTGRES_VC_TIME_SCHEMA: schemas.vcTime,
      POSTGRES_AI_HISTORY_SCHEMA: schemas.aiHistory,
      POSTGRES_AUTOMOD_SCHEMA: schemas.automod,
      POSTGRES_REMINDER_SCHEMA: schemas.reminder,
    }), silentLogger, {
      registerShutdown: (cleanup) => {
        cleanupRuntime = cleanup;
        return true;
      },
    });

    const result = await adminPool.query<{ data_type: string; version: number }>(
      `SELECT columns.data_type, migrations.version
       FROM information_schema.columns AS columns
       JOIN ${quotePgIdent(schemas.main)}.postgres_schema_migrations AS migrations ON migrations.version = 7
       WHERE columns.table_schema = $1 AND columns.table_name = 'polls' AND columns.column_name = 'state_revision'`,
      [schemas.main],
    );
    assert.deepEqual(result.rows, [{ data_type: "bigint", version: 7 }]);
    const guildSettingsRevision = await adminPool.query<{ data_type: string; version: number }>(
      `SELECT columns.data_type, migrations.version
       FROM information_schema.columns AS columns
       JOIN ${quotePgIdent(schemas.main)}.postgres_schema_migrations AS migrations ON migrations.version = 8
       WHERE columns.table_schema = $1 AND columns.table_name = 'guild_settings' AND columns.column_name = 'revision'`,
      [schemas.main],
    );
    assert.deepEqual(guildSettingsRevision.rows, [{ data_type: "integer", version: 8 }]);
  } finally {
    if (cleanupRuntime) await cleanupRuntime();
    for (const schema of Object.values(schemas)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    }
    await adminPool.end();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("createDatabaseRuntime repairs legacy Pacchi bigint flags through migration v11", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const root = mkdtempSync(join(tmpdir(), "l4-runtime-pacchi-v11-"));
  const suffix = `${process.pid}_${Date.now()}`;
  const schemas = {
    main: `runtime_main_pacchi_v11_${suffix}`,
    ticket: `runtime_ticket_pacchi_v11_${suffix}`,
    messageLog: `runtime_message_log_pacchi_v11_${suffix}`,
    messageAttachment: `runtime_message_attachment_pacchi_v11_${suffix}`,
    vcTime: `runtime_vc_time_pacchi_v11_${suffix}`,
    aiHistory: `runtime_ai_history_pacchi_v11_${suffix}`,
    automod: `runtime_automod_pacchi_v11_${suffix}`,
    reminder: `runtime_reminder_pacchi_v11_${suffix}`,
  };
  const adminPool = await createPgPool(connectionString);
  let runtime: Awaited<ReturnType<typeof createDatabaseRuntime>> | undefined;
  let cleanupRuntime: (() => void | Promise<void>) | undefined;
  try {
    await adminPool.query(`
      CREATE SCHEMA ${quotePgIdent(schemas.main)};
      CREATE TABLE ${quotePgIdent(schemas.main)}.pacchi_settings (
        guild_id text PRIMARY KEY,
        enabled bigint NOT NULL DEFAULT 1,
        default_talk_enabled bigint NOT NULL DEFAULT 1,
        default_learn_enabled bigint NOT NULL DEFAULT 1,
        speak_rate text NOT NULL DEFAULT 'normal',
        cooldown_seconds integer NOT NULL DEFAULT 60,
        last_spoke_at text,
        last_learned_at text,
        created_at text NOT NULL,
        updated_at text NOT NULL
      );
      CREATE TABLE ${quotePgIdent(schemas.main)}.pacchi_channel_settings (
        guild_id text NOT NULL,
        channel_id text NOT NULL,
        talk_enabled bigint NOT NULL DEFAULT 1,
        learn_enabled bigint NOT NULL DEFAULT 1,
        created_at text NOT NULL,
        updated_at text NOT NULL,
        PRIMARY KEY (guild_id, channel_id)
      );
      CREATE TABLE ${quotePgIdent(schemas.main)}.detecter_incidents (
        id text PRIMARY KEY,
        guild_id text NOT NULL,
        target_id text NOT NULL,
        action_type text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO ${quotePgIdent(schemas.main)}.pacchi_settings (guild_id, enabled, default_talk_enabled, default_learn_enabled, created_at, updated_at)
      VALUES ('guild-legacy', 0, 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO ${quotePgIdent(schemas.main)}.pacchi_channel_settings (guild_id, channel_id, talk_enabled, learn_enabled, created_at, updated_at)
      VALUES ('guild-legacy', 'channel-legacy', 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      CREATE TABLE ${quotePgIdent(schemas.main)}.postgres_schema_migrations (
        version integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO ${quotePgIdent(schemas.main)}.postgres_schema_migrations (version, name)
      SELECT version, 'pre-v11' FROM generate_series(1, 10) AS version;
    `);

    runtime = await createDatabaseRuntime(runtimeConfig({
      DATABASE_URL: connectionString,
      POSTGRES_MAIN_SCHEMA: schemas.main,
      POSTGRES_TICKET_SCHEMA: schemas.ticket,
      POSTGRES_MESSAGE_LOG_SCHEMA: schemas.messageLog,
      POSTGRES_MESSAGE_ATTACHMENT_SCHEMA: schemas.messageAttachment,
      POSTGRES_VC_TIME_SCHEMA: schemas.vcTime,
      POSTGRES_AI_HISTORY_SCHEMA: schemas.aiHistory,
      POSTGRES_AUTOMOD_SCHEMA: schemas.automod,
      POSTGRES_REMINDER_SCHEMA: schemas.reminder,
    }), silentLogger, {
      registerShutdown: (cleanup) => {
        cleanupRuntime = cleanup;
        return true;
      },
    });

    const columns = await runtime.mainPgPool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND (table_name, column_name) IN (
         ('pacchi_settings', 'enabled'), ('pacchi_settings', 'default_talk_enabled'), ('pacchi_settings', 'default_learn_enabled'),
         ('pacchi_channel_settings', 'talk_enabled'), ('pacchi_channel_settings', 'learn_enabled')
       )`,
    );
    assert.deepEqual(columns.rows.map((row) => row.data_type).sort(), ["boolean", "boolean", "boolean", "boolean", "boolean"]);
    assert.equal(Number((await runtime.mainPgPool.query("SELECT COUNT(*) AS count FROM postgres_schema_migrations WHERE version = 11")).rows[0]?.count), 1);

    const pacchi = new PostgresPacchiRepository(runtime.mainPgPool);
    assert.deepEqual(await pacchi.getSettings("guild-legacy"), {
      guildId: "guild-legacy",
      enabled: false,
      defaultTalkEnabled: true,
      defaultLearnEnabled: false,
      speakRate: "normal",
      cooldownSeconds: 60,
      lastSpokeAt: null,
      lastLearnedAt: null,
    });
    await pacchi.setRate("guild-legacy", "high");
    await pacchi.setChannelSettings("guild-legacy", "channel-legacy", true, false);
    const legacySettings = await pacchi.getSettings("guild-legacy");
    assert.deepEqual(await pacchi.getChannelSettings(legacySettings, "channel-legacy"), {
      guildId: "guild-legacy",
      channelId: "channel-legacy",
      talkEnabled: true,
      learnEnabled: false,
    });
  } finally {
    if (cleanupRuntime) await cleanupRuntime();
    for (const schema of Object.values(schemas)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    }
    await adminPool.end();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("query index migrations are idempotent and create indexes in all four schemas", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const suffix = `${process.pid}_${Date.now()}`;
  const schemas = {
    main: `runtime_index_main_${suffix}`,
    ticket: `runtime_index_ticket_${suffix}`,
    reminder: `runtime_index_reminder_${suffix}`,
    vcTime: `runtime_index_vc_time_${suffix}`,
  };
  const adminPool = await createPgPool(connectionString);
  const pools = {
    main: await createPgPool(connectionString, schemas.main),
    ticket: await createPgPool(connectionString, schemas.ticket),
    reminder: await createPgPool(connectionString, schemas.reminder),
    vcTime: await createPgPool(connectionString, schemas.vcTime),
  };
  try {
    // 既存スキーマを作成してから、新しい移行を2回ずつ適用し冪等性を確認する。
    await ensurePostgresMainSchema(pools.main);
    await ensurePostgresTicketDatabaseSchema(pools.ticket);
    await ensurePostgresReminderSchema(pools.reminder);
    await ensurePostgresVcTimeSchema(pools.vcTime);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await migratePostgresDetecterIncidentsTimeoutIndex(pools.main);
      await migratePostgresModmailThreadIndexes(pools.ticket);
      await migratePostgresReminderDueIndex(pools.reminder);
      await migratePostgresVcTimeRankingIndex(pools.vcTime);
    }

    const expectedIndexes = [
      {
        schema: schemas.main,
        table: "detecter_incidents",
        name: "idx_detecter_incidents_timeout_target",
        columnPattern: /USING btree \(guild_id, target_id, action_type, created_at\)/i,
      },
      {
        schema: schemas.ticket,
        table: "modmail_threads",
        name: "idx_modmail_threads_open_thread",
        columnPattern: /USING btree \(thread_id\) WHERE \(status = 'open'::text\)/i,
      },
      {
        schema: schemas.ticket,
        table: "modmail_threads",
        name: "idx_modmail_threads_open_guild_user",
        columnPattern: /USING btree \(guild_id, user_id\) WHERE \(status = 'open'::text\)/i,
      },
      {
        schema: schemas.ticket,
        table: "modmail_threads",
        name: "idx_modmail_threads_guild_user",
        columnPattern: /USING btree \(guild_id, user_id\)$/i,
      },
      {
        schema: schemas.reminder,
        table: "reminders",
        name: "idx_reminders_due_pending",
        columnPattern: /USING btree \(fire_at\) WHERE \(status = 'pending'::text\)/i,
      },
      {
        schema: schemas.vcTime,
        table: "sessions",
        name: "idx_sessions_guild_ended_at",
        columnPattern: /USING btree \(guild_id, ended_at\) WHERE \(ended_at IS NOT NULL\)/i,
      },
    ];
    for (const expected of expectedIndexes) {
      const result = await adminPool.query<{ indexdef: string }>(
        `SELECT indexdef
         FROM pg_indexes
         WHERE schemaname = $1 AND tablename = $2 AND indexname = $3`,
        [expected.schema, expected.table, expected.name],
      );
      assert.equal(result.rows.length, 1, `${expected.name} should exist in ${expected.schema}`);
      assert.match(result.rows[0]!.indexdef, expected.columnPattern);
    }
  } finally {
    await Promise.all(Object.values(pools).map((pool) => pool.end()));
    for (const schema of Object.values(schemas)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    }
    await adminPool.end();
  }
});

test("message log index migration drops redundant indexes and is idempotent", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "databaseRuntime.spec.ts");
  if (!connectionString) return;

  const schema = `runtime_message_log_indexes_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schema);
  try {
    await ensurePostgresMessageLogsSchema(pool);
    // 古い版の名残として本番に残る索引を再現し、これも削除されることを確かめる。
    await pool.query("CREATE INDEX idx_message_logs_time ON message_logs(time)");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await migratePostgresDropRedundantMessageLogIndexes(pool);
    }
    const result = await pool.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'message_logs'
       ORDER BY indexname`,
    );
    assert.deepEqual(
      result.rows.map((row) => row.indexname),
      [
        "idx_message_logs_attachment_count",
        "idx_message_logs_channel",
        "idx_message_logs_created_at",
        "idx_message_logs_message_id",
        "idx_message_logs_user",
        "idx_mlogs_time",
        "idx_mlogs_type",
        "idx_mlogs_user_id",
        "message_logs_pkey",
      ],
    );
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await pool.end();
  }
});

test("createPostgresMainKysely runs queries on the provided shared pool", async () => {
  let connectCount = 0;
  const fakePool = {
    options: {},
    end: async () => undefined,
    connect: async () => {
      connectCount += 1;
      return {
        query: async () => ({ command: "SELECT", rowCount: 1, rows: [{ ok: 1 }] }),
        release: () => undefined,
      };
    },
  };

  const db = createPostgresMainKysely({
    connectionString: "postgres://unused",
    schema: "main",
    pool: fakePool as never,
  });
  try {
    const result = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db);
    assert.equal(result.rows[0]?.ok, 1);
    assert.equal(connectCount, 1);
  } finally {
    await db.destroy();
  }
});

test("createDatabaseRuntimeWithCleanup closes resources created before initialization fails", async () => {
  const calls: string[] = [];

  await assert.rejects(
    createDatabaseRuntimeWithCleanup(async (register) => {
      register(async () => { calls.push("first"); });
      register(async () => { calls.push("second"); });
      throw new Error("initialization failed");
    }),
    /initialization failed/,
  );

  assert.deepEqual(calls, ["second", "first"]);
});

test("createDatabaseRuntimeWithCleanup releases acquired resources once when shutdown starts during acquisition", async () => {
  const calls: string[] = [];
  const controller = createShutdownController({ warn: () => undefined });
  let finishAcquisition!: () => void;
  const acquisitionGate = new Promise<void>((resolve) => { finishAcquisition = resolve; });

  const initialization = createDatabaseRuntimeWithCleanup(
    async (register, isStopping) => {
      register(async () => {
        calls.push("first:start");
        await new Promise((resolve) => setTimeout(resolve, 0));
        calls.push("first:end");
      });
      register(() => { calls.push("second"); });
      await acquisitionGate;
      assert.equal(isStopping(), true);
      // 停止開始後に確保した資源も、このあと解放されて残らない。
      assert.equal(register(() => { calls.push("late"); }), false);
      throw new Error("stopped during acquisition");
    },
    { registerShutdown: (cleanup) => controller.register(cleanup) },
  );
  const shutdown = controller.shutdown();
  assert.equal(calls.length, 0);

  finishAcquisition();
  await assert.rejects(initialization, /stopped during acquisition/);
  await shutdown;
  await controller.shutdown();

  assert.deepEqual(calls.filter((call) => call === "second"), ["second"]);
  assert.deepEqual(calls.filter((call) => call === "first:start"), ["first:start"]);
  assert.deepEqual(calls.filter((call) => call === "first:end"), ["first:end"]);
  assert.deepEqual(calls.filter((call) => call === "late"), ["late"]);
  assert.ok(calls.indexOf("late") < calls.indexOf("second"));
  assert.ok(calls.indexOf("second") < calls.indexOf("first:start"));
});

test("createDatabaseRuntimeWithCleanup keeps the initialization error when a cleanup fails", async () => {
  const calls: string[] = [];

  await assert.rejects(
    createDatabaseRuntimeWithCleanup(async (register) => {
      register(async () => { calls.push("first"); throw new Error("cleanup failed"); });
      register(async () => { calls.push("second"); });
      throw new Error("initialization failed");
    }),
    /initialization failed/,
  );

  assert.deepEqual(calls, ["second", "first"]);
});
