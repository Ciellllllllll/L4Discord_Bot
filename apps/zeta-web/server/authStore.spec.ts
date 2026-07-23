import { describe, expect, test } from "vitest";
import { PgAuthStore } from "./authStore.js";

class RecordingPool {
  queries: Array<{ sql: string; values?: unknown[] }> = [];
  rowCount = 1;

  async query(sql: string, values?: unknown[]) {
    this.queries.push({ sql, values });
    return { rows: [{ discord_user_id: "user" }], rowCount: this.rowCount };
  }
  async connect() {
    return { query: this.query.bind(this), release: () => undefined };
  }
}

describe("PgAuthStore account lifecycle", () => {
  test("account deletion requestは本人リソースを同一transactionで即時非表示・90日purge指定する", async () => {
    const pool = new RecordingPool();
    const store = new PgAuthStore(pool as never, "zeta");
    await store.requestAccountDeletion("user", new Date());
    const sql = pool.queries.map((entry) => entry.sql).join("\n");
    expect(pool.queries[0]?.sql).toBe("BEGIN");
    expect(sql).toContain("FROM \"zeta\".users");
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain("interval '90 days'");
    expect(sql).toContain("$2::timestamptz");
    expect(sql).toContain("UPDATE \"zeta\".consents");
    expect(sql).toContain("UPDATE \"zeta\".sessions");
    expect(sql).toContain("UPDATE \"zeta\".characters");
    expect(sql).toContain("UPDATE \"zeta\".rooms");
    expect(sql).toContain("UPDATE \"zeta\".upload_assets");
    expect(sql).toContain("account.delete_requested");
    expect(pool.queries.at(-1)?.sql).toBe("COMMIT");
  });
});
