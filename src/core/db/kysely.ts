import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { AiHistoryDatabase, AutomoderationDatabase, Database, ReminderDatabase, TicketDatabase } from "./types.js";
import { attachPoolErrorLogger, createPgPoolConfig, PG_DEFAULT_POOL_MAX, type PgPoolLogger } from "./postgres.js";

export type PostgresKyselyOptions = {
  connectionString: string;
  schema: string;
  log?: PgPoolLogger;
  max?: number;
  /** 同じスキーマの pg.Pool を使い回すときに渡す。渡したプールは呼び出し側が閉じる。 */
  pool?: Pool;
};

function createPostgresKysely<T>(options: PostgresKyselyOptions): Kysely<T> {
  // 共有プールには createPgPool がすでにエラーロガーを付けているため、二重に付けない。
  const pool = options.pool ?? new Pool(createPgPoolConfig({
    connectionString: options.connectionString,
    schema: options.schema,
    max: options.max ?? PG_DEFAULT_POOL_MAX,
  }));
  if (!options.pool) {
    attachPoolErrorLogger(pool, options.log);
  }
  return new Kysely<T>({
    dialect: new PostgresDialect({ pool }),
  });
}

export function createPostgresMainKysely(options: PostgresKyselyOptions): Kysely<Database> {
  return createPostgresKysely<Database>(options);
}

export function createPostgresTicketKysely(options: PostgresKyselyOptions): Kysely<TicketDatabase> {
  return createPostgresKysely<TicketDatabase>(options);
}

export function createPostgresAiHistoryKysely(options: PostgresKyselyOptions): Kysely<AiHistoryDatabase> {
  return createPostgresKysely<AiHistoryDatabase>(options);
}

export function createPostgresAutomoderationKysely(options: PostgresKyselyOptions): Kysely<AutomoderationDatabase> {
  return createPostgresKysely<AutomoderationDatabase>(options);
}

export function createPostgresReminderKysely(options: PostgresKyselyOptions): Kysely<ReminderDatabase> {
  return createPostgresKysely<ReminderDatabase>(options);
}
