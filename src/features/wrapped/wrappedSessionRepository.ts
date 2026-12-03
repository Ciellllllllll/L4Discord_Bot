import type { PgQueryable } from "../../core/db/postgres.js";

const BATCH_INSERT_CHUNK_SIZE = 1000;

export type VoiceSegmentInsert = {
  guildId: string;
  year: number;
  userId: string;
  channelId: string;
  segmentType: string;
  startedAt: Date;
  endedAt: Date;
  durationSec: number;
  sessionKey?: string;
  meta?: Record<string, unknown>;
};

// VC 状態セグメントを 1,000 行単位で UPSERT する（定期保存でも行が増えない）。
export async function insertWrappedVoiceSegmentsBatch(
  pool: PgQueryable,
  rows: readonly VoiceSegmentInsert[],
): Promise<void> {
  const valid = rows.filter((row) => row.durationSec > 0);
  for (let offset = 0; offset < valid.length; offset += BATCH_INSERT_CHUNK_SIZE) {
    const chunk = valid.slice(offset, offset + BATCH_INSERT_CHUNK_SIZE);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let idx = 1;
    for (const row of chunk) {
      placeholders.push(`($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}, $${idx + 8}, $${idx + 9}::jsonb)`);
      values.push(row.guildId, row.year, row.userId, row.channelId, row.segmentType, row.startedAt.toISOString(), row.endedAt.toISOString(), row.durationSec, row.sessionKey ?? null, JSON.stringify(row.meta ?? {}));
      idx += 10;
    }
    await pool.query(
      `
        INSERT INTO wrapped_voice_segments (
          guild_id, year, user_id, channel_id, segment_type, started_at, ended_at, duration_sec, session_key, meta
        ) VALUES ${placeholders.join(", ")}
        ON CONFLICT (session_key) WHERE session_key IS NOT NULL
        DO UPDATE SET
          ended_at = GREATEST(wrapped_voice_segments.ended_at, EXCLUDED.ended_at),
          duration_sec = GREATEST(wrapped_voice_segments.duration_sec, EXCLUDED.duration_sec)
      `,
      values,
    );
  }
}

export type VoiceCoPresenceInsert = {
  guildId: string;
  year: number;
  userA: string;
  userB: string;
  channelId: string;
  startedAt: Date;
  endedAt: Date;
  durationSec: number;
  sessionKey?: string;
};

// VC 同席ペア重複時間を双方向に 1,000 ペア単位で UPSERT する（定期保存でも行が増えない）。
export async function insertWrappedVoiceCoPresenceBatch(
  pool: PgQueryable,
  rows: readonly VoiceCoPresenceInsert[],
): Promise<void> {
  const valid = rows.filter((row) => row.durationSec > 0 && row.userA !== row.userB);
  for (let offset = 0; offset < valid.length; offset += BATCH_INSERT_CHUNK_SIZE) {
    const chunk = valid.slice(offset, offset + BATCH_INSERT_CHUNK_SIZE);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let idx = 1;
    for (const row of chunk) {
      placeholders.push(`($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}, $${idx + 8})`);
      placeholders.push(`($${idx}, $${idx + 1}, $${idx + 3}, $${idx + 2}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}, $${idx + 8})`);
      values.push(row.guildId, row.year, row.userA, row.userB, row.channelId, row.startedAt.toISOString(), row.endedAt.toISOString(), row.durationSec, row.sessionKey ?? null);
      idx += 9;
    }
    await pool.query(
      `
        INSERT INTO wrapped_voice_co_presence (
          guild_id, year, user_id, partner_user_id, channel_id, started_at, ended_at, duration_sec, session_key
        ) VALUES ${placeholders.join(", ")}
        ON CONFLICT (session_key, user_id) WHERE session_key IS NOT NULL
        DO UPDATE SET
          ended_at = GREATEST(wrapped_voice_co_presence.ended_at, EXCLUDED.ended_at),
          duration_sec = GREATEST(wrapped_voice_co_presence.duration_sec, EXCLUDED.duration_sec)
      `,
      values,
    );
  }
}

export type PresenceSessionInsert = {
  guildId: string;
  year: number;
  userId: string;
  sessionKind: string;
  statusOrName: string;
  details?: string;
  stateText?: string;
  extra?: Record<string, unknown>;
  startedAt: Date;
  endedAt: Date;
  durationSec: number;
  sessionKey?: string;
};

// Presence / ゲーム / Spotify セッションを 1,000 行単位で UPSERT する（定期保存でも行が増えない）。
export async function insertWrappedPresenceSessionsBatch(
  pool: PgQueryable,
  rows: readonly PresenceSessionInsert[],
): Promise<void> {
  const valid = rows.filter((row) => row.durationSec > 0);
  for (let offset = 0; offset < valid.length; offset += BATCH_INSERT_CHUNK_SIZE) {
    const chunk = valid.slice(offset, offset + BATCH_INSERT_CHUNK_SIZE);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let idx = 1;
    for (const row of chunk) {
      placeholders.push(`($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}::jsonb, $${idx + 8}, $${idx + 9}, $${idx + 10}, $${idx + 11})`);
      values.push(
        row.guildId,
        row.year,
        row.userId,
        row.sessionKind,
        row.statusOrName.slice(0, 160),
        (row.details ?? "").slice(0, 200),
        (row.stateText ?? "").slice(0, 200),
        JSON.stringify(row.extra ?? {}),
        row.startedAt.toISOString(),
        row.endedAt.toISOString(),
        row.durationSec,
        row.sessionKey ?? null,
      );
      idx += 12;
    }
    await pool.query(
      `
        INSERT INTO wrapped_presence_sessions (
          guild_id, year, user_id, session_kind, status_or_name, details, state_text, extra, started_at, ended_at, duration_sec, session_key
        ) VALUES ${placeholders.join(", ")}
        ON CONFLICT (session_key) WHERE session_key IS NOT NULL
        DO UPDATE SET
          ended_at = GREATEST(wrapped_presence_sessions.ended_at, EXCLUDED.ended_at),
          duration_sec = GREATEST(wrapped_presence_sessions.duration_sec, EXCLUDED.duration_sec)
      `,
      values,
    );
  }
}
