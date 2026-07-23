import { describe, expect, test } from "vitest";
import { PgConversationStore } from "./conversationStore.js";

class RecordingPool {
  queries: Array<{ sql: string; values?: unknown[] }> = [];
  rows: unknown[] = [];
  rowCount = 0;

  async query(sql: string, values?: unknown[]) {
    this.queries.push({ sql, values });
    return { rows: this.rows, rowCount: this.rowCount };
  }
  async connect() {
    return {
      query: this.query.bind(this),
      release: () => undefined,
    };
  }
}

describe("PgConversationStore SQL boundaries", () => {
  test("room read/update/deleteはowner条件とsoft deleteをSQLで強制する", async () => {
    const pool = new RecordingPool();
    const store = new PgConversationStore(pool as never, "zeta");
    await store.getRoom("room", "user", false);
    await store.updateOwnedRoom("room", "user", { title: "title" }, new Date());
    await store.softDeleteOwnedRoom("room", "user", new Date());
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("owner_discord_user_id=$2");
    expect(sql).toContain("purge_after=$3 + interval '90 days'");
    expect(sql).toContain("deleted_at IS NULL");
  });

  test("generation lease取得後、分類済み本文だけuser/assistantとして同一transaction作成する", async () => {
    const pool = new RecordingPool();
    pool.rows = [{
      id: "room",
      owner_discord_user_id: "user",
      character_id: "character",
      title: "title",
      model_key: "flash",
      active_branch_id: "branch",
      generation_state: "idle",
      deleted_at: null,
      purge_after: null,
      created_at: new Date(),
      updated_at: new Date(),
    }];
    pool.rowCount = 1;
    const store = new PgConversationStore(pool as never, "zeta");
    await store.acquireGenerationLease({
      roomId: "room",
      ownerDiscordUserId: "user",
      branchId: "branch",
      now: new Date(),
    });
    pool.queries = [];
    await store.beginClassifiedGeneration({
      roomId: "room",
      ownerDiscordUserId: "user",
      branchId: "branch",
      content: "hello",
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain("generation_state='generating'");
    expect(sql.match(/INSERT INTO "zeta"\.room_messages/g)).toHaveLength(2);
    expect(pool.queries[0]?.sql).toBe("BEGIN");
    expect(pool.queries.at(-1)?.sql).toBe("COMMIT");
  });

  test("branch作成はsource messageのroom ownershipを同じtransactionで検証する", async () => {
    const pool = new RecordingPool();
    pool.rows = [{
      id: "message",
      room_id: "room",
      branch_id: "branch",
      parent_message_id: null,
      role: "user",
      content: "hello",
      status: "completed",
      actual_model: null,
      error_code: null,
      owner_discord_user_id: "user",
      character_id: "character",
      title: "title",
      model_key: "flash",
      active_branch_id: "branch",
      generation_state: "idle",
      deleted_at: null,
      purge_after: null,
      created_at: new Date(),
      updated_at: new Date(),
      room_created_at: new Date(),
      room_updated_at: new Date(),
    }];
    pool.rowCount = 1;
    const store = new PgConversationStore(pool as never, "zeta");
    await store.createBranchFromMessage({
      roomId: "room",
      ownerDiscordUserId: "user",
      sourceMessageId: "message",
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("r.owner_discord_user_id=$2");
    expect(sql).toContain("m.room_id=r.id");
    expect(sql).toContain("INSERT INTO \"zeta\".room_branches");
    expect(sql).toContain("$1 || ':' || right(parent_message_id,26)");
  });

  test("summary保存はactive branch一致をrow lock下で検証する", async () => {
    const pool = new RecordingPool();
    const store = new PgConversationStore(pool as never, "zeta");
    await store.saveSummary("room", "branch", "summary", [], new Date());
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("active_branch_id=$2");
    expect(sql).toContain("FOR UPDATE");
  });

  test("safety classifierの実モデル・結果・失敗理由をaudit logへ記録する", async () => {
    const pool = new RecordingPool();
    const store = new PgConversationStore(pool as never, "zeta");
    await store.recordSafetyDecision({
      roomId: "room",
      ownerDiscordUserId: "user",
      stage: "output",
      allowed: false,
      actualModel: "deepseek-v4-flash-actual",
      errorCode: "real_or_possibly_real",
      now: new Date(),
    });
    const query = pool.queries.find((entry) => entry.sql.includes("zeta_safety_classification"));
    expect(query?.sql).toContain("zeta_safety_classification");
    expect(query?.sql).toContain("audit_logs");
    expect(query?.values?.[3]).toBe("real_or_possibly_real");
    expect(query?.values?.[4]).toContain("deepseek-v4-flash-actual");
    expect(pool.queries.some((entry) => entry.sql.includes("moderation_actions"))).toBe(true);
  });

  test("classifier拒否時は本文なしのgeneration leaseだけ解除する", async () => {
    const pool = new RecordingPool();
    const store = new PgConversationStore(pool as never, "zeta");
    await store.releaseGenerationLease({
      roomId: "room",
      ownerDiscordUserId: "user",
      branchId: "branch",
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).not.toContain("room_messages");
    expect(sql).toContain("generation_state='idle'");
  });

  test("blocked moderation metadataはhash/識別子だけを保存し本文を重複保存しない", async () => {
    const pool = new RecordingPool();
    const store = new PgConversationStore(pool as never, "zeta");
    await store.recordSafetyDecision({
      roomId: "room",
      ownerDiscordUserId: "user",
      stage: "input",
      allowed: false,
      actualModel: "classifier",
      errorCode: "age_unknown_or_minor",
      contentHash: "a".repeat(64),
      messageId: null,
      now: new Date(),
    });
    const moderation = pool.queries.find((entry) => entry.sql.includes("moderation_actions"));
    expect(moderation?.values?.join(" ")).toContain("a".repeat(64));
    expect(moderation?.values?.join(" ")).not.toContain("禁止本文");
    expect(moderation?.values?.join(" ")).toContain("user");
    expect(moderation?.values?.join(" ")).toContain("room");
  });
});
