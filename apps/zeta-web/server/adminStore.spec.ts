import { describe, expect, test } from "vitest";
import { PgAdminStore } from "./adminStore.js";

class RecordingPool {
  queries: Array<{ sql: string; values?: unknown[] }> = [];
  rows: unknown[] = [];
  rowCount = 1;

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

describe("PgAdminStore security boundaries", () => {
  test("suspendはuser lock・全session失効・moderation/auditを同一transactionで行う", async () => {
    const pool = new RecordingPool();
    const store = new PgAdminStore(pool as never, "zeta");
    await store.setUserSuspension({
      actorDiscordUserId: "owner",
      targetDiscordUserId: "target",
      suspended: true,
      reason: "規約違反",
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(pool.queries[0]?.sql).toBe("BEGIN");
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain("$2::boolean");
    expect(sql).toContain("$3::timestamptz");
    expect(sql).toContain("UPDATE \"zeta\".sessions");
    expect(sql).toContain("INSERT INTO \"zeta\".moderation_actions");
    expect(sql).toContain("INSERT INTO \"zeta\".audit_logs");
    expect(pool.queries.at(-1)?.sql).toBe("COMMIT");
  });

  test("grant消費はactor・room・期限・未使用をSQLで検証し同時にused_atを更新する", async () => {
    const pool = new RecordingPool();
    pool.rows = [{ reason: "調査" }];
    const store = new PgAdminStore(pool as never, "zeta");
    await store.consumeConversationGrant({
      grantId: "grant",
      actorDiscordUserId: "owner",
      roomId: "room",
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("actor_discord_user_id=$2");
    expect(sql).toContain("room_id=$3");
    expect(sql).toContain("expires_at>$4");
    expect(sql).toContain("used_at IS NULL");
    expect(sql).toContain("UPDATE");
    expect(sql).toContain("room_messages");
  });

  test("audit logはupdate/delete APIを持たずappend-only SQLだけを使用する", async () => {
    const pool = new RecordingPool();
    const store = new PgAdminStore(pool as never, "zeta");
    await store.listAuditLogs({ query: null, limit: 20 });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("SELECT");
    expect(sql).not.toMatch(/UPDATE\s+"zeta"\.audit_logs/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+"zeta"\.audit_logs/i);
  });

  test("90日保持中の論理削除room/character/userはOWNER監査検索とgrant対象に残す", async () => {
    const pool = new RecordingPool();
    const store = new PgAdminStore(pool as never, "zeta");
    await store.listUsers({ query: null, limit: 20 });
    await store.listCharacters({ query: null, limit: 20 });
    await store.listRooms({ query: null, limit: 20 });
    await store.createConversationGrant({
      id: "grant",
      actorDiscordUserId: "owner",
      roomId: "room",
      reason: "削除監査",
      expiresAt: new Date(),
      usedAt: null,
      createdAt: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql.match(/purge_after>now\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(sql).toContain("r.purge_after>$7");
  });

  test("report解決からuser停止へ遷移するとsessionも同一transactionで失効する", async () => {
    const pool = new RecordingPool();
    pool.rows = [{ character_id: "character", character_owner_discord_user_id: "target" }];
    const store = new PgAdminStore(pool as never, "zeta");
    await store.updateReport({
      id: "report",
      actorDiscordUserId: "owner",
      status: "resolved",
      reason: "重大違反",
      moderationAction: { type: "suspend_user" },
      now: new Date(),
    });
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("UPDATE \"zeta\".users");
    expect(sql).toContain("UPDATE \"zeta\".sessions");
    expect(pool.queries.some((entry) => entry.values?.includes("report.suspend_user"))).toBe(true);
    expect(sql).toContain("FOR UPDATE OF r");
    expect(sql).toContain("$5::timestamptz");
    expect(pool.queries[0]?.sql).toBe("BEGIN");
    expect(pool.queries.at(-1)?.sql).toBe("COMMIT");
  });
});
