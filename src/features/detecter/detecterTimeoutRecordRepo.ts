import type { CoreDeps } from "../../core/deps.js";
import type { PgQueryable } from "../../core/db/postgres.js";
import type { DetecterTimeoutRecordsRow } from "../../core/db/types.js";

// 処罰の記録: タイムアウトの状態と、書き換える投稿の ID を保存する。

type RecordDeps = Pick<CoreDeps, "db">;

export type TimeoutRecordPatch = Partial<Omit<DetecterTimeoutRecordsRow, "event_id">>;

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
  await ctx.db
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
    .execute();
}

export async function getTimeoutRecord(
  ctx: RecordDeps,
  eventId: string,
): Promise<DetecterTimeoutRecordsRow | undefined> {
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
): Promise<DetecterTimeoutRecordsRow | undefined> {
  return ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("target_id", "=", targetId)
    .where("status", "=", "active")
    .orderBy("timeout_end", "desc")
    .executeTakeFirst();
}

// 処罰の記録: 継続中の記録を読む。endsBefore を渡すと、その時刻までに期限が来たものに絞る。
export async function listActiveTimeoutRecords(
  ctx: RecordDeps,
  guildId: string,
  endsBefore?: Date,
): Promise<DetecterTimeoutRecordsRow[]> {
  let query = ctx.db
    .selectFrom("detecter_timeout_records")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("status", "=", "active");
  if (endsBefore) {
    query = query.where("timeout_end", "<=", endsBefore);
  }
  return query.execute();
}

export async function updateTimeoutRecord(
  ctx: RecordDeps,
  eventId: string,
  patch: TimeoutRecordPatch,
): Promise<DetecterTimeoutRecordsRow | undefined> {
  return ctx.db
    .updateTable("detecter_timeout_records")
    .set(patch)
    .where("event_id", "=", eventId)
    .returningAll()
    .executeTakeFirst();
}
