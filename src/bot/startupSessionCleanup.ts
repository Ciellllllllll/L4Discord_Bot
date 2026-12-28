import type { Kysely } from "kysely";
import type pino from "pino";
import type { Database } from "../core/db/types.js";
import { deleteExpiredSessions } from "../core/interactionSessions.js";

// 起動時に1回、期限切れの操作セッションを削除する。
// 失敗しても Bot の起動は止めず、warn を残す。
export async function deleteExpiredSessionsOnStartup(
  db: Kysely<Database>,
  log: Pick<pino.Logger, "warn">,
): Promise<void> {
  try {
    await deleteExpiredSessions(db);
  } catch (err) {
    log.warn({ err }, "expired interaction session cleanup failed");
  }
}
