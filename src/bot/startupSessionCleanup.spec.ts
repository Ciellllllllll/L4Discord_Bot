import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "../core/db/types.js";
import { deleteExpiredSessionsOnStartup } from "./startupSessionCleanup.js";

test("deleteExpiredSessionsOnStartup logs a warning and lets startup continue when deletion fails", async () => {
  const failure = new Error("database unavailable");
  const warns: Array<{ bindings: unknown; message: string }> = [];
  const db = {
    deleteFrom() {
      const query = {
        where: () => query,
        executeTakeFirst: async () => {
          throw failure;
        },
      };
      return query;
    },
  } as unknown as Kysely<Database>;
  const log = {
    warn: (bindings: unknown, message: string) => {
      warns.push({ bindings, message });
    },
  };

  await deleteExpiredSessionsOnStartup(db, log as never);

  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0], {
    bindings: { err: failure },
    message: "expired interaction session cleanup failed",
  });
});
