import { describe, expect, test } from "vitest";

describe("createZetaPool", () => {
  test("接続不能時に待ち続けないtimeoutを設定する", async () => {
    const { createZetaPool } = await import("./db.js");
    const pool = createZetaPool({
      databaseUrl: "postgres://user:password@127.0.0.1:5432/zeta",
    });

    expect(pool.options.connectionTimeoutMillis).toBe(5_000);
    expect(pool.options.query_timeout).toBe(5_000);
    await pool.end();
  });
});
