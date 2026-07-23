import type { Pool, PoolClient } from "pg";
import { ulid } from "ulid";
import {
  encodeCharacterCursor,
  type CharacterListOptions,
  type CharacterRecord,
  type ContentStore,
  type UploadRecord,
  type UserChatProfile,
} from "./content.js";

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Invalid PostgreSQL identifier");
  return `"${value}"`;
}

class InvalidPortraitAssetError extends Error {
  readonly statusCode = 400;

  constructor() {
    super("Portrait asset is unavailable");
  }
}

interface CharacterRow {
  id: string;
  owner_discord_user_id: string;
  name: string;
  description: string;
  system_prompt: string;
  first_message: string;
  visibility: "private" | "guild";
  publication_status: "draft" | "published" | "suspended" | "deleted";
  tags: string[] | null;
  portrait_asset_id: string | null;
  portrait_status: UploadRecord["status"] | null;
  created_at: Date;
  updated_at: Date;
}

interface UploadRow {
  id: string;
  owner_discord_user_id: string;
  storage_key: string;
  original_filename: string;
  mime_type: "image/webp";
  byte_size: string | number;
  width: number;
  height: number;
  review_status: UploadRecord["status"];
  review_reason: string | null;
  created_at: Date;
}

function characterFromRow(row: CharacterRow): CharacterRecord {
  return {
    id: row.id,
    ownerDiscordUserId: row.owner_discord_user_id,
    name: row.name,
    summary: row.description,
    systemPrompt: row.system_prompt,
    firstMessage: row.first_message,
    visibility: row.visibility,
    status: row.publication_status,
    tags: row.tags ?? [],
    portraitAssetId: row.portrait_asset_id,
    portraitStatus: row.portrait_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function uploadFromRow(row: UploadRow): UploadRecord {
  return {
    id: row.id,
    ownerDiscordUserId: row.owner_discord_user_id,
    storageKey: row.storage_key,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    width: row.width,
    height: row.height,
    status: row.review_status,
    reviewReason: row.review_reason,
    createdAt: row.created_at,
  };
}

export class PgContentStore implements ContentStore {
  private readonly schema: string;

  constructor(private readonly pool: Pool, schema: string) {
    this.schema = quoteIdentifier(schema);
  }

  private characterSelect(): string {
    return `
      SELECT c.*,
        COALESCE((SELECT array_agg(ct.tag ORDER BY ct.tag) FROM ${this.schema}.character_tags ct WHERE ct.character_id=c.id), ARRAY[]::text[]) tags,
        portrait.asset_id portrait_asset_id,
        portrait.review_status portrait_status
      FROM ${this.schema}.characters c
      LEFT JOIN LATERAL (
        SELECT ca.asset_id, ua.review_status
        FROM ${this.schema}.character_assets ca
        JOIN ${this.schema}.upload_assets ua ON ua.id=ca.asset_id AND ua.deleted_at IS NULL
        WHERE ca.character_id=c.id AND ca.asset_kind='portrait'
        ORDER BY ca.position, ca.created_at
        LIMIT 1
      ) portrait ON true`;
  }

  private async attachTagsAndPortrait(
    client: PoolClient,
    character: CharacterRecord,
  ): Promise<void> {
    await client.query(`DELETE FROM ${this.schema}.character_tags WHERE character_id=$1`, [character.id]);
    if (character.tags.length > 0) {
      await client.query(
        `INSERT INTO ${this.schema}.character_tags (id,character_id,tag)
         SELECT id,$1,tag FROM unnest($2::text[],$3::text[]) AS tag_values(id,tag)`,
        [character.id, character.tags.map(() => ulid()), character.tags],
      );
    }
    if (character.portraitAssetId) {
      const eligible = await client.query(
        `SELECT id FROM ${this.schema}.upload_assets
         WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL
           AND review_status IN ('pending','approved')
         FOR UPDATE`,
        [character.portraitAssetId, character.ownerDiscordUserId],
      );
      if (!eligible.rowCount) throw new InvalidPortraitAssetError();
    }
    await client.query(
      `DELETE FROM ${this.schema}.character_assets WHERE character_id=$1 AND asset_kind='portrait'`,
      [character.id],
    );
    if (character.portraitAssetId) {
      await client.query(
        `INSERT INTO ${this.schema}.character_assets (id,character_id,asset_id,asset_kind)
         VALUES ($1,$2,$3,'portrait')`,
        [ulid(), character.id, character.portraitAssetId],
      );
    }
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

  async createCharacter(value: CharacterRecord): Promise<CharacterRecord> {
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO ${this.schema}.characters
         (id,owner_discord_user_id,name,description,system_prompt,first_message,visibility,publication_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          value.id, value.ownerDiscordUserId, value.name, value.summary, value.systemPrompt,
          value.firstMessage, value.visibility, value.status, value.createdAt, value.updatedAt,
        ],
      );
      await this.attachTagsAndPortrait(client, value);
      return (await this.getVisibleCharacterWithClient(client, value.id, value.ownerDiscordUserId, false))!;
    });
  }

  async updateOwnedCharacter(id: string, ownerDiscordUserId: string, value: CharacterRecord): Promise<CharacterRecord | null> {
    return this.transaction(async (client) => {
      const result = await client.query(
        `UPDATE ${this.schema}.characters SET
         name=$3,description=$4,system_prompt=$5,first_message=$6,visibility=$7,publication_status=$8,updated_at=$9
         WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL RETURNING id`,
        [id, ownerDiscordUserId, value.name, value.summary, value.systemPrompt, value.firstMessage, value.visibility, value.status, value.updatedAt],
      );
      if (!result.rowCount) return null;
      await this.attachTagsAndPortrait(client, value);
      return this.getVisibleCharacterWithClient(client, id, ownerDiscordUserId, false);
    });
  }

  async softDeleteOwnedCharacter(id: string, ownerDiscordUserId: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.schema}.characters
       SET publication_status='deleted',deleted_at=$3,purge_after=$3 + interval '90 days',updated_at=$3
       WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL`,
      [id, ownerDiscordUserId, now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private async getVisibleCharacterWithClient(
    client: Pick<PoolClient, "query">,
    id: string,
    requesterDiscordUserId: string,
    isOwner: boolean,
  ): Promise<CharacterRecord | null> {
    const result = await client.query<CharacterRow>(
      `${this.characterSelect()}
       WHERE c.id=$1 AND c.deleted_at IS NULL
         AND (c.owner_discord_user_id=$2 OR $3::boolean OR (c.visibility='guild' AND c.publication_status='published'))`,
      [id, requesterDiscordUserId, isOwner],
    );
    return result.rows[0] ? characterFromRow(result.rows[0]) : null;
  }

  async getVisibleCharacter(id: string, requesterDiscordUserId: string, isOwner: boolean): Promise<CharacterRecord | null> {
    return this.getVisibleCharacterWithClient(this.pool, id, requesterDiscordUserId, isOwner);
  }

  async listCharacters(options: CharacterListOptions): Promise<{ items: CharacterRecord[]; nextCursor: string | null }> {
    const values: unknown[] = [options.requesterDiscordUserId, options.isOwner, options.limit + 1];
    const filters = ["c.deleted_at IS NULL"];
    if (options.scope === "mine") filters.push("c.owner_discord_user_id=$1");
    if (options.scope === "explore") filters.push("c.visibility='guild'", "c.publication_status='published'");
    if (options.scope === "all") filters.push("$2::boolean");
    if (options.query) {
      values.push(`%${options.query.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`);
      const index = values.length;
      filters.push(`(c.name ILIKE $${index} ESCAPE '\\' OR c.description ILIKE $${index} ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM ${this.schema}.character_tags search_tag
        WHERE search_tag.character_id=c.id AND search_tag.tag ILIKE $${index} ESCAPE '\\'
      ))`);
    }
    if (options.tag) {
      values.push(options.tag);
      filters.push(`EXISTS (SELECT 1 FROM ${this.schema}.character_tags exact_tag WHERE exact_tag.character_id=c.id AND exact_tag.tag=$${values.length})`);
    }
    if (options.cursor) {
      values.push(options.cursor.createdAt, options.cursor.id);
      filters.push(`(c.created_at,c.id)<($${values.length - 1},$${values.length})`);
    }
    const result = await this.pool.query<CharacterRow>(
      `${this.characterSelect()}
       WHERE ${filters.join(" AND ")}
       ORDER BY c.created_at DESC,c.id DESC
       LIMIT $3`,
      values,
    );
    const hasMore = result.rows.length > options.limit;
    const rows = result.rows.slice(0, options.limit);
    const last = rows.at(-1);
    return {
      items: rows.map(characterFromRow),
      nextCursor: hasMore && last
        ? encodeCharacterCursor({ createdAt: last.created_at, id: last.id })
        : null,
    };
  }

  async getUserChatProfile(discordUserId: string): Promise<UserChatProfile | null> {
    const result = await this.pool.query<{
      discord_user_id: string; display_name: string; description: string; pronouns: string; pinned_notes: string; updated_at: Date;
    }>(
      `SELECT * FROM ${this.schema}.user_chat_profiles WHERE discord_user_id=$1`,
      [discordUserId],
    );
    const row = result.rows[0];
    return row ? {
      discordUserId: row.discord_user_id,
      displayName: row.display_name,
      description: row.description,
      pronouns: row.pronouns,
      pinnedNotes: row.pinned_notes,
      updatedAt: row.updated_at,
    } : null;
  }

  async upsertUserChatProfile(value: UserChatProfile): Promise<UserChatProfile> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.user_chat_profiles
       (discord_user_id,display_name,description,pronouns,pinned_notes,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (discord_user_id) DO UPDATE SET
       display_name=EXCLUDED.display_name,description=EXCLUDED.description,
       pronouns=EXCLUDED.pronouns,pinned_notes=EXCLUDED.pinned_notes,updated_at=EXCLUDED.updated_at`,
      [value.discordUserId, value.displayName, value.description, value.pronouns, value.pinnedNotes, value.updatedAt],
    );
    return value;
  }

  async createReport(value: {
    id: string; reporterDiscordUserId: string; characterId: string; category: string; reason: string; now: Date;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.reports
       (id,reporter_discord_user_id,character_id,category,reason,created_at)
       SELECT $1,$2,c.id,$4,$5,$6
       FROM ${this.schema}.characters c
       WHERE c.id=$3 AND c.owner_discord_user_id<>$2
         AND c.visibility='guild' AND c.publication_status='published' AND c.deleted_at IS NULL`,
      [value.id, value.reporterDiscordUserId, value.characterId, value.category, value.reason, value.now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async createUpload(value: UploadRecord): Promise<UploadRecord> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.upload_assets
       (id,owner_discord_user_id,storage_key,original_filename,mime_type,byte_size,width,height,review_status,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)`,
      [value.id, value.ownerDiscordUserId, value.storageKey, value.originalFilename, value.mimeType, value.byteSize, value.width, value.height, value.createdAt],
    );
    return value;
  }

  private async queryUpload(queryable: Pick<Pool | PoolClient, "query">, sql: string, values: unknown[]): Promise<UploadRecord | null> {
    const result = await queryable.query<UploadRow>(sql, values);
    return result.rows[0] ? uploadFromRow(result.rows[0]) : null;
  }

  async getAccessibleUpload(id: string, requesterDiscordUserId: string, isOwner: boolean): Promise<UploadRecord | null> {
    return this.queryUpload(
      this.pool,
      `SELECT * FROM ${this.schema}.upload_assets
       WHERE id=$1 AND deleted_at IS NULL
         AND (owner_discord_user_id=$2 OR $3::boolean OR review_status='approved')`,
      [id, requesterDiscordUserId, isOwner],
    );
  }

  async listOwnedUploads(ownerDiscordUserId: string): Promise<UploadRecord[]> {
    const result = await this.pool.query<UploadRow>(
      `SELECT * FROM ${this.schema}.upload_assets
       WHERE owner_discord_user_id=$1 AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      [ownerDiscordUserId],
    );
    return result.rows.map(uploadFromRow);
  }

  async listPendingUploads(limit: number): Promise<UploadRecord[]> {
    const result = await this.pool.query<UploadRow>(
      `SELECT * FROM ${this.schema}.upload_assets
       WHERE review_status='pending' AND deleted_at IS NULL
       ORDER BY created_at LIMIT $1`,
      [limit],
    );
    return result.rows.map(uploadFromRow);
  }

  async reviewUpload(value: {
    id: string; actorDiscordUserId: string; action: "approve" | "reject" | "delete"; reason: string; now: Date;
  }): Promise<UploadRecord | null> {
    return this.transaction(async (client) => {
      const status = value.action === "approve" ? "approved" : value.action === "reject" ? "rejected" : "deleted";
      const result = await client.query<UploadRow>(
        `UPDATE ${this.schema}.upload_assets SET
         review_status=$2,review_reason=$3,reviewed_by_discord_user_id=$4,reviewed_at=$5,
         deleted_at=CASE WHEN $2='deleted' THEN $5 ELSE deleted_at END,
         purge_after=CASE WHEN $2='deleted' THEN $5 ELSE purge_after END
         WHERE id=$1 AND deleted_at IS NULL
           AND (review_status='pending' OR $2='deleted')
         RETURNING *`,
        [value.id, status, value.reason, value.actorDiscordUserId, value.now],
      );
      const row = result.rows[0];
      if (!row) return null;
      if (value.action !== "approve") {
        await client.query(
          `DELETE FROM ${this.schema}.character_assets WHERE asset_id=$1`,
          [value.id],
        );
      }
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,$3,'upload_asset',$4,$5,$6::jsonb,$7)`,
        [ulid(), value.actorDiscordUserId, `upload.${value.action}`, value.id, value.reason, JSON.stringify({ status }), value.now],
      );
      return uploadFromRow(row);
    });
  }
}
