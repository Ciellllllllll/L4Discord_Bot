import type { Client, VoiceState } from "discord.js";
import type { Pool } from "pg";

const MAX_OPEN_SESSION_SEC = 24 * 60 * 60;
const MAX_OPEN_SESSION_MS = MAX_OPEN_SESSION_SEC * 1000;
const SESSION_BATCH_SIZE = 1000;
const postgresVcUpdateQueues = new WeakMap<Pool, Map<string, Promise<void>>>();

type OpenSessionRow = {
  id: string;
  user_id: string;
  started_at: string;
};

type SessionClose = {
  id: string;
  endedAt: string;
  durationSec: number;
};

type SessionStart = {
  userId: string;
  channelId: string;
};

function closeTimeForStartedAt(startedAt: string, now: Date): { endedAt: string; durationSec: number } {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) {
    return { endedAt: now.toISOString(), durationSec: 0 };
  }
  const rawDurationMs = Math.max(0, now.getTime() - startMs);
  const cappedDurationMs = Math.min(rawDurationMs, MAX_OPEN_SESSION_MS);
  const endedMs = startMs + cappedDurationMs;
  return {
    endedAt: new Date(endedMs).toISOString(),
    durationSec: Math.floor(cappedDurationMs / 1000),
  };
}
function isOpenSessionStale(startedAt: string, now: Date): boolean {
  const startMs = Date.parse(startedAt);
  return Number.isFinite(startMs) && now.getTime() - startMs > MAX_OPEN_SESSION_MS;
}

async function closeOpenSessionPostgres(pool: Pool, guildId: string, userId: string): Promise<void> {
  const rows = await pool.query<{ id: number; started_at: string }>(
    `SELECT id, started_at FROM sessions WHERE guild_id = $1 AND user_id = $2 AND ended_at IS NULL ORDER BY id`,
    [guildId, userId],
  );
  if (rows.rowCount === 0) return;
  const now = new Date();
  for (const row of rows.rows) {
    const closed = closeTimeForStartedAt(row.started_at, now);
    await pool.query(
      `UPDATE sessions SET ended_at = $1, duration_sec = $2 WHERE id = $3`,
      [closed.endedAt, closed.durationSec, row.id],
    );
  }
}

async function startSessionPostgres(pool: Pool, guildId: string, userId: string, channelId: string): Promise<void> {
  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO sessions (guild_id, user_id, channel_id, started_at, ended_at, duration_sec)
     VALUES ($1, $2, $3, $4, NULL, NULL)`,
    [guildId, userId, channelId, now],
  );
}

/**
 * 複数の open 行の終了を、1000件ずつの UPDATE にまとめて書き込む。
 * 1件ずつ UPDATE すると接続人数の分だけ DB との往復が増えるため、ID の配列で一括更新する。
 */
async function closeSessionsBatchPostgres(
  pool: Pool,
  closes: readonly SessionClose[],
): Promise<void> {
  for (let offset = 0; offset < closes.length; offset += SESSION_BATCH_SIZE) {
    const chunk = closes.slice(offset, offset + SESSION_BATCH_SIZE);
    await pool.query(
      `UPDATE sessions AS s
       SET ended_at = v.ended_at, duration_sec = v.duration_sec
       FROM unnest($1::bigint[], $2::text[], $3::bigint[])
         AS v(id, ended_at, duration_sec)
       WHERE s.id = v.id`,
      [
        chunk.map((close) => close.id),
        chunk.map((close) => close.endedAt),
        chunk.map((close) => close.durationSec),
      ],
    );
  }
}

/**
 * 複数ユーザーのセッション開始を、1000件ずつの INSERT にまとめて書き込む。
 * 開始時刻は呼び出し側で揃えた値を使う。
 */
async function startSessionsBatchPostgres(
  pool: Pool,
  guildId: string,
  starts: readonly SessionStart[],
  startedAt: string,
): Promise<void> {
  for (let offset = 0; offset < starts.length; offset += SESSION_BATCH_SIZE) {
    const chunk = starts.slice(offset, offset + SESSION_BATCH_SIZE);
    await pool.query(
      `INSERT INTO sessions (guild_id, user_id, channel_id, started_at, ended_at, duration_sec)
       SELECT $1::text, v.user_id, v.channel_id, $2::text, NULL, NULL
       FROM unnest($3::text[], $4::text[]) AS v(user_id, channel_id)`,
      [
        guildId,
        startedAt,
        chunk.map((start) => start.userId),
        chunk.map((start) => start.channelId),
      ],
    );
  }
}

function runPostgresVcUserUpdate(pool: Pool, userId: string, task: () => Promise<void>): Promise<void> {
  let byUser = postgresVcUpdateQueues.get(pool);
  if (!byUser) {
    byUser = new Map();
    postgresVcUpdateQueues.set(pool, byUser);
  }
  const previous = byUser.get(userId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const cleanup = next.finally(() => {
    if (byUser?.get(userId) === cleanup) byUser.delete(userId);
  });
  byUser.set(userId, cleanup);
  return next;
}

function dbSnowflakeToString(value: bigint | number | string): string | null {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : null;
  }
  if (!Number.isSafeInteger(value)) return null;
  return BigInt(value).toString();
}

export async function endOpenVcSessionForMemberPostgres(
  pool: Pool,
  guildId: string,
  userId: string,
): Promise<void> {
  await runPostgresVcUserUpdate(pool, userId, () => closeOpenSessionPostgres(pool, guildId, userId));
}

export async function reconcileVcTimeSessionsAtReadyPostgres(
  client: Client,
  pool: Pool,
  targetGuildId: string,
): Promise<void> {
  const guild = client.guilds.cache.get(targetGuildId);
  if (!guild) return;

  // 接続中のメンバー。キーはユーザー ID、値は参加中のボイスチャンネル ID
  const liveChannelByUserId = new Map<string, string>();
  for (const member of guild.members.cache.values()) {
    const channelId = member.voice?.channelId;
    if (channelId) {
      liveChannelByUserId.set(member.id, channelId);
    }
  }

  // ギルドの open 行を1回で取得し、user_id ごとに ID 順でまとめる
  const openRows = await pool.query<OpenSessionRow>(
    `SELECT id, user_id, started_at FROM sessions
     WHERE guild_id = $1 AND ended_at IS NULL ORDER BY id`,
    [guild.id],
  );
  const openRowsByUserId = new Map<string, { id: string; startedAt: string }[]>();
  for (const row of openRows.rows) {
    const rows = openRowsByUserId.get(row.user_id) ?? [];
    rows.push({ id: row.id, startedAt: row.started_at });
    openRowsByUserId.set(row.user_id, rows);
  }

  const now = new Date();
  const rowsToClose: SessionClose[] = [];
  const rowsToStart: SessionStart[] = [];

  // 接続中のメンバーは、open 行が無ければ開始し、複数ある・24時間を超えた行があれば閉じて開始し直す
  for (const [userId, channelId] of liveChannelByUserId.entries()) {
    const rows = openRowsByUserId.get(userId) ?? [];
    if (rows.length === 0) {
      rowsToStart.push({ userId, channelId });
      continue;
    }
    const isStaleOrDuplicate =
      rows.length > 1 || rows.some((row) => isOpenSessionStale(row.startedAt, now));
    if (!isStaleOrDuplicate) {
      continue;
    }
    for (const row of rows) {
      const closed = closeTimeForStartedAt(row.startedAt, now);
      rowsToClose.push({ id: row.id, endedAt: closed.endedAt, durationSec: closed.durationSec });
    }
    rowsToStart.push({ userId, channelId });
  }

  // 退出済みユーザーの open 行を閉じる。DB の user_id が数値でなければ従来どおり触らない
  const exitedUserIds = new Set<string>();
  for (const row of openRows.rows) {
    const userId = dbSnowflakeToString(row.user_id);
    if (!userId) {
      continue;
    }
    if (liveChannelByUserId.has(userId)) {
      continue;
    }
    if (exitedUserIds.has(userId)) {
      continue;
    }
    exitedUserIds.add(userId);
    const rows = openRowsByUserId.get(userId) ?? [];
    for (const openRow of rows) {
      const closed = closeTimeForStartedAt(openRow.startedAt, now);
      rowsToClose.push({
        id: openRow.id,
        endedAt: closed.endedAt,
        durationSec: closed.durationSec,
      });
    }
  }

  // 更新と挿入をまとめて実行する（閉じた行と同じユーザーの新しい open 行を作る）
  await closeSessionsBatchPostgres(pool, rowsToClose);
  await startSessionsBatchPostgres(pool, guild.id, rowsToStart, now.toISOString());
}

export async function trackVoiceStateUpdatePostgres(
  pool: Pool,
  oldS: VoiceState,
  newS: VoiceState,
  targetGuildId: string,
): Promise<void> {
  if (newS.guild.id !== targetGuildId) return;
  if (newS.member?.user.bot) return;
  const guildId = newS.guild.id;
  const userId = newS.id;
  const oldCh = oldS.channelId;
  const newCh = newS.channelId;

  if (oldCh && newCh && oldCh === newCh) return;

  await runPostgresVcUserUpdate(pool, userId, async () => {
    await closeOpenSessionPostgres(pool, guildId, userId);
    if (newCh) await startSessionPostgres(pool, guildId, userId, newCh);
  });
}
