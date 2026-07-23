import "dotenv/config";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { loadZetaConfig } from "./config.js";
import { createZetaPool } from "./db.js";

interface Migration {
  version: number;
  name: string;
  sql: (schema: string) => string;
}

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid PostgreSQL identifier: ${value}`);
  }
  return `"${value}"`;
}

function table(schema: string, name: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
}

export function buildMigrationTableSql(schema: string): string {
  return `
    CREATE TABLE IF NOT EXISTS ${table(schema, "zeta_schema_migrations")} (
      version integer PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `;
}

export function buildInitialMigrationSql(schema: string): string {
  const users = table(schema, "users");
  const consents = table(schema, "consents");
  const characters = table(schema, "characters");
  const characterTags = table(schema, "character_tags");
  const uploadAssets = table(schema, "upload_assets");
  const characterAssets = table(schema, "character_assets");
  const rooms = table(schema, "rooms");
  const roomBranches = table(schema, "room_branches");
  const roomMessages = table(schema, "room_messages");
  const roomSnapshots = table(schema, "room_snapshots");
  const roomMemories = table(schema, "room_memories");
  const reports = table(schema, "reports");
  const moderationActions = table(schema, "moderation_actions");
  const auditLogs = table(schema, "audit_logs");
  const sessions = table(schema, "sessions");

  return `
    CREATE TABLE IF NOT EXISTS ${users} (
      discord_user_id text PRIMARY KEY,
      username text NOT NULL,
      display_name text NOT NULL DEFAULT '',
      avatar_hash text,
      suspended_at timestamptz,
      deleted_at timestamptz,
      purge_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${consents} (
      id text PRIMARY KEY,
      discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      policy_version text NOT NULL,
      age_confirmed boolean NOT NULL,
      accepted_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz
    );

    CREATE TABLE IF NOT EXISTS ${characters} (
      id text PRIMARY KEY,
      owner_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      system_prompt text NOT NULL DEFAULT '',
      first_message text NOT NULL DEFAULT '',
      visibility text NOT NULL DEFAULT 'private',
      publication_status text NOT NULL DEFAULT 'draft',
      deleted_at timestamptz,
      purge_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${characterTags} (
      id text PRIMARY KEY,
      character_id text NOT NULL REFERENCES ${characters}(id) ON DELETE CASCADE,
      tag text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (character_id, tag)
    );

    CREATE TABLE IF NOT EXISTS ${uploadAssets} (
      id text PRIMARY KEY,
      owner_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      storage_key text NOT NULL UNIQUE,
      mime_type text NOT NULL,
      byte_size bigint NOT NULL,
      width integer NOT NULL,
      height integer NOT NULL,
      review_status text NOT NULL DEFAULT 'pending',
      review_reason text,
      reviewed_by_discord_user_id text REFERENCES ${users}(discord_user_id),
      reviewed_at timestamptz,
      deleted_at timestamptz,
      purge_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${characterAssets} (
      id text PRIMARY KEY,
      character_id text NOT NULL REFERENCES ${characters}(id) ON DELETE CASCADE,
      asset_id text NOT NULL REFERENCES ${uploadAssets}(id),
      asset_kind text NOT NULL DEFAULT 'portrait',
      position integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (character_id, asset_id)
    );

    CREATE TABLE IF NOT EXISTS ${rooms} (
      id text PRIMARY KEY,
      owner_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      character_id text NOT NULL REFERENCES ${characters}(id),
      title text NOT NULL,
      model_key text NOT NULL DEFAULT 'flash',
      user_profile text NOT NULL DEFAULT '',
      active_branch_id text,
      generation_state text NOT NULL DEFAULT 'idle',
      deleted_at timestamptz,
      purge_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${roomBranches} (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES ${rooms}(id) ON DELETE CASCADE,
      base_message_id text,
      name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (room_id, id)
    );

    CREATE TABLE IF NOT EXISTS ${roomMessages} (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES ${rooms}(id) ON DELETE CASCADE,
      branch_id text,
      parent_message_id text,
      role text NOT NULL,
      content text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'complete',
      actual_model text,
      error_code text,
      deleted_at timestamptz,
      purge_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (room_id, id),
      FOREIGN KEY (room_id, branch_id) REFERENCES ${roomBranches} (room_id, id),
      FOREIGN KEY (room_id, parent_message_id) REFERENCES ${roomMessages} (room_id, id)
    );

    CREATE TABLE IF NOT EXISTS ${roomSnapshots} (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES ${rooms}(id) ON DELETE CASCADE,
      branch_id text,
      message_id text,
      title text NOT NULL,
      snapshot_data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (room_id, branch_id) REFERENCES ${roomBranches} (room_id, id),
      FOREIGN KEY (room_id, message_id) REFERENCES ${roomMessages} (room_id, id)
    );

    CREATE TABLE IF NOT EXISTS ${roomMemories} (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES ${rooms}(id) ON DELETE CASCADE,
      memory_kind text NOT NULL,
      content text NOT NULL,
      source_message_id text,
      pinned boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (room_id, source_message_id) REFERENCES ${roomMessages} (room_id, id)
    );

    ALTER TABLE ${rooms}
      ADD CONSTRAINT rooms_active_branch_room_fk
      FOREIGN KEY (id, active_branch_id) REFERENCES ${roomBranches} (room_id, id);

    ALTER TABLE ${roomBranches}
      ADD CONSTRAINT room_branches_base_message_room_fk
      FOREIGN KEY (room_id, base_message_id) REFERENCES ${roomMessages} (room_id, id);

    CREATE TABLE IF NOT EXISTS ${reports} (
      id text PRIMARY KEY,
      reporter_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      character_id text REFERENCES ${characters}(id) ON DELETE SET NULL,
      reason text NOT NULL,
      details text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'open',
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz
    );

    CREATE TABLE IF NOT EXISTS ${moderationActions} (
      id text PRIMARY KEY,
      actor_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      action text NOT NULL,
      target_type text NOT NULL,
      target_id text NOT NULL,
      reason text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${auditLogs} (
      id text PRIMARY KEY,
      actor_discord_user_id text REFERENCES ${users}(discord_user_id),
      action text NOT NULL,
      target_type text,
      target_id text,
      reason text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${sessions} (
      id text PRIMARY KEY,
      discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      session_hash text NOT NULL UNIQUE,
      discord_membership_checked_at timestamptz NOT NULL,
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS rooms_owner_idx
      ON ${rooms} (owner_discord_user_id, updated_at DESC)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS room_messages_room_idx
      ON ${roomMessages} (room_id, created_at)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS upload_assets_review_idx
      ON ${uploadAssets} (review_status, created_at)
      WHERE deleted_at IS NULL;
  `;
}

export function buildAuthMigrationSql(schema: string): string {
  const users = table(schema, "users");
  const sessions = table(schema, "sessions");
  const oauthTransactions = table(schema, "oauth_transactions");
  return `
    ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT '';
    ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now();
    CREATE TABLE IF NOT EXISTS ${oauthTransactions} (
      id text PRIMARY KEY,
      state_hash text NOT NULL UNIQUE,
      nonce_hash text NOT NULL,
      pkce_verifier text NOT NULL,
      redirect_uri text NOT NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS oauth_transactions_expiry_idx
      ON ${oauthTransactions} (expires_at) WHERE used_at IS NULL;
  `;
}

export function buildActiveSessionConstraintSql(schema: string): string {
  return `
    CREATE UNIQUE INDEX IF NOT EXISTS sessions_one_active_per_user_idx
      ON ${table(schema, "sessions")} (discord_user_id)
      WHERE revoked_at IS NULL;
  `;
}

export function buildContentMigrationSql(schema: string): string {
  const profiles = table(schema, "user_chat_profiles");
  const users = table(schema, "users");
  const uploads = table(schema, "upload_assets");
  const reports = table(schema, "reports");
  const characters = table(schema, "characters");
  return `
    CREATE TABLE IF NOT EXISTS ${profiles} (
      discord_user_id text PRIMARY KEY REFERENCES ${users}(discord_user_id) ON DELETE CASCADE,
      display_name text NOT NULL DEFAULT '',
      description text NOT NULL DEFAULT '',
      pronouns text NOT NULL DEFAULT '',
      pinned_notes text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE ${uploads} ADD COLUMN IF NOT EXISTS original_filename text NOT NULL DEFAULT 'upload';
    ALTER TABLE ${reports} ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'other';
    CREATE INDEX IF NOT EXISTS characters_public_search_idx
      ON ${characters} (created_at DESC, id DESC)
      WHERE deleted_at IS NULL AND visibility='guild' AND publication_status='published';
    CREATE INDEX IF NOT EXISTS characters_owner_cursor_idx
      ON ${characters} (owner_discord_user_id, created_at DESC, id DESC)
      WHERE deleted_at IS NULL;
  `;
}

export function buildConversationMigrationSql(schema: string): string {
  const rooms = table(schema, "rooms");
  const branches = table(schema, "room_branches");
  const messages = table(schema, "room_messages");
  return `
    ALTER TABLE ${rooms} ADD COLUMN IF NOT EXISTS summary_pending boolean NOT NULL DEFAULT false;
    ALTER TABLE ${rooms} ADD COLUMN IF NOT EXISTS last_summary_at timestamptz;
    ALTER TABLE ${branches} ADD COLUMN IF NOT EXISTS source_branch_id text;
    ALTER TABLE ${branches}
      DROP CONSTRAINT IF EXISTS room_branches_source_branch_room_fk;
    ALTER TABLE ${branches}
      ADD CONSTRAINT room_branches_source_branch_room_fk
      FOREIGN KEY (room_id, source_branch_id) REFERENCES ${branches} (room_id, id);
    CREATE INDEX IF NOT EXISTS room_generation_active_idx
      ON ${rooms} (id) WHERE generation_state='generating' AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS room_messages_active_generation_idx
      ON ${messages} (room_id, updated_at)
      WHERE status IN ('pending','streaming') AND deleted_at IS NULL;
  `;
}

export function buildModerationMigrationSql(schema: string): string {
  const users = table(schema, "users");
  const reports = table(schema, "reports");
  const auditLogs = table(schema, "audit_logs");
  const grants = table(schema, "conversation_access_grants");
  const fileQueue = table(schema, "file_deletion_queue");
  return `
    ALTER TABLE ${reports}
      ADD COLUMN IF NOT EXISTS assigned_owner_discord_user_id text REFERENCES ${users}(discord_user_id);
    ALTER TABLE ${reports}
      ADD COLUMN IF NOT EXISTS resolution_reason text;
    ALTER TABLE ${reports}
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

    CREATE TABLE IF NOT EXISTS ${grants} (
      id text PRIMARY KEY,
      actor_discord_user_id text NOT NULL REFERENCES ${users}(discord_user_id),
      room_id text NOT NULL REFERENCES ${table(schema, "rooms")}(id) ON DELETE CASCADE,
      reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS conversation_access_grants_expiry_idx
      ON ${grants} (expires_at) WHERE used_at IS NULL;

    CREATE TABLE IF NOT EXISTS ${fileQueue} (
      id text PRIMARY KEY,
      storage_key text NOT NULL UNIQUE,
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS file_deletion_queue_retry_idx
      ON ${fileQueue} (next_attempt_at)
      WHERE completed_at IS NULL;

    CREATE OR REPLACE FUNCTION ${quoteIdentifier(schema)}.reject_audit_log_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF current_setting('zeta.retention_mode', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'audit_logs are append-only';
    END;
    $$;
    DROP TRIGGER IF EXISTS audit_logs_immutable ON ${auditLogs};
    CREATE TRIGGER audit_logs_immutable
      BEFORE UPDATE OR DELETE ON ${auditLogs}
      FOR EACH ROW EXECUTE FUNCTION ${quoteIdentifier(schema)}.reject_audit_log_mutation();

    CREATE INDEX IF NOT EXISTS reports_status_updated_idx
      ON ${reports} (status, updated_at DESC);
  `;
}

export function buildDebugLocalModelMigrationSql(schema: string): string {
  const rooms = table(schema, "rooms");
  return `
    ALTER TABLE ${rooms}
      DROP CONSTRAINT IF EXISTS rooms_model_key_check;
    ALTER TABLE ${rooms}
      ADD CONSTRAINT rooms_model_key_check
      CHECK (model_key IN ('flash','pro','sniffy'));
  `;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_zeta_schema",
    sql: buildInitialMigrationSql,
  },
  {
    version: 2,
    name: "discord_auth_sessions",
    sql: buildAuthMigrationSql,
  },
  {
    version: 3,
    name: "one_active_session_per_user",
    sql: buildActiveSessionConstraintSql,
  },
  {
    version: 4,
    name: "character_profiles_and_upload_review",
    sql: buildContentMigrationSql,
  },
  {
    version: 5,
    name: "conversation_streaming_memory_and_branches",
    sql: buildConversationMigrationSql,
  },
  {
    version: 6,
    name: "owner_moderation_and_retention",
    sql: buildModerationMigrationSql,
  },
  {
    version: 7,
    name: "debug_local_sniffyotter_model",
    sql: buildDebugLocalModelMigrationSql,
  },
];

export async function runZetaMigrations(pool: Pool, schema: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [`l4-zeta-web:${schema}`],
    );
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
    await client.query(buildMigrationTableSql(schema));

    for (const migration of migrations) {
      const applied = await client.query(
        `SELECT version FROM ${table(schema, "zeta_schema_migrations")} WHERE version = $1`,
        [migration.version],
      );
      if ((applied.rowCount ?? 0) > 0) continue;

      await client.query(migration.sql(schema));
      await client.query(
        `INSERT INTO ${table(schema, "zeta_schema_migrations")} (version, name) VALUES ($1, $2)`,
        [migration.version, migration.name],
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

async function migrateFromEnvironment(): Promise<void> {
  const config = loadZetaConfig();
  const pool = createZetaPool(config);
  try {
    await runZetaMigrations(pool, config.postgresSchema);
  } finally {
    await pool.end();
  }
}

const executedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (executedPath === import.meta.url) {
  migrateFromEnvironment().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown migration error";
    console.error(`Zeta Web migration failed: ${message}`);
    process.exitCode = 1;
  });
}
