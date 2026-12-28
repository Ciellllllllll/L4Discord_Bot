import type pino from "pino";
import { Pool, type PoolConfig } from "pg";

export type PgQueryable = Pick<Pool, "query">;

// 30秒ごとの定期処理でも接続を作り直さないよう、既定の10秒より長くアイドル接続を保持する。
export const PG_POOL_IDLE_TIMEOUT_MS = 120_000;

// PostgreSQL の既定の接続上限（100本）に対して余裕を残すため、
// Bot が起動中に使う全プールの上限の合計を50本以下にする。
// main の db と mainPgPool は1つのプールを共有する。各値は同時に接続を使う処理の数から決めている。
export const PG_MAIN_POOL_MAX = 15;
export const PG_TICKET_POOL_MAX = 4;
export const PG_AI_HISTORY_POOL_MAX = 4;
export const PG_AUTOMOD_POOL_MAX = 4;
export const PG_MESSAGE_LOG_POOL_MAX = 5;
export const PG_VC_TIME_POOL_MAX = 3;
export const PG_MESSAGE_ATTACHMENT_POOL_MAX = 3;
export const PG_REMINDER_POOL_MAX = 4;
// スキーマ作成や移行で使う一時プール。起動中に1つずつ順番に作り、使い終わったら閉じる。
export const PG_TEMPORARY_POOL_MAX = 2;
// max を指定しないテストや補助処理で使う既定値。
export const PG_DEFAULT_POOL_MAX = 5;

export type PgPoolConfigOptions = {
  connectionString: string;
  schema?: string;
  max: number;
};

// pg.Pool の設定を1か所で組み立て、Kysely が作るプールにも同じ max と接続設定を渡す。
export function createPgPoolConfig(options: PgPoolConfigOptions): PoolConfig {
  return {
    connectionString: options.connectionString,
    options: options.schema ? `-c search_path=${pgSearchPathOption(options.schema)},public` : undefined,
    idleTimeoutMillis: PG_POOL_IDLE_TIMEOUT_MS,
    max: options.max,
  };
}

export type PgPoolLogger = Pick<pino.Logger, "warn">;

// 切断されたアイドル接続でプロセスが落ちないよう、警告だけ記録する。pg-pool が壊れた接続を外す。
export function attachPoolErrorLogger(pool: Pool, log?: PgPoolLogger): void {
  pool.on("error", (error: Error & { code?: string }) => {
    const fields = { err: { message: error.message, code: error.code } };
    if (log) {
      log.warn(fields, "PostgreSQL pool idle client error");
    } else {
      console.warn("PostgreSQL pool idle client error", fields.err);
    }
  });
}

export async function createPgPool(
  connectionString: string,
  schema?: string,
  log?: PgPoolLogger,
  max = PG_DEFAULT_POOL_MAX,
): Promise<Pool> {
  if (schema) {
    const setupPool = new Pool({ connectionString, max: PG_TEMPORARY_POOL_MAX });
    try {
      await setupPool.query(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdent(schema)}`);
    } finally {
      await setupPool.end();
    }
  }
  const pool = new Pool(createPgPoolConfig({ connectionString, schema, max }));
  attachPoolErrorLogger(pool, log);
  await pool.query("SELECT 1");
  if (schema) {
    const result = await pool.query<{ schema: string | null }>("SELECT current_schema() AS schema");
    const actual = result.rows[0]?.schema ?? null;
    if (actual !== schema) {
      await pool.end();
      throw new Error(`PostgreSQL search_path resolved to ${actual ?? "<none>"}; expected ${schema}`);
    }
  }
  return pool;
}

export function quotePgIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`;
}

export function pgSearchPathOption(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : quotePgIdent(name);
}

