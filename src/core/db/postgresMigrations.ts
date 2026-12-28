import type { Pool } from "pg";
import type { PgQueryable } from "./postgres.js";

// 新しい表では、日時は timestamptz、Discord の ID（guild_id / channel_id / user_id / message_id など）は text で持つ。
// 既存の text の日時列や bigint の ID 列は、本番データの変換を避けるため型を変えずに残し、読み書き側で扱いを揃える。

export type PostgresMigration = {
  version: number;
  name: string;
  apply: (pool: PgQueryable) => Promise<void>;
};

export async function applyPostgresMigrations(pool: Pool, migrations: PostgresMigration[]): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  let migrationError: unknown = null;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext(current_schema() || ':postgres_schema_migrations'))");
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS postgres_schema_migrations (
        version integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      const existing = await client.query("SELECT 1 FROM postgres_schema_migrations WHERE version = $1", [migration.version]);
      if ((existing.rowCount ?? 0) > 0) continue;
      await client.query("BEGIN");
      try {
        await migration.apply(client);
        await client.query(
          "INSERT INTO postgres_schema_migrations (version, name) VALUES ($1, $2)",
          [migration.version, migration.name],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    migrationError = error;
    throw error;
  } finally {
    try {
      if (locked) {
        await client.query("SELECT pg_advisory_unlock(hashtext(current_schema() || ':postgres_schema_migrations'))");
      }
    } catch (unlockError) {
      // eslint-disable-next-line no-unsafe-finally -- surface unlock failure only when the migration itself succeeded
      if (!migrationError) throw unlockError;
    } finally {
      client.release();
    }
  }
}
