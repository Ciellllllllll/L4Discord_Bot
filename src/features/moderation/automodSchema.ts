import type { PgQueryable } from "../../core/db/postgres.js";

export async function ensurePostgresAutomoderationSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS automod_guild_settings (
      guild_id text PRIMARY KEY,
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// Raidモードの発動・復元状態を保存する表を作成する。
export async function ensurePostgresRaidSessionSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS raid_sessions (
      guild_id text PRIMARY KEY,
      phase text NOT NULL,
      started_at timestamptz NOT NULL,
      started_by text,
      invites_were_paused boolean NOT NULL,
      permission_snapshot jsonb NOT NULL
    );
  `);
}

// 設定の同時更新を検出するための revision 列を足す。
export async function migratePostgresAutomodGuildSettingsRevision(pool: PgQueryable): Promise<void> {
  await pool.query(
    "ALTER TABLE automod_guild_settings ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0",
  );
}
