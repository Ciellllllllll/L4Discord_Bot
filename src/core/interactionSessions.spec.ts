import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "./db/types.js";
import { deleteExpiredSessions } from "./interactionSessions.js";

type SessionRow = { id: string; expires_at: Date };

function createMemoryDb(rows: SessionRow[]): Kysely<Database> {
  const db = {
    deleteFrom(table: string) {
      assert.equal(table, "interaction_sessions");
      let shouldDelete: ((row: SessionRow) => boolean) | undefined;
      const query = {
        where(column: string, operator: string, value: Date) {
          assert.equal(column, "expires_at");
          assert.equal(operator, "<=");
          shouldDelete = (row) => row.expires_at.getTime() <= value.getTime();
          return query;
        },
        async executeTakeFirst() {
          const predicate = shouldDelete;
          assert.ok(predicate);
          const remaining = rows.filter((row) => !predicate(row));
          const count = BigInt(rows.length - remaining.length);
          rows.splice(0, rows.length, ...remaining);
          return { numDeletedRows: count };
        },
      };
      return query;
    },
  };
  return db as unknown as Kysely<Database>;
}

test("deleteExpiredSessions removes only sessions whose expiry has passed", async () => {
  const now = new Date("2026-12-28T00:00:00.000Z");
  const rows: SessionRow[] = [
    { id: "expired", expires_at: new Date("2026-12-27T23:59:59.999Z") },
    { id: "boundary", expires_at: now },
    { id: "active", expires_at: new Date("2026-12-28T00:00:00.001Z") },
  ];

  const deleted = await deleteExpiredSessions(createMemoryDb(rows), now);

  assert.equal(deleted, 2);
  assert.deepEqual(rows.map((row) => row.id), ["active"]);
});
