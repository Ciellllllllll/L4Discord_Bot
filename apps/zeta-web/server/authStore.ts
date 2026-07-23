import type { Pool } from "pg";
import { ulid } from "ulid";
import type { AuthStore, OAuthTransaction, StoredSession, StoredUser } from "./auth.js";

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Invalid PostgreSQL identifier");
  return `"${value}"`;
}

export class PgAuthStore implements AuthStore {
  private readonly schema: string;

  constructor(private readonly pool: Pool, schema: string) {
    this.schema = quoteIdentifier(schema);
  }

  async createOAuthTransaction(value: OAuthTransaction): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.oauth_transactions
       (id, state_hash, nonce_hash, pkce_verifier, redirect_uri, expires_at, used_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [value.id, value.stateHash, value.nonceHash, value.pkceVerifier, value.redirectUri, value.expiresAt, value.usedAt, value.createdAt],
    );
  }

  async consumeOAuthTransaction(stateHash: string, nonceHash: string, now: Date): Promise<OAuthTransaction | null> {
    const result = await this.pool.query<{
      id: string; state_hash: string; nonce_hash: string; pkce_verifier: string; redirect_uri: string;
      expires_at: Date; used_at: Date | null; created_at: Date;
    }>(
      `UPDATE ${this.schema}.oauth_transactions SET used_at=$3
       WHERE state_hash=$1 AND nonce_hash=$2 AND used_at IS NULL AND expires_at>$3
       RETURNING *`,
      [stateHash, nonceHash, now],
    );
    const row = result.rows[0];
    return row ? {
      id: row.id, stateHash: row.state_hash, nonceHash: row.nonce_hash,
      pkceVerifier: row.pkce_verifier, redirectUri: row.redirect_uri,
      expiresAt: row.expires_at, usedAt: row.used_at, createdAt: row.created_at,
    } : null;
  }

  async findUser(discordUserId: string): Promise<StoredUser | null> {
    const result = await this.pool.query<{
      discord_user_id: string; username: string; display_name: string; avatar_hash: string | null; suspended_at: Date | null;
    }>(`SELECT discord_user_id,username,display_name,avatar_hash,suspended_at FROM ${this.schema}.users WHERE discord_user_id=$1 AND deleted_at IS NULL`, [discordUserId]);
    const row = result.rows[0];
    return row ? {
      discordUserId: row.discord_user_id, username: row.username, displayName: row.display_name,
      avatar: row.avatar_hash, suspendedAt: row.suspended_at,
    } : null;
  }

  async upsertUser(user: StoredUser): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.users (discord_user_id,username,display_name,avatar_hash)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (discord_user_id) DO UPDATE SET
       username=EXCLUDED.username,display_name=EXCLUDED.display_name,avatar_hash=EXCLUDED.avatar_hash,updated_at=now()`,
      [user.discordUserId, user.username, user.displayName, user.avatar],
    );
  }

  async replaceUserSession(session: StoredSession, now: Date): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`zeta-session:${session.discordUserId}`]);
      await client.query(
        `UPDATE ${this.schema}.sessions SET revoked_at=$2
         WHERE discord_user_id=$1 AND revoked_at IS NULL`,
        [session.discordUserId, now],
      );
      await client.query(
        `INSERT INTO ${this.schema}.sessions
         (id,discord_user_id,session_hash,discord_membership_checked_at,last_seen_at,expires_at,revoked_at,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [session.id, session.discordUserId, session.sessionHash, session.membershipCheckedAt, session.lastSeenAt, session.expiresAt, session.revokedAt, session.createdAt],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findSession(sessionHash: string): Promise<StoredSession | null> {
    const result = await this.pool.query<{
      id: string; session_hash: string; discord_user_id: string; discord_membership_checked_at: Date;
      last_seen_at: Date; expires_at: Date; revoked_at: Date | null; created_at: Date;
    }>(`SELECT * FROM ${this.schema}.sessions WHERE session_hash=$1`, [sessionHash]);
    const row = result.rows[0];
    return row ? {
      id: row.id, sessionHash: row.session_hash, discordUserId: row.discord_user_id,
      membershipCheckedAt: row.discord_membership_checked_at, lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at, revokedAt: row.revoked_at, createdAt: row.created_at,
    } : null;
  }

  async touchSession(sessionHash: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE ${this.schema}.sessions SET last_seen_at=$2 WHERE session_hash=$1`, [sessionHash, now]);
  }
  async markMembershipChecked(sessionHash: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE ${this.schema}.sessions SET discord_membership_checked_at=$2 WHERE session_hash=$1`, [sessionHash, now]);
  }
  async revokeSession(sessionHash: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE ${this.schema}.sessions SET revoked_at=COALESCE(revoked_at,$2) WHERE session_hash=$1`, [sessionHash, now]);
  }
  async getConsent(discordUserId: string): Promise<string | null> {
    const result = await this.pool.query<{ policy_version: string }>(
      `SELECT policy_version FROM ${this.schema}.consents
       WHERE discord_user_id=$1 AND revoked_at IS NULL ORDER BY accepted_at DESC LIMIT 1`,
      [discordUserId],
    );
    return result.rows[0]?.policy_version ?? null;
  }
  async saveConsent(discordUserId: string, policyVersion: string, now: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.consents
       (id,discord_user_id,policy_version,age_confirmed,accepted_at)
       VALUES ($1,$2,$3,true,$4)`,
      [ulid(), discordUserId, policyVersion, now],
    );
  }

  async revokeConsent(discordUserId: string, now: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.consents
       SET revoked_at=$2 WHERE discord_user_id=$1 AND revoked_at IS NULL`,
      [discordUserId, now],
    );
  }

  async requestAccountDeletion(discordUserId: string, now: Date): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query(
        `SELECT discord_user_id FROM ${this.schema}.users
         WHERE discord_user_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [discordUserId],
      );
      if (!user.rowCount) throw Object.assign(new Error("User not found"), { statusCode: 404 });
      await client.query(
        `UPDATE ${this.schema}.users
         SET deleted_at=$2::timestamptz,
           purge_after=$2::timestamptz + interval '90 days',updated_at=$2::timestamptz
         WHERE discord_user_id=$1`,
        [discordUserId, now],
      );
      await client.query(
        `UPDATE ${this.schema}.consents SET revoked_at=COALESCE(revoked_at,$2::timestamptz)
         WHERE discord_user_id=$1`,
        [discordUserId, now],
      );
      await client.query(
        `UPDATE ${this.schema}.sessions SET revoked_at=COALESCE(revoked_at,$2::timestamptz)
         WHERE discord_user_id=$1`,
        [discordUserId, now],
      );
      await client.query(
        `UPDATE ${this.schema}.characters
         SET visibility='private',publication_status='deleted',
           deleted_at=COALESCE(deleted_at,$2::timestamptz),
           purge_after=$2::timestamptz + interval '90 days',updated_at=$2::timestamptz
         WHERE owner_discord_user_id=$1 AND deleted_at IS NULL`,
        [discordUserId, now],
      );
      await client.query(
        `UPDATE ${this.schema}.rooms r
         SET deleted_at=COALESCE(r.deleted_at,$2::timestamptz),
           purge_after=$2::timestamptz + interval '90 days',updated_at=$2::timestamptz
         WHERE r.deleted_at IS NULL AND (
           r.owner_discord_user_id=$1 OR r.character_id IN (
             SELECT c.id FROM ${this.schema}.characters c WHERE c.owner_discord_user_id=$1
           )
         )`,
        [discordUserId, now],
      );
      await client.query(
        `UPDATE ${this.schema}.upload_assets
         SET review_status='deleted',deleted_at=COALESCE(deleted_at,$2::timestamptz),
           purge_after=$2::timestamptz + interval '90 days'
         WHERE owner_discord_user_id=$1 AND deleted_at IS NULL`,
        [discordUserId, now],
      );
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,'account.delete_requested','user',$2,'user_request','{}'::jsonb,$3)`,
        [ulid(), discordUserId, now],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
