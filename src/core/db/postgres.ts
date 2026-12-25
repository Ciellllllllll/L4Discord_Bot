import type pino from "pino";
import { Pool } from "pg";

export type PgQueryable = Pick<Pool, "query">;

// 30秒ごとの定期処理でも接続を作り直さないよう、既定の10秒より長くアイドル接続を保持する。
export const PG_POOL_IDLE_TIMEOUT_MS = 120_000;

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

export async function createPgPool(connectionString: string, schema?: string, log?: PgPoolLogger): Promise<Pool> {
  if (schema) {
    const setupPool = new Pool({ connectionString });
    try {
      await setupPool.query(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdent(schema)}`);
    } finally {
      await setupPool.end();
    }
  }
  const pool = new Pool({
    connectionString,
    options: schema ? `-c search_path=${pgSearchPathOption(schema)},public` : undefined,
    idleTimeoutMillis: PG_POOL_IDLE_TIMEOUT_MS,
  });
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

