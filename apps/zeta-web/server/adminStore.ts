import type { Pool, PoolClient } from "pg";
import { ulid } from "ulid";
import type { AdminAccessGrant, AdminStore } from "./admin.js";

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Invalid PostgreSQL identifier");
  return `"${value}"`;
}

function searchPattern(value: string | null): string | null {
  return value ? `%${value.replaceAll("%", "\\%").replaceAll("_", "\\_")}%` : null;
}

export class PgAdminStore implements AdminStore {
  private readonly schema: string;

  constructor(private readonly pool: Pool, schema: string) {
    this.schema = quoteIdentifier(schema);
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async dashboard(): Promise<Record<string, number>> {
    const result = await this.pool.query<{
      pending_uploads: string; open_reports: string; suspended_users: string; active_sessions: string;
    }>(
      `SELECT
        (SELECT count(*) FROM ${this.schema}.upload_assets WHERE review_status='pending' AND deleted_at IS NULL) pending_uploads,
        (SELECT count(*) FROM ${this.schema}.reports WHERE status='open') open_reports,
        (SELECT count(*) FROM ${this.schema}.users WHERE suspended_at IS NOT NULL AND deleted_at IS NULL) suspended_users,
        (SELECT count(*) FROM ${this.schema}.sessions WHERE revoked_at IS NULL AND expires_at>now()) active_sessions`,
    );
    const row = result.rows[0];
    return {
      pendingUploads: Number(row?.pending_uploads ?? 0),
      openReports: Number(row?.open_reports ?? 0),
      suspendedUsers: Number(row?.suspended_users ?? 0),
      activeSessions: Number(row?.active_sessions ?? 0),
    };
  }

  async listUsers(options: { query: string | null; limit: number }): Promise<unknown[]> {
    const result = await this.pool.query(
      `SELECT discord_user_id "discordUserId",username,display_name "displayName",
        suspended_at "suspendedAt",created_at "createdAt"
       FROM ${this.schema}.users
       WHERE (deleted_at IS NULL OR purge_after>now()) AND (
         $1::text IS NULL OR discord_user_id ILIKE $1 ESCAPE '\\'
         OR username ILIKE $1 ESCAPE '\\' OR display_name ILIKE $1 ESCAPE '\\'
       )
       ORDER BY updated_at DESC LIMIT $2`,
      [searchPattern(options.query), options.limit],
    );
    return result.rows;
  }

  async setUserSuspension(value: {
    actorDiscordUserId: string;
    targetDiscordUserId: string;
    suspended: boolean;
    reason: string;
    now: Date;
  }): Promise<boolean> {
    if (value.actorDiscordUserId === value.targetDiscordUserId) return false;
    return this.transaction(async (client) => {
      const locked = await client.query(
        `SELECT discord_user_id FROM ${this.schema}.users
         WHERE discord_user_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [value.targetDiscordUserId],
      );
      if (!locked.rowCount) return false;
      await client.query(
        `UPDATE ${this.schema}.users
         SET suspended_at=CASE WHEN $2::boolean THEN $3::timestamptz ELSE NULL END,updated_at=$3
         WHERE discord_user_id=$1 AND deleted_at IS NULL`,
        [value.targetDiscordUserId, value.suspended, value.now],
      );
      if (value.suspended) {
        await client.query(
          `UPDATE ${this.schema}.sessions SET revoked_at=COALESCE(revoked_at,$2)
           WHERE discord_user_id=$1 AND revoked_at IS NULL`,
          [value.targetDiscordUserId, value.now],
        );
      }
      const action = value.suspended ? "user.suspend" : "user.unsuspend";
      await client.query(
        `INSERT INTO ${this.schema}.moderation_actions
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,$3,'user',$4,$5,$6::jsonb,$7)`,
        [ulid(), value.actorDiscordUserId, action, value.targetDiscordUserId, value.reason, JSON.stringify({ suspended: value.suspended }), value.now],
      );
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,$3,'user',$4,$5,$6::jsonb,$7)`,
        [ulid(), value.actorDiscordUserId, action, value.targetDiscordUserId, value.reason, JSON.stringify({ suspended: value.suspended }), value.now],
      );
      return true;
    });
  }

  async listCharacters(options: { query: string | null; limit: number }): Promise<unknown[]> {
    const result = await this.pool.query(
      `SELECT id,owner_discord_user_id "ownerDiscordUserId",name,
        publication_status status,visibility,updated_at "updatedAt"
       FROM ${this.schema}.characters
       WHERE (deleted_at IS NULL OR purge_after>now()) AND (
         $1::text IS NULL OR name ILIKE $1 ESCAPE '\\'
         OR description ILIKE $1 ESCAPE '\\' OR owner_discord_user_id ILIKE $1 ESCAPE '\\'
       )
       ORDER BY updated_at DESC LIMIT $2`,
      [searchPattern(options.query), options.limit],
    );
    return result.rows;
  }

  async moderateCharacter(value: {
    actorDiscordUserId: string;
    id: string;
    action: "suspend" | "unpublish" | "delete";
    reason: string;
    now: Date;
  }): Promise<boolean> {
    return this.transaction(async (client) => {
      const result = await client.query(
        `UPDATE ${this.schema}.characters SET
          publication_status=CASE
            WHEN $2='suspend' THEN 'suspended'
            WHEN $2='unpublish' THEN 'draft'
            ELSE 'deleted'
          END,
          visibility=CASE WHEN $2 IN ('unpublish','delete') THEN 'private' ELSE visibility END,
          deleted_at=CASE WHEN $2='delete' THEN $3 ELSE deleted_at END,
          purge_after=CASE WHEN $2='delete' THEN $3 + interval '90 days' ELSE purge_after END,
          updated_at=$3
         WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
        [value.id, value.action, value.now],
      );
      if (!result.rowCount) return false;
      await client.query(
        `INSERT INTO ${this.schema}.moderation_actions
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,$3,'character',$4,$5,'{}'::jsonb,$6)`,
        [ulid(), value.actorDiscordUserId, `character.${value.action}`, value.id, value.reason, value.now],
      );
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,$3,'character',$4,$5,'{}'::jsonb,$6)`,
        [ulid(), value.actorDiscordUserId, `character.${value.action}`, value.id, value.reason, value.now],
      );
      return true;
    });
  }

  async listRooms(options: { query: string | null; limit: number }): Promise<unknown[]> {
    const result = await this.pool.query(
      `SELECT r.id,r.owner_discord_user_id "ownerDiscordUserId",r.title,
        c.name "characterName",r.updated_at "updatedAt"
       FROM ${this.schema}.rooms r
       JOIN ${this.schema}.characters c ON c.id=r.character_id
       WHERE (r.deleted_at IS NULL OR r.purge_after>now()) AND (
         $1::text IS NULL OR r.title ILIKE $1 ESCAPE '\\'
         OR r.owner_discord_user_id ILIKE $1 ESCAPE '\\'
         OR c.name ILIKE $1 ESCAPE '\\'
         OR EXISTS (
           SELECT 1 FROM ${this.schema}.room_messages m
           WHERE m.room_id=r.id AND m.deleted_at IS NULL AND m.content ILIKE $1 ESCAPE '\\'
         )
       )
       ORDER BY r.updated_at DESC LIMIT $2`,
      [searchPattern(options.query), options.limit],
    );
    return result.rows;
  }

  async createConversationGrant(value: AdminAccessGrant): Promise<AdminAccessGrant> {
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.conversation_access_grants
       (id,actor_discord_user_id,room_id,reason,expires_at,used_at,created_at)
       SELECT $1,$2,r.id,$4,$5,$6,$7
       FROM ${this.schema}.rooms r
       WHERE r.id=$3 AND (r.deleted_at IS NULL OR r.purge_after>$7)`,
      [value.id, value.actorDiscordUserId, value.roomId, value.reason, value.expiresAt, value.usedAt, value.createdAt],
    );
    if (!result.rowCount) throw Object.assign(new Error("Room not found"), { statusCode: 404 });
    return value;
  }

  async consumeConversationGrant(value: {
    grantId: string;
    actorDiscordUserId: string;
    roomId: string;
    now: Date;
  }): Promise<{ room: unknown; messages: unknown[] } | null> {
    return this.transaction(async (client) => {
      const granted = await client.query<{ reason: string }>(
        `UPDATE ${this.schema}.conversation_access_grants
         SET used_at=$4
         WHERE id=$1 AND actor_discord_user_id=$2 AND room_id=$3
           AND expires_at>$4 AND used_at IS NULL
         RETURNING reason`,
        [value.grantId, value.actorDiscordUserId, value.roomId, value.now],
      );
      const grant = granted.rows[0];
      if (!grant) return null;
      const room = await client.query(
        `SELECT id,owner_discord_user_id "ownerDiscordUserId",title,character_id "characterId",
          created_at "createdAt",updated_at "updatedAt"
         FROM ${this.schema}.rooms WHERE id=$1`,
        [value.roomId],
      );
      const messages = await client.query(
        `SELECT id,branch_id "branchId",parent_message_id "parentMessageId",role,content,status,
          actual_model "actualModel",error_code "errorCode",created_at "createdAt"
         FROM ${this.schema}.room_messages
         WHERE room_id=$1 AND deleted_at IS NULL ORDER BY created_at,id`,
        [value.roomId],
      );
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,'room.view_conversation','room',$3,$4,$5::jsonb,$6)`,
        [ulid(), value.actorDiscordUserId, value.roomId, grant.reason, JSON.stringify({ grantId: value.grantId, messageCount: messages.rows.length }), value.now],
      );
      return { room: room.rows[0], messages: messages.rows };
    });
  }

  async listReports(options: {
    status: "open" | "resolved" | "dismissed" | null;
    limit: number;
  }): Promise<unknown[]> {
    const result = await this.pool.query(
      `SELECT r.id,r.reporter_discord_user_id "reporterDiscordUserId",r.character_id "characterId",
        c.owner_discord_user_id "characterOwnerDiscordUserId",
        r.category,r.reason,r.status,r.assigned_owner_discord_user_id "assignedOwnerDiscordUserId",
        r.resolution_reason "resolutionReason",r.created_at "createdAt",r.resolved_at "resolvedAt"
       FROM ${this.schema}.reports r
       LEFT JOIN ${this.schema}.characters c ON c.id=r.character_id
       WHERE ($1::text IS NULL OR r.status=$1)
       ORDER BY r.created_at DESC LIMIT $2`,
      [options.status, options.limit],
    );
    return result.rows;
  }

  async updateReport(value: {
    id: string;
    actorDiscordUserId: string;
    status: "open" | "resolved" | "dismissed";
    reason: string;
    moderationAction?: {
      type: "suspend_character" | "suspend_user";
    };
    now: Date;
  }): Promise<boolean> {
    return this.transaction(async (client) => {
      const locked = await client.query<{
        character_id: string | null;
        character_owner_discord_user_id: string | null;
      }>(
        `SELECT r.character_id,c.owner_discord_user_id character_owner_discord_user_id
         FROM ${this.schema}.reports r
         LEFT JOIN ${this.schema}.characters c ON c.id=r.character_id
         WHERE r.id=$1 FOR UPDATE OF r`,
        [value.id],
      );
      const report = locked.rows[0];
      if (!report) return false;
      const targetId = value.moderationAction?.type === "suspend_character"
        ? report.character_id
        : value.moderationAction?.type === "suspend_user"
          ? report.character_owner_discord_user_id
          : null;
      if (value.moderationAction && !targetId) {
        throw Object.assign(new Error("Report target is unavailable"), { statusCode: 400 });
      }
      if (value.moderationAction?.type === "suspend_user" && targetId === value.actorDiscordUserId) {
        throw Object.assign(new Error("OWNER cannot suspend self"), { statusCode: 400 });
      }
      const result = await client.query(
        `UPDATE ${this.schema}.reports SET status=$2,
          assigned_owner_discord_user_id=$3,resolution_reason=$4,
          resolved_at=CASE WHEN $2::text='open' THEN NULL ELSE $5::timestamptz END,updated_at=$5
         WHERE id=$1 RETURNING id`,
        [value.id, value.status, value.actorDiscordUserId, value.reason, value.now],
      );
      if (!result.rowCount) return false;
      if (value.moderationAction?.type === "suspend_character") {
        const moderated = await client.query(
          `UPDATE ${this.schema}.characters
           SET publication_status='suspended',updated_at=$2
           WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
          [targetId, value.now],
        );
        if (!moderated.rowCount) throw Object.assign(new Error("Character not found"), { statusCode: 404 });
      }
      if (value.moderationAction?.type === "suspend_user") {
        const moderated = await client.query(
          `UPDATE ${this.schema}.users
           SET suspended_at=$2,updated_at=$2
           WHERE discord_user_id=$1 AND deleted_at IS NULL RETURNING discord_user_id`,
          [targetId, value.now],
        );
        if (!moderated.rowCount) throw Object.assign(new Error("User not found"), { statusCode: 404 });
        await client.query(
          `UPDATE ${this.schema}.sessions SET revoked_at=COALESCE(revoked_at,$2)
           WHERE discord_user_id=$1 AND revoked_at IS NULL`,
          [targetId, value.now],
        );
      }
      if (value.moderationAction) {
        await client.query(
          `INSERT INTO ${this.schema}.moderation_actions
           (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
          [
            ulid(),
            value.actorDiscordUserId,
            `report.${value.moderationAction.type}`,
            value.moderationAction.type === "suspend_user" ? "user" : "character",
            targetId,
            value.reason,
            JSON.stringify({ reportId: value.id }),
            value.now,
          ],
        );
      }
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,'report.update','report',$3,$4,$5::jsonb,$6)`,
        [
          ulid(),
          value.actorDiscordUserId,
          value.id,
          value.reason,
          JSON.stringify({ status: value.status, moderationAction: value.moderationAction ?? null }),
          value.now,
        ],
      );
      return true;
    });
  }

  async listAuditLogs(options: { query: string | null; limit: number }): Promise<unknown[]> {
    const result = await this.pool.query(
      `SELECT id,actor_discord_user_id "actorDiscordUserId",action,target_type "targetType",
        target_id "targetId",reason,metadata,created_at "createdAt"
       FROM ${this.schema}.audit_logs
       WHERE $1::text IS NULL OR action ILIKE $1 ESCAPE '\\'
         OR COALESCE(reason,'') ILIKE $1 ESCAPE '\\'
         OR COALESCE(target_id,'') ILIKE $1 ESCAPE '\\'
       ORDER BY created_at DESC LIMIT $2`,
      [searchPattern(options.query), options.limit],
    );
    return result.rows;
  }
}
