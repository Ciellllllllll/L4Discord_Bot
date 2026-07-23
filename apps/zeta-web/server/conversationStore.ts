import type { Pool, PoolClient } from "pg";
import { ulid } from "ulid";
import type {
  ConversationCharacter,
  ConversationMemory,
  ConversationMessage,
  ConversationRoom,
  ConversationStore,
  GenerationReservation,
  MessageStatus,
  ModelTier,
  RoomSnapshot,
} from "./conversation.js";

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Invalid PostgreSQL identifier");
  return `"${value}"`;
}

interface RoomRow {
  id: string;
  owner_discord_user_id: string;
  character_id: string;
  title: string;
  model_key: ModelTier;
  active_branch_id: string;
  generation_state: "idle" | "generating";
  deleted_at: Date | null;
  purge_after: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow {
  id: string;
  room_id: string;
  branch_id: string;
  parent_message_id: string | null;
  role: ConversationMessage["role"];
  content: string;
  status: MessageStatus;
  actual_model: string | null;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

interface MemoryRow {
  id: string;
  room_id: string;
  memory_kind: "pinned" | "summary";
  content: string;
  pinned: boolean;
  created_at: Date;
  updated_at: Date;
}

interface BranchSourceRow extends MessageRow {
  owner_discord_user_id: string;
  character_id: string;
  title: string;
  model_key: ModelTier;
  active_branch_id: string;
  generation_state: "idle" | "generating";
  deleted_at: Date | null;
  purge_after: Date | null;
  room_created_at: Date;
  room_updated_at: Date;
}

function roomFromRow(row: RoomRow): ConversationRoom {
  return {
    id: row.id,
    ownerDiscordUserId: row.owner_discord_user_id,
    characterId: row.character_id,
    title: row.title,
    modelTier: row.model_key,
    activeBranchId: row.active_branch_id,
    generationState: row.generation_state,
    deletedAt: row.deleted_at,
    purgeAfter: row.purge_after,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function messageFromRow(row: MessageRow): ConversationMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    branchId: row.branch_id,
    parentMessageId: row.parent_message_id,
    role: row.role,
    content: row.content,
    status: row.status,
    actualModel: row.actual_model,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function memoryFromRow(row: MemoryRow): ConversationMemory {
  return {
    id: row.id,
    roomId: row.room_id,
    kind: row.memory_kind,
    content: row.content,
    pinned: row.pinned,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PgConversationStore implements ConversationStore {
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

  async getCharacterForRoom(
    characterId: string,
    requesterDiscordUserId: string,
    isOwner: boolean,
  ): Promise<ConversationCharacter | null> {
    const result = await this.pool.query<{
      id: string;
      owner_discord_user_id: string;
      name: string;
      system_prompt: string;
      first_message: string;
    }>(
      `SELECT id,owner_discord_user_id,name,system_prompt,first_message
       FROM ${this.schema}.characters
       WHERE id=$1 AND deleted_at IS NULL
         AND (owner_discord_user_id=$2 OR $3::boolean OR (visibility='guild' AND publication_status='published'))`,
      [characterId, requesterDiscordUserId, isOwner],
    );
    const row = result.rows[0];
    return row ? {
      id: row.id,
      ownerDiscordUserId: row.owner_discord_user_id,
      name: row.name,
      systemPrompt: row.system_prompt,
      firstMessage: row.first_message,
    } : null;
  }

  async createRoom(value: ConversationRoom, firstMessage?: ConversationMessage): Promise<ConversationRoom> {
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO ${this.schema}.rooms
         (id,owner_discord_user_id,character_id,title,model_key,active_branch_id,generation_state,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,NULL,'idle',$6,$7)`,
        [
          value.id,
          value.ownerDiscordUserId,
          value.characterId,
          value.title,
          value.modelTier,
          value.createdAt,
          value.updatedAt,
        ],
      );
      await client.query(
        `INSERT INTO ${this.schema}.room_branches
         (id,room_id,base_message_id,name,created_at)
         VALUES ($1,$2,NULL,'メイン',$3)`,
        [value.activeBranchId, value.id, value.createdAt],
      );
      await client.query(
        `UPDATE ${this.schema}.rooms SET active_branch_id=$2 WHERE id=$1`,
        [value.id, value.activeBranchId],
      );
      if (firstMessage) {
        await client.query(
          `INSERT INTO ${this.schema}.room_messages
           (id,room_id,branch_id,parent_message_id,role,content,status,actual_model,error_code,created_at,updated_at)
           VALUES ($1,$2,$3,NULL,'assistant',$4,'completed',NULL,NULL,$5,$5)`,
          [firstMessage.id, value.id, value.activeBranchId, firstMessage.content, firstMessage.createdAt],
        );
      }
      return value;
    });
  }

  async listRooms(requesterDiscordUserId: string, isOwner: boolean): Promise<ConversationRoom[]> {
    const result = await this.pool.query<RoomRow>(
      `SELECT * FROM ${this.schema}.rooms
       WHERE deleted_at IS NULL AND (owner_discord_user_id=$1 OR $2::boolean)
       ORDER BY updated_at DESC`,
      [requesterDiscordUserId, isOwner],
    );
    return result.rows.map(roomFromRow);
  }

  async getRoom(id: string, requesterDiscordUserId: string, isOwner: boolean): Promise<ConversationRoom | null> {
    const result = await this.pool.query<RoomRow>(
      `SELECT * FROM ${this.schema}.rooms
       WHERE id=$1 AND deleted_at IS NULL
         AND (owner_discord_user_id=$2 OR $3::boolean)`,
      [id, requesterDiscordUserId, isOwner],
    );
    return result.rows[0] ? roomFromRow(result.rows[0]) : null;
  }

  async updateOwnedRoom(
    id: string,
    ownerDiscordUserId: string,
    patch: { title?: string; modelTier?: ModelTier },
    now: Date,
  ): Promise<ConversationRoom | null> {
    const result = await this.pool.query<RoomRow>(
      `UPDATE ${this.schema}.rooms SET
       title=COALESCE($3,title),model_key=COALESCE($4,model_key),updated_at=$5
       WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL
       RETURNING *`,
      [id, ownerDiscordUserId, patch.title ?? null, patch.modelTier ?? null, now],
    );
    return result.rows[0] ? roomFromRow(result.rows[0]) : null;
  }

  async softDeleteOwnedRoom(id: string, ownerDiscordUserId: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.schema}.rooms SET
       deleted_at=$3,purge_after=$3 + interval '90 days',updated_at=$3
       WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL`,
      [id, ownerDiscordUserId, now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listBranchMessages(roomId: string, branchId: string): Promise<ConversationMessage[]> {
    const result = await this.pool.query<MessageRow>(
      `SELECT * FROM ${this.schema}.room_messages
       WHERE room_id=$1 AND branch_id=$2 AND deleted_at IS NULL
       ORDER BY created_at,id`,
      [roomId, branchId],
    );
    return result.rows.map(messageFromRow);
  }

  async getPromptContext(roomId: string, branchId: string) {
    const [profile, memories, messages] = await Promise.all([
      this.pool.query<{
        display_name: string;
        description: string;
        pronouns: string;
        pinned_notes: string;
      }>(
        `SELECT p.display_name,p.description,p.pronouns,p.pinned_notes
         FROM ${this.schema}.rooms r
         LEFT JOIN ${this.schema}.user_chat_profiles p ON p.discord_user_id=r.owner_discord_user_id
         WHERE r.id=$1 AND r.deleted_at IS NULL`,
        [roomId],
      ),
      this.pool.query<MemoryRow>(
        `SELECT * FROM ${this.schema}.room_memories
         WHERE room_id=$1 ORDER BY pinned DESC,updated_at`,
        [roomId],
      ),
      this.listBranchMessages(roomId, branchId),
    ]);
    const profileRow = profile.rows[0];
    return {
      profile: {
        displayName: profileRow?.display_name ?? "旅人",
        description: profileRow?.description ?? "",
        pronouns: profileRow?.pronouns ?? "",
        pinnedNotes: profileRow?.pinned_notes ?? "",
      },
      memories: memories.rows.map(memoryFromRow),
      messages,
    };
  }

  async acquireGenerationLease(value: {
    roomId: string;
    ownerDiscordUserId: string;
    branchId: string;
    now: Date;
  }): Promise<ConversationRoom | "conflict" | null> {
    return this.transaction(async (client) => {
      const result = await client.query<RoomRow>(
        `SELECT * FROM ${this.schema}.rooms
         WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL
         FOR UPDATE`,
        [value.roomId, value.ownerDiscordUserId],
      );
      const row = result.rows[0];
      if (!row) return null;
      if (row.generation_state === "generating") return "conflict";
      const currentRoom = roomFromRow(row);
      if (currentRoom.activeBranchId !== value.branchId) return null;
      await client.query(
        `UPDATE ${this.schema}.rooms
         SET generation_state='generating',updated_at=$3
         WHERE id=$1 AND owner_discord_user_id=$2`,
        [value.roomId, value.ownerDiscordUserId, value.now],
      );
      return { ...currentRoom, generationState: "generating", updatedAt: value.now };
    });
  }

  async beginClassifiedGeneration(value: {
    roomId: string;
    ownerDiscordUserId: string;
    branchId: string;
    content: string;
    now: Date;
  }): Promise<GenerationReservation | null> {
    return this.transaction(async (client) => {
      const result = await client.query<RoomRow>(
        `SELECT * FROM ${this.schema}.rooms
         WHERE id=$1 AND owner_discord_user_id=$2
           AND active_branch_id=$3 AND generation_state='generating'
           AND deleted_at IS NULL
         FOR UPDATE`,
        [value.roomId, value.ownerDiscordUserId, value.branchId],
      );
      const row = result.rows[0];
      if (!row) return null;
      const currentRoom = roomFromRow(row);
      const userMessage: ConversationMessage = {
        id: ulid(),
        roomId: value.roomId,
        branchId: value.branchId,
        parentMessageId: null,
        role: "user",
        content: value.content,
        status: "completed",
        actualModel: null,
        errorCode: null,
        createdAt: value.now,
        updatedAt: value.now,
      };
      const assistantMessage: ConversationMessage = {
        ...userMessage,
        id: ulid(),
        parentMessageId: userMessage.id,
        role: "assistant",
        content: "",
        status: "pending",
      };
      for (const entry of [userMessage, assistantMessage]) {
        await client.query(
          `INSERT INTO ${this.schema}.room_messages
           (id,room_id,branch_id,parent_message_id,role,content,status,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            entry.id,
            entry.roomId,
            entry.branchId,
            entry.parentMessageId,
            entry.role,
            entry.content,
            entry.status,
            entry.createdAt,
            entry.updatedAt,
          ],
        );
      }
      return {
        room: currentRoom,
        userMessage,
        assistantMessage,
      };
    });
  }

  async appendAssistantDelta(messageId: string, delta: string, now = new Date()): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.room_messages
       SET content=content || $2,status='streaming',updated_at=$3
       WHERE id=$1 AND role='assistant' AND status IN ('pending','streaming')`,
      [messageId, delta, now],
    );
  }

  async releaseGenerationLease(value: {
    roomId: string;
    ownerDiscordUserId: string;
    branchId: string;
    now: Date;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.rooms
       SET generation_state='idle',updated_at=$4
       WHERE id=$1 AND owner_discord_user_id=$2 AND active_branch_id=$3
         AND generation_state='generating'`,
      [value.roomId, value.ownerDiscordUserId, value.branchId, value.now],
    );
  }

  async replaceAssistantContent(messageId: string, content: string, now = new Date()): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.room_messages
       SET content=$2,updated_at=$3
       WHERE id=$1 AND role='assistant' AND status IN ('pending','streaming')`,
      [messageId, content, now],
    );
  }

  async finishGeneration(messageId: string, status: MessageStatus, value: {
    actualModel: string | null;
    errorCode: string | null;
    now: Date;
  }): Promise<ConversationMessage> {
    return this.transaction(async (client) => {
      const result = await client.query<MessageRow>(
        `UPDATE ${this.schema}.room_messages SET
         status=$2,actual_model=$3,error_code=$4,updated_at=$5
         WHERE id=$1 AND role='assistant'
         RETURNING *`,
        [messageId, status, value.actualModel, value.errorCode, value.now],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Assistant message not found");
      await client.query(
        `UPDATE ${this.schema}.rooms
         SET generation_state='idle',updated_at=$2
         WHERE id=$1`,
        [row.room_id, value.now],
      );
      return messageFromRow(row);
    });
  }

  async requestCancellation(
    roomId: string,
    ownerDiscordUserId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT id FROM ${this.schema}.rooms
       WHERE id=$1 AND owner_discord_user_id=$2
         AND generation_state='generating'
         AND deleted_at IS NULL`,
      [roomId, ownerDiscordUserId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async createBranchFromMessage(value: {
    roomId: string;
    ownerDiscordUserId: string;
    sourceMessageId: string;
    content?: string;
    now: Date;
  }): Promise<{ room: ConversationRoom; branchId: string } | null> {
    return this.transaction(async (client) => {
      const sourceResult = await client.query<BranchSourceRow>(
        `SELECT m.*,r.owner_discord_user_id,r.character_id,r.title,r.model_key,
          r.active_branch_id,r.generation_state,r.deleted_at,r.purge_after,
          r.created_at room_created_at,r.updated_at room_updated_at
         FROM ${this.schema}.room_messages m
         JOIN ${this.schema}.rooms r ON m.room_id=r.id
         WHERE r.id=$1 AND r.owner_discord_user_id=$2 AND r.deleted_at IS NULL
           AND m.id=$3 AND m.room_id=r.id AND m.deleted_at IS NULL
         FOR UPDATE OF r`,
        [value.roomId, value.ownerDiscordUserId, value.sourceMessageId],
      );
      const source = sourceResult.rows[0];
      if (!source || source.generation_state === "generating") return null;
      const branchId = ulid();
      await client.query(
        `INSERT INTO ${this.schema}.room_branches
         (id,room_id,base_message_id,name,source_branch_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [branchId, value.roomId, value.sourceMessageId, "分岐", source.branch_id, value.now],
      );
      const comparison = value.content === undefined ? "<=" : "<";
      await client.query(
        `INSERT INTO ${this.schema}.room_messages
         (id,room_id,branch_id,parent_message_id,role,content,status,actual_model,error_code,created_at,updated_at)
         SELECT $1 || ':' || right(id,26),room_id,$1,
           CASE WHEN parent_message_id IS NULL THEN NULL ELSE $1 || ':' || right(parent_message_id,26) END,
           role,content,status,actual_model,error_code,created_at,$4
         FROM ${this.schema}.room_messages
         WHERE room_id=$2 AND branch_id=$3 AND deleted_at IS NULL
           AND (created_at,id) ${comparison} ($5,$6)
         ORDER BY created_at,id`,
        [branchId, value.roomId, source.branch_id, value.now, source.created_at, source.id],
      );
      await client.query(
        `UPDATE ${this.schema}.rooms SET active_branch_id=$3,updated_at=$4
         WHERE id=$1 AND owner_discord_user_id=$2`,
        [value.roomId, value.ownerDiscordUserId, branchId, value.now],
      );
      const room: ConversationRoom = {
        id: value.roomId,
        ownerDiscordUserId: source.owner_discord_user_id,
        characterId: source.character_id,
        title: source.title,
        modelTier: source.model_key,
        activeBranchId: branchId,
        generationState: "idle",
        deletedAt: source.deleted_at,
        purgeAfter: source.purge_after,
        createdAt: source.room_created_at,
        updatedAt: value.now,
      };
      return { room, branchId };
    });
  }

  async createSnapshot(value: RoomSnapshot): Promise<RoomSnapshot> {
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.room_snapshots
       (id,room_id,branch_id,message_id,title,snapshot_data,created_at)
       SELECT $1,$2,$3,$4,$5,$6::jsonb,$7
       WHERE EXISTS (
         SELECT 1 FROM ${this.schema}.room_messages
         WHERE id=$4 AND room_id=$2 AND branch_id=$3 AND deleted_at IS NULL
       )`,
      [value.id, value.roomId, value.branchId, value.messageId, value.title, JSON.stringify(value.data), value.createdAt],
    );
    if (!result.rowCount) throw new Error("Snapshot message not found");
    return value;
  }

  async listSnapshots(roomId: string, ownerDiscordUserId: string): Promise<RoomSnapshot[] | null> {
    const result = await this.pool.query<{
      id: string;
      room_id: string;
      branch_id: string;
      message_id: string;
      title: string;
      snapshot_data: RoomSnapshot["data"];
      created_at: Date;
    }>(
      `SELECT s.*
       FROM ${this.schema}.room_snapshots s
       JOIN ${this.schema}.rooms r ON r.id=s.room_id
       WHERE r.id=$1 AND r.owner_discord_user_id=$2 AND r.deleted_at IS NULL
       ORDER BY s.created_at DESC`,
      [roomId, ownerDiscordUserId],
    );
    const room = await this.pool.query(
      `SELECT id FROM ${this.schema}.rooms
       WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL`,
      [roomId, ownerDiscordUserId],
    );
    if (!room.rowCount) return null;
    return result.rows.map((row) => ({
      id: row.id,
      roomId: row.room_id,
      branchId: row.branch_id,
      messageId: row.message_id,
      title: row.title,
      data: row.snapshot_data,
      createdAt: row.created_at,
    }));
  }

  async restoreSnapshot(
    id: string,
    roomId: string,
    ownerDiscordUserId: string,
    now = new Date(),
  ): Promise<{ room: ConversationRoom; branchId: string } | null> {
    return this.transaction(async (client) => {
      const result = await client.query<{
        branch_id: string;
        message_id: string;
        snapshot_data: RoomSnapshot["data"];
      } & RoomRow>(
        `SELECT s.branch_id,s.message_id,s.snapshot_data,r.*
         FROM ${this.schema}.room_snapshots s
         JOIN ${this.schema}.rooms r ON r.id=s.room_id
         WHERE s.id=$1 AND r.id=$2 AND r.owner_discord_user_id=$3
           AND r.deleted_at IS NULL
         FOR UPDATE OF r`,
        [id, roomId, ownerDiscordUserId],
      );
      const row = result.rows[0];
      if (!row || row.generation_state === "generating") return null;
      const branchId = ulid();
      await client.query(
        `INSERT INTO ${this.schema}.room_branches
         (id,room_id,base_message_id,name,source_branch_id,created_at)
         VALUES ($1,$2,$3,'スナップショット復元',$4,$5)`,
        [branchId, roomId, row.message_id, row.branch_id, now],
      );
      await client.query(
        `INSERT INTO ${this.schema}.room_messages
         (id,room_id,branch_id,parent_message_id,role,content,status,actual_model,error_code,created_at,updated_at)
         SELECT $1 || ':' || right(source.id,26),room_id,$1,
           CASE WHEN source.parent_message_id IS NULL THEN NULL ELSE $1 || ':' || right(source.parent_message_id,26) END,
           role,content,status,actual_model,error_code,created_at,$5
         FROM ${this.schema}.room_messages source
         WHERE source.room_id=$2 AND source.branch_id=$3 AND source.deleted_at IS NULL
           AND (source.created_at,source.id)<=(
             SELECT target.created_at,target.id FROM ${this.schema}.room_messages target
             WHERE target.id=$4 AND target.room_id=$2
           )
         ORDER BY source.created_at,source.id`,
        [branchId, roomId, row.branch_id, row.message_id, now],
      );
      await client.query(`DELETE FROM ${this.schema}.room_memories WHERE room_id=$1`, [roomId]);
      for (const memory of row.snapshot_data.memories ?? []) {
        await client.query(
          `INSERT INTO ${this.schema}.room_memories
           (id,room_id,memory_kind,content,pinned,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [ulid(), roomId, memory.kind, memory.content, memory.pinned, now, now],
        );
      }
      await client.query(
        `UPDATE ${this.schema}.rooms SET active_branch_id=$3,updated_at=$4
         WHERE id=$1 AND owner_discord_user_id=$2`,
        [roomId, ownerDiscordUserId, branchId, now],
      );
      return { room: { ...roomFromRow(row), activeBranchId: branchId, updatedAt: now }, branchId };
    });
  }

  async replacePinnedMemories(
    roomId: string,
    ownerDiscordUserId: string,
    facts: string[],
    now: Date,
  ): Promise<ConversationMemory[] | null> {
    return this.transaction(async (client) => {
      const room = await client.query(
        `SELECT id FROM ${this.schema}.rooms
         WHERE id=$1 AND owner_discord_user_id=$2 AND deleted_at IS NULL
         FOR UPDATE`,
        [roomId, ownerDiscordUserId],
      );
      if (!room.rowCount) return null;
      await client.query(
        `DELETE FROM ${this.schema}.room_memories
         WHERE room_id=$1 AND memory_kind='pinned'`,
        [roomId],
      );
      const values: ConversationMemory[] = [];
      for (const fact of facts) {
        const memory: ConversationMemory = {
          id: ulid(),
          roomId,
          kind: "pinned",
          content: fact,
          pinned: true,
          createdAt: now,
          updatedAt: now,
        };
        values.push(memory);
        await client.query(
          `INSERT INTO ${this.schema}.room_memories
           (id,room_id,memory_kind,content,pinned,created_at,updated_at)
           VALUES ($1,$2,'pinned',$3,true,$4,$4)`,
          [memory.id, roomId, fact, now],
        );
      }
      return values;
    });
  }

  async enqueueSummaryIfNeeded(roomId: string, branchId: string): Promise<boolean> {
    const result = await this.pool.query<{ should_enqueue: boolean }>(
      `WITH stats AS (
         SELECT r.id,
           count(m.id) FILTER (
             WHERE m.status='completed'
               AND m.created_at>COALESCE(r.last_summary_at,'epoch'::timestamptz)
           ) completed_since,
           COALESCE(sum(length(m.content)),0) estimated_chars,
           r.summary_pending
         FROM ${this.schema}.rooms r
         LEFT JOIN ${this.schema}.room_messages m
           ON m.room_id=r.id AND m.branch_id=$2 AND m.deleted_at IS NULL
         WHERE r.id=$1 AND r.deleted_at IS NULL
         GROUP BY r.id,r.last_summary_at,r.summary_pending
       )
       UPDATE ${this.schema}.rooms r SET summary_pending=true
       FROM stats
       WHERE r.id=stats.id AND NOT stats.summary_pending
         AND (stats.completed_since>=20 OR stats.estimated_chars/4.0>64000*0.6)
       RETURNING true should_enqueue`,
      [roomId, branchId],
    );
    return result.rows[0]?.should_enqueue ?? false;
  }

  async beginAuxiliaryGeneration(
    roomId: string,
    ownerDiscordUserId: string,
    branchId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.schema}.rooms
       SET generation_state='generating',updated_at=now()
       WHERE id=$1 AND owner_discord_user_id=$2 AND active_branch_id=$3
         AND generation_state='idle' AND deleted_at IS NULL`,
      [roomId, ownerDiscordUserId, branchId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async finishAuxiliaryGeneration(
    roomId: string,
    branchId: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.rooms
       SET generation_state='idle',updated_at=now()
       WHERE id=$1 AND active_branch_id=$2 AND generation_state='generating'
      `,
      [roomId, branchId],
    );
  }

  async saveSummary(
    roomId: string,
    branchId: string,
    summary: string,
    facts: string[],
    now: Date,
  ): Promise<boolean> {
    return this.transaction(async (client) => {
      const room = await client.query(
        `SELECT id FROM ${this.schema}.rooms
         WHERE id=$1 AND active_branch_id=$2 AND generation_state='generating'
           AND deleted_at IS NULL
         FOR UPDATE`,
        [roomId, branchId],
      );
      if (!room.rowCount) return false;
      await client.query(
        `DELETE FROM ${this.schema}.room_memories
         WHERE room_id=$1 AND memory_kind='summary'`,
        [roomId],
      );
      await client.query(
        `INSERT INTO ${this.schema}.room_memories
         (id,room_id,memory_kind,content,pinned,created_at,updated_at)
         VALUES ($1,$2,'summary',$3,false,$4,$4)`,
        [ulid(), roomId, [summary, ...facts.map((fact) => `- ${fact}`)].join("\n"), now],
      );
      await client.query(
        `UPDATE ${this.schema}.rooms
         SET summary_pending=false,last_summary_at=$2
         WHERE id=$1`,
        [roomId, now],
      );
      return true;
    });
  }

  async markSummaryFailed(roomId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.rooms SET summary_pending=false WHERE id=$1`,
      [roomId],
    );
  }

  async recordSafetyDecision(value: {
    roomId: string | null;
    ownerDiscordUserId: string;
    stage: "input" | "output" | "partial" | "summary" | "suggestions";
    allowed: boolean;
    actualModel: string | null;
    errorCode: string | null;
    contentHash?: string;
    messageId?: string | null;
    now: Date;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const metadata = JSON.stringify({
        stage: value.stage,
        allowed: value.allowed,
        actualModel: value.actualModel,
        contentHash: value.contentHash ?? null,
        messageId: value.messageId ?? null,
        discordUserId: value.ownerDiscordUserId,
      });
      await client.query(
        `INSERT INTO ${this.schema}.audit_logs
         (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
         VALUES ($1,$2,'zeta_safety_classification','room',$3,$4,$5::jsonb,$6)`,
        [ulid(), value.ownerDiscordUserId, value.roomId, value.errorCode, metadata, value.now],
      );
      if (!value.allowed) {
        await client.query(
          `INSERT INTO ${this.schema}.moderation_actions
           (id,actor_discord_user_id,action,target_type,target_id,reason,metadata,created_at)
           VALUES ($1,$2,'content.blocked','room',$3,$4,$5::jsonb,$6)`,
          [ulid(), value.ownerDiscordUserId, value.roomId ?? value.messageId ?? "unknown", value.errorCode ?? "content_blocked", metadata, value.now],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
