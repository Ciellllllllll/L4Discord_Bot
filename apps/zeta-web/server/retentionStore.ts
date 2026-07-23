import type { Pool, PoolClient } from "pg";
import { ulid } from "ulid";
import type { RetentionCounts, RetentionStore } from "./retention.js";

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Invalid PostgreSQL identifier");
  return `"${value}"`;
}

interface CountRow {
  users: string;
  messages: string;
  rooms: string;
  characters: string;
  upload_assets: string;
  sessions: string;
  oauth_transactions: string;
  audit_grants: string;
}

function countsFromRow(row: CountRow | undefined): RetentionCounts {
  return {
    users: Number(row?.users ?? 0),
    messages: Number(row?.messages ?? 0),
    rooms: Number(row?.rooms ?? 0),
    characters: Number(row?.characters ?? 0),
    uploadAssets: Number(row?.upload_assets ?? 0),
    sessions: Number(row?.sessions ?? 0),
    oauthTransactions: Number(row?.oauth_transactions ?? 0),
    auditGrants: Number(row?.audit_grants ?? 0),
  };
}

export class PgRetentionStore implements RetentionStore {
  private readonly schema: string;

  constructor(private readonly pool: Pool, schema: string) {
    this.schema = quoteIdentifier(schema);
  }

  private countSql(): string {
    return `SELECT
      (SELECT count(*) FROM ${this.schema}.users WHERE purge_after <= $1) users,
      (SELECT count(*) FROM ${this.schema}.room_messages m
        WHERE m.purge_after <= $1 OR m.room_id IN (
          SELECT r.id FROM ${this.schema}.rooms r
          WHERE r.purge_after <= $1 OR r.character_id IN (
            SELECT c.id FROM ${this.schema}.characters c WHERE c.purge_after <= $1
          )
        )) messages,
      (SELECT count(*) FROM ${this.schema}.rooms r
        WHERE r.purge_after <= $1 OR r.character_id IN (
          SELECT c.id FROM ${this.schema}.characters c WHERE c.purge_after <= $1
        )) rooms,
      (SELECT count(*) FROM ${this.schema}.characters WHERE purge_after <= $1) characters,
      (SELECT count(*) FROM ${this.schema}.upload_assets WHERE purge_after <= $1) upload_assets,
      (SELECT count(*) FROM ${this.schema}.sessions WHERE expires_at <= $1 OR revoked_at <= $1) sessions,
      (SELECT count(*) FROM ${this.schema}.oauth_transactions WHERE expires_at <= $1 OR used_at IS NOT NULL) oauth_transactions,
      (SELECT count(*) FROM ${this.schema}.conversation_access_grants WHERE expires_at <= $1 OR used_at IS NOT NULL) audit_grants`;
  }

  async preview(now: Date): Promise<RetentionCounts> {
    const result = await this.pool.query<CountRow>(this.countSql(), [now]);
    return countsFromRow(result.rows[0]);
  }

  async purgeDatabase(now: Date): Promise<{ counts: RetentionCounts; storageKeys: string[] }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL zeta.retention_mode='on'");
      const counts = countsFromRow((await client.query<CountRow>(this.countSql(), [now])).rows[0]);
      await client.query(
        `DELETE FROM ${this.schema}.audit_logs
         WHERE actor_discord_user_id IN (
           SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1
         ) OR (
           target_type='user' AND target_id IN (
             SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1
           )
         )`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.moderation_actions
         WHERE actor_discord_user_id IN (
           SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1
         ) OR (
           target_type='user' AND target_id IN (
             SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1
           )
         )`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.reports r
         WHERE r.reporter_discord_user_id IN (
           SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1
         ) OR r.character_id IN (
           SELECT id FROM ${this.schema}.characters WHERE purge_after <= $1
         )`,
        [now],
      );
      const queued = await client.query<{ storage_key: string }>(
        `INSERT INTO ${this.schema}.file_deletion_queue
         (id,storage_key,next_attempt_at,created_at,updated_at)
         SELECT $2 || ':' || id,storage_key,$1,$1,$1
         FROM ${this.schema}.upload_assets
         WHERE purge_after <= $1
         ON CONFLICT (storage_key) DO UPDATE SET
           next_attempt_at=LEAST(${this.schema}.file_deletion_queue.next_attempt_at,$1),
           updated_at=$1
         RETURNING storage_key`,
        [now, ulid()],
      );

      await client.query(
        `DELETE FROM ${this.schema}.character_assets ca
         USING ${this.schema}.upload_assets ua
         WHERE ca.asset_id=ua.id AND ua.purge_after <= $1`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.upload_assets WHERE purge_after <= $1`,
        [now],
      );

      await client.query(
        `DELETE FROM ${this.schema}.rooms r
         WHERE r.purge_after <= $1 OR r.character_id IN (
           SELECT c.id FROM ${this.schema}.characters c WHERE c.purge_after <= $1
         )`,
        [now],
      );
      await this.detachExpiredMessages(client, now);
      await client.query(`DELETE FROM ${this.schema}.room_messages WHERE purge_after <= $1`, [now]);

      await client.query(
        `DELETE FROM ${this.schema}.character_assets
         WHERE character_id IN (SELECT id FROM ${this.schema}.characters WHERE purge_after <= $1)`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.characters c
         WHERE c.purge_after <= $1`,
        [now],
      );

      await client.query(
        `DELETE FROM ${this.schema}.sessions WHERE expires_at <= $1 OR revoked_at <= $1`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.oauth_transactions WHERE expires_at <= $1 OR used_at IS NOT NULL`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.conversation_access_grants WHERE expires_at <= $1 OR used_at IS NOT NULL`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.consents
         WHERE discord_user_id IN (SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1)`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.user_chat_profiles
         WHERE discord_user_id IN (SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1)`,
        [now],
      );
      await client.query(
        `DELETE FROM ${this.schema}.sessions
         WHERE discord_user_id IN (SELECT discord_user_id FROM ${this.schema}.users WHERE purge_after <= $1)`,
        [now],
      );
      await client.query(`DELETE FROM ${this.schema}.users WHERE purge_after <= $1`, [now]);
      await client.query("COMMIT");
      return { counts, storageKeys: queued.rows.map((row) => row.storage_key) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async detachExpiredMessages(client: PoolClient, now: Date): Promise<void> {
    await client.query(
      `DELETE FROM ${this.schema}.room_snapshots
       WHERE message_id IN (SELECT id FROM ${this.schema}.room_messages WHERE purge_after <= $1)`,
      [now],
    );
    await client.query(
      `UPDATE ${this.schema}.room_memories SET source_message_id=NULL
       WHERE source_message_id IN (SELECT id FROM ${this.schema}.room_messages WHERE purge_after <= $1)`,
      [now],
    );
    await client.query(
      `UPDATE ${this.schema}.room_branches SET base_message_id=NULL
       WHERE base_message_id IN (SELECT id FROM ${this.schema}.room_messages WHERE purge_after <= $1)`,
      [now],
    );
    await client.query(
      `UPDATE ${this.schema}.room_messages SET parent_message_id=NULL
       WHERE parent_message_id IN (SELECT id FROM ${this.schema}.room_messages WHERE purge_after <= $1)`,
      [now],
    );
  }

  async listFileRetries(now: Date): Promise<string[]> {
    const result = await this.pool.query<{ storage_key: string }>(
      `SELECT storage_key FROM ${this.schema}.file_deletion_queue
       WHERE completed_at IS NULL AND next_attempt_at <= $1
       ORDER BY created_at LIMIT 100`,
      [now],
    );
    return result.rows.map((row) => row.storage_key);
  }

  async markFileDeleted(storageKey: string, now: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.file_deletion_queue
       SET completed_at=$2,last_error=NULL,updated_at=$2 WHERE storage_key=$1`,
      [storageKey, now],
    );
  }

  async markFileRetry(storageKey: string, error: string, now: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.file_deletion_queue SET
       attempts=attempts+1,last_error=$2,
       next_attempt_at=$3 + LEAST(interval '24 hours', interval '5 minutes' * power(2,LEAST(attempts,8))),
       updated_at=$3
       WHERE storage_key=$1 AND completed_at IS NULL`,
      [storageKey, error, now],
    );
  }
}
