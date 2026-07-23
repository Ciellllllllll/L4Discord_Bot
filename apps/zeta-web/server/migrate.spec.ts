import { describe, expect, test } from "vitest";

const requiredTables = [
  "users",
  "consents",
  "characters",
  "character_tags",
  "character_assets",
  "rooms",
  "room_messages",
  "room_branches",
  "room_snapshots",
  "room_memories",
  "reports",
  "moderation_actions",
  "audit_logs",
  "sessions",
  "upload_assets",
];

describe("Zeta初期migration", () => {
  test("version tableと全必須テーブルを作成する", async () => {
    const { buildInitialMigrationSql, buildMigrationTableSql } = await import("./migrate.js");
    const migrationSql = buildInitialMigrationSql("zeta");
    const versionSql = buildMigrationTableSql("zeta");

    expect(versionSql).toContain('"zeta"."zeta_schema_migrations"');
    for (const table of requiredTables) {
      expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS "zeta"."${table}"`);
    }
  });

  test.each(["rooms", "room_messages", "upload_assets"])(
    "%sに90日削除処理用の列を持つ",
    async (table) => {
      const { buildInitialMigrationSql } = await import("./migrate.js");
      const sql = buildInitialMigrationSql("zeta");
      const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS "zeta"."${table}"`);
      const end = sql.indexOf(");", start);
      const tableSql = sql.slice(start, end);

      expect(tableSql).toContain("deleted_at timestamptz");
      expect(tableSql).toContain("purge_after timestamptz");
    },
  );

  test("branchとmessageとsnapshotの参照先を同じroomへ制限する", async () => {
    const { buildInitialMigrationSql } = await import("./migrate.js");
    const sql = buildInitialMigrationSql("zeta");

    expect(sql).toContain(
      'UNIQUE (room_id, id)',
    );
    expect(sql).toContain(
      'FOREIGN KEY (room_id, branch_id) REFERENCES "zeta"."room_branches" (room_id, id)',
    );
    expect(sql).toContain(
      'FOREIGN KEY (room_id, parent_message_id) REFERENCES "zeta"."room_messages" (room_id, id)',
    );
    expect(sql).toContain(
      'FOREIGN KEY (room_id, message_id) REFERENCES "zeta"."room_messages" (room_id, id)',
    );
    expect(sql).toContain(
      'FOREIGN KEY (room_id, base_message_id) REFERENCES "zeta"."room_messages" (room_id, id)',
    );
  });

  test("ユーザーごとのactive sessionを1件に制限する", async () => {
    const { buildActiveSessionConstraintSql } = await import("./migrate.js");
    const sql = buildActiveSessionConstraintSql("zeta");
    expect(sql).toContain('ON "zeta"."sessions" (discord_user_id)');
    expect(sql).toContain("WHERE revoked_at IS NULL");
  });

  test("Phase 3でchat profile・upload filename・report categoryを追加する", async () => {
    const { buildContentMigrationSql } = await import("./migrate.js");
    const sql = buildContentMigrationSql("zeta");

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "zeta"."user_chat_profiles"');
    expect(sql).toContain('ALTER TABLE "zeta"."upload_assets" ADD COLUMN IF NOT EXISTS original_filename');
    expect(sql).toContain('ALTER TABLE "zeta"."reports" ADD COLUMN IF NOT EXISTS category');
    expect(sql).toContain("characters_public_search_idx");
  });

  test("Phase 4でgeneration・memory・branch lineage用の列とindexを追加する", async () => {
    const { buildConversationMigrationSql } = await import("./migrate.js");
    const sql = buildConversationMigrationSql("zeta");

    expect(sql).toContain("summary_pending");
    expect(sql).toContain("source_branch_id");
    expect(sql).toContain("room_generation_active_idx");
    expect(sql).toContain("status IN ('pending','streaming')");
  });

  test("Phase 5で監査grant・report担当・file retry・append-only audit guardを追加する", async () => {
    const { buildModerationMigrationSql } = await import("./migrate.js");
    const sql = buildModerationMigrationSql("zeta");

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "zeta"."conversation_access_grants"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "zeta"."file_deletion_queue"');
    expect(sql).toContain("assigned_owner_discord_user_id");
    expect(sql).toContain("resolution_reason");
    expect(sql).toContain("audit_logs_immutable");
    expect(sql).toContain("zeta.retention_mode");
  });

  test("Phase 7でroom model keyへdebug専用sniffyを追加する", async () => {
    const { buildDebugLocalModelMigrationSql } = await import("./migrate.js");
    const sql = buildDebugLocalModelMigrationSql("zeta");

    expect(sql).toContain('ALTER TABLE "zeta"."rooms"');
    expect(sql).toContain("DROP CONSTRAINT IF EXISTS rooms_model_key_check");
    expect(sql).toContain("CHECK (model_key IN ('flash','pro','sniffy'))");
  });
});

describe("runZetaMigrations", () => {
  test("同時起動時にversion確認前にtransaction advisory lockを取得する", async () => {
    const { runZetaMigrations } = await import("./migrate.js");
    const queries: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const client = {
      query: async (sql: string, values?: readonly unknown[]) => {
        queries.push({ sql, values });
        return { rowCount: 0, rows: [] };
      },
      release: () => undefined,
    };
    const pool = {
      connect: async () => client,
    };

    await runZetaMigrations(pool as never, "zeta");

    const beginIndex = queries.findIndex(({ sql }) => sql === "BEGIN");
    const lockIndex = queries.findIndex(({ sql }) => sql.includes("pg_advisory_xact_lock"));
    const versionCheckIndex = queries.findIndex(({ sql }) => (
      sql.includes("SELECT version FROM")
    ));

    expect(beginIndex).toBeGreaterThanOrEqual(0);
    expect(lockIndex).toBeGreaterThan(beginIndex);
    expect(versionCheckIndex).toBeGreaterThan(lockIndex);
    expect(queries[lockIndex]?.values).toEqual(["l4-zeta-web:zeta"]);
  });
});
