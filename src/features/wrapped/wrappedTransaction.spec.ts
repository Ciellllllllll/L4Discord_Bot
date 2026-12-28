import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runWrappedTransaction, type WrappedPgPool } from "./wrappedTransaction.js";

function createFakePool(failOnSql?: string): {
  pool: WrappedPgPool;
  statements: string[];
  getReleaseCount: () => number;
} {
  const statements: string[] = [];
  let releaseCount = 0;
  const query = async (sql: string) => {
    statements.push(sql);
    if (sql === failOnSql) {
      throw new Error("write failed");
    }
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    query,
    connect: async () => ({
      query,
      release: () => {
        releaseCount += 1;
      },
    }),
  } as unknown as WrappedPgPool;
  return { pool, statements, getReleaseCount: () => releaseCount };
}

describe("runWrappedTransaction", () => {
  it("commits all writes and returns the connection when the operation succeeds", async () => {
    const fake = createFakePool();
    const result = await runWrappedTransaction(fake.pool, async (client) => {
      await client.query("INSERT one");
      await client.query("INSERT two");
      return "done";
    });

    assert.equal(result, "done");
    assert.deepEqual(fake.statements, ["BEGIN", "INSERT one", "INSERT two", "COMMIT"]);
    assert.equal(fake.getReleaseCount(), 1);
  });

  it("rolls back every write and returns the connection when a write fails", async () => {
    const fake = createFakePool("INSERT two");

    await assert.rejects(
      runWrappedTransaction(fake.pool, async (client) => {
        await client.query("INSERT one");
        await client.query("INSERT two");
      }),
      /write failed/,
    );

    assert.deepEqual(fake.statements, ["BEGIN", "INSERT one", "INSERT two", "ROLLBACK"]);
    assert.equal(fake.getReleaseCount(), 1);
  });
});
