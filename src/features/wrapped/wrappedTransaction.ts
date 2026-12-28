import type { Pool } from "pg";
import type { PgQueryable } from "../../core/db/postgres.js";

// wrapped の書き込みは通常は mainPgPool から、まとめる場合はトランザクション用クライアントから実行する。
export type WrappedPgPool = Pick<Pool, "query" | "connect">;

// 複数の書き込みを1つのトランザクションにまとめる。途中で失敗したら全部取り消し、接続は必ずプールへ返す。
export async function runWrappedTransaction<T>(
  pool: WrappedPgPool,
  operation: (client: PgQueryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // ROLLBACK に失敗しても元の例外を隠さず、接続は finally で返す。
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
