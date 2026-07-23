import { describe, expect, test } from "vitest";
import { PgRetentionStore } from "./retentionStore.js";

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

describe("PgRetentionStore", () => {
  test("境界はpurge_after<=nowで89日データを対象にしない", async () => {
    const pool = new RecordingPool();
    const store = new PgRetentionStore(pool as never, "zeta");
    await store.preview(new Date("2026-10-15T00:00:00Z"));
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("purge_after <= $1");
    expect(sql).not.toContain("created_at <=");
  });

  test("purgeはtransaction内でupload storage keyをqueueへ移してからDB参照を解除する", async () => {
    const pool = new RecordingPool();
    const store = new PgRetentionStore(pool as never, "zeta");
    await store.purgeDatabase(new Date());
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(pool.queries[0]?.sql).toBe("BEGIN");
    expect(sql).toContain("file_deletion_queue");
    expect(sql).toContain("character_assets");
    expect(sql).toContain("upload_assets");
    expect(sql).toContain("r.character_id IN");
    expect(sql).toContain("DELETE FROM \"zeta\".consents");
    expect(sql).toContain("DELETE FROM \"zeta\".user_chat_profiles");
    expect(sql).toContain("DELETE FROM \"zeta\".audit_logs");
    expect(sql).toContain("DELETE FROM \"zeta\".users");
    expect(sql).toContain("SET LOCAL zeta.retention_mode='on'");
    expect(sql).toContain("oauth_transactions");
    expect(sql).toContain("conversation_access_grants");
    expect(pool.queries.at(-1)?.sql).toBe("COMMIT");
  });
});
