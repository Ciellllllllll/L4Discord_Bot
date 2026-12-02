import { setTimeout as delay } from "node:timers/promises";
import type { Selectable, Updateable } from "kysely";
import type { CoreDeps } from "../../core/deps.js";
import type { PgQueryable } from "../../core/db/postgres.js";
import type { DetecterTimeoutRecordsRow } from "../../core/db/types.js";

// 処罰の記録: タイムアウトの状態と、書き換える投稿の ID を保存する。

type RecordDeps = Pick<CoreDeps, "db">;

export type TimeoutRecord = Selectable<DetecterTimeoutRecordsRow>;

export type TimeoutRecordPatch = Omit<Updateable<DetecterTimeoutRecordsRow>, "event_id">;

// 保存に失敗したとき、次に試すまでの待ち時間。短い障害で記録を失わないようにする。
const WRITE_RETRY_DELAYS_MS = [250, 750];

// 処罰の記録: 保存に失敗したら、少し待ってやり直す。最後の失敗は呼び出し元へ伝える。
async function writeWithRetry<T>(write: () => Promise<T>): Promise<T> {
  for (const delayMs of WRITE_RETRY_DELAYS_MS) {
    try {
      return await write();
    } catch {
      await delay(delayMs);
    }
  }
  return write();
}

export async function ensurePostgresDetecterTimeoutRecordSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS detecter_timeout_records (
      event_id text PRIMARY KEY,
      guild_id text NOT NULL,
      target_id text NOT NULL,
      actor_id text NOT NULL,
      reason text,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired')),
      timeout_end timestamptz NOT NULL,
      ended_at timestamptz,
      log_channel_id text,
      log_message_id text,
      dm_message_id text,
      appeal_context_id text
    );
    CREATE INDEX IF NOT EXISTS idx_detecter_timeout_records_active
      ON detecter_timeout_records (guild_id, target_id) WHERE status = 'active';
  `);
}

// 処罰の記録: 投稿の書き換えが終わっていないことを表す列を足す。
export async function migratePostgresDetecterTimeoutNeedsRefresh(pool: PgQueryable): Promise<void> {
  await pool.query(
    "ALTER TABLE detecter_timeout_records ADD COLUMN IF NOT EXISTS needs_refresh boolean NOT NULL DEFAULT false",
  );
}

// 処罰の記録: 状態に「BANにより終了」を足す。
export async function migratePostgresDetecterTimeoutBannedStatus(pool: PgQueryable): Promise<void> {
  await pool.query(`
    ALTER TABLE detecter_timeout_records
      DROP CONSTRAINT IF EXISTS detecter_timeout_records_status_check;
    ALTER TABLE detecter_timeout_records
      ADD CONSTRAINT detecter_timeout_records_status_check
      CHECK (status IN ('active', 'released', 'expired', 'banned'));
  `);
}

// 処罰の記録: 検知したばかりのタイムアウトを、継続中として保存する。
export async function insertTimeoutRecord(
  ctx: RecordDeps,
  record: {
    eventId: string;
    guildId: string;
    targetId: string;
    actorId: string;
    reason: string | null;
    timeoutEnd: Date;
  },
): Promise<void> {
  // 保存できたのに応答だけ届かなかった場合、やり直しの2回目は何もしない。
  await writeWithRetry(() => ctx.db
    .insertInto("detecter_timeout_records")
    .values({
      event_id: record.eventId,
      guild_id: record.guildId,
      target_id: record.targetId,
      actor_id: record.actorId,
      reason: record.reason,
      status: "active",
      timeout_end: record.timeoutEnd,
      ended_at: null,
      log_channel_id: null,
      log_message_id: null,
      dm_message_id: null,
      appeal_context_id: null,
    })
    .onConflict((conflict) => conflict.column("event_id").doNothing())
    .execute());
}

export async function getTimeoutRecord(
  ctx: RecordDeps,
  eventId: string,
): Promise<TimeoutRecord | undefined> {
  return ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("event_id", "=", eventId)
    .executeTakeFirst();
}

export async function findActiveTimeoutRecord(
  ctx: RecordDeps,
  guildId: string,
  targetId: string,
): Promise<TimeoutRecord | undefined> {
  return ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("target_id", "=", targetId)
    .where("status", "=", "active")
    .orderBy("timeout_end", "desc")
    .executeTakeFirst();
}

// 処罰の記録: 継続中で、期限が来た記録を読む。
export async function listDueTimeoutRecords(
  ctx: RecordDeps,
  guildId: string,
  now: Date,
): Promise<TimeoutRecord[]> {
  return ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("status", "=", "active")
    .where("timeout_end", "<=", now)
    .execute();
}

// 処罰の記録: 継続中の記録と、投稿の書き換えが終わっていない記録を、すべて読む。
export async function listUnsettledTimeoutRecords(
  ctx: RecordDeps,
  guildId: string,
): Promise<TimeoutRecord[]> {
  return ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where((expression) => expression.or([
      expression("status", "=", "active"),
      expression("needs_refresh", "=", true),
    ]))
    .execute();
}

export async function updateTimeoutRecord(
  ctx: RecordDeps,
  eventId: string,
  patch: TimeoutRecordPatch,
): Promise<TimeoutRecord | undefined> {
  return writeWithRetry(() => ctx.db
    .updateTable("detecter_timeout_records")
    .set(patch)
    .where("event_id", "=", eventId)
    .returningAll()
    .executeTakeFirst());
}
