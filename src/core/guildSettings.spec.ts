import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "./db/types.js";
import { getGuildSettingsData, upsertGuildSettingsData } from "./guildSettings.js";

type StoredRow = {
  data: unknown;
  revision: number;
};

type FakeGuildSettingsDb = {
  db: Kysely<Database>;
  readonly selectAllCount: number;
  holdNextSelectAll: () => () => void;
};

function normalizeStoredData(value: unknown): unknown {
  if (typeof value === "string") {
    return JSON.parse(value) as unknown;
  }
  return value;
}

function createFakeDb(initialData?: unknown): FakeGuildSettingsDb {
  let row: StoredRow | undefined =
    initialData === undefined ? undefined : { data: initialData, revision: 1 };
  let selectAllCount = 0;
  let holdGate: Promise<void> | undefined;

  const selectFrom = () => {
    let selectMode: "all" | "revision" = "all";
    const query = {
      selectAll: () => {
        selectMode = "all";
        return query;
      },
      select: () => {
        selectMode = "revision";
        return query;
      },
      where: () => query,
      executeTakeFirst: async () => {
        if (selectMode === "revision") {
          if (!row) {
            return undefined;
          }
          return { data: row.data, revision: row.revision };
        }
        selectAllCount += 1;
        const snapshot = row ? { data: row.data } : undefined;
        const gate = holdGate;
        holdGate = undefined;
        if (gate) {
          await gate;
        }
        return snapshot;
      },
    };
    return query;
  };

  let insertValues: { data?: unknown } = {};
  const insertQuery = {
    values: (values: { data?: unknown }) => {
      insertValues = values;
      return insertQuery;
    },
    onConflict: () => insertQuery,
    executeTakeFirst: async () => {
      if (row) {
        return { numInsertedOrUpdatedRows: 0 };
      }
      row = {
        data: normalizeStoredData(insertValues.data),
        revision: 1,
      };
      return { numInsertedOrUpdatedRows: 1 };
    },
  };

  let updateValues: { data?: unknown; revision?: number } = {};
  const updateQuery = {
    set: (values: { data?: unknown; revision?: number }) => {
      updateValues = values;
      return updateQuery;
    },
    where: () => updateQuery,
    executeTakeFirst: async () => {
      if (!row) {
        return { numUpdatedRows: 0 };
      }
      row = {
        data: normalizeStoredData(updateValues.data),
        revision: updateValues.revision ?? row.revision,
      };
      return { numUpdatedRows: 1 };
    },
  };

  const db = {
    selectFrom,
    insertInto: () => insertQuery,
    updateTable: () => updateQuery,
  } as unknown as Kysely<Database>;

  return {
    db,
    get selectAllCount() {
      return selectAllCount;
    },
    holdNextSelectAll: () => {
      let resolveGate: () => void = () => undefined;
      holdGate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      return () => {
        holdGate = undefined;
        resolveGate();
      };
    },
  };
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test("getGuildSettingsData caches repeated reads for the same guild", async () => {
  const fake = createFakeDb({ ai_thinking_enabled: true });

  const first = await getGuildSettingsData(fake.db, "guild-cache-sequential");
  const second = await getGuildSettingsData(fake.db, "guild-cache-sequential");

  assert.equal(fake.selectAllCount, 1);
  assert.deepEqual(first, { ai_thinking_enabled: true });
  assert.equal(second, first);
});

test("upsertGuildSettingsData invalidates cached settings immediately after update", async () => {
  const fake = createFakeDb({ ai_thinking_enabled: false });

  const before = await getGuildSettingsData(fake.db, "guild-cache-upsert");
  assert.equal(before.ai_thinking_enabled, false);
  assert.equal(fake.selectAllCount, 1);

  await upsertGuildSettingsData(fake.db, "guild-cache-upsert", { ai_thinking_enabled: true });
  const after = await getGuildSettingsData(fake.db, "guild-cache-upsert");

  assert.equal(after.ai_thinking_enabled, true);
  assert.equal(fake.selectAllCount, 2);
});

test("upsertGuildSettingsData invalidates cached settings immediately after insert", async () => {
  const fake = createFakeDb();

  const before = await getGuildSettingsData(fake.db, "guild-cache-insert");
  assert.deepEqual(before, {});
  assert.equal(fake.selectAllCount, 1);

  await upsertGuildSettingsData(fake.db, "guild-cache-insert", { ai_thinking_enabled: true });
  const after = await getGuildSettingsData(fake.db, "guild-cache-insert");

  assert.equal(after.ai_thinking_enabled, true);
  assert.equal(fake.selectAllCount, 2);
});

test("an in-flight read does not cache a stale result after a concurrent upsert", async () => {
  const fake = createFakeDb({ ai_thinking_enabled: false });
  const release = fake.holdNextSelectAll();

  const pendingRead = getGuildSettingsData(fake.db, "guild-cache-stale");
  await flushEventLoop();
  assert.equal(fake.selectAllCount, 1);

  await upsertGuildSettingsData(fake.db, "guild-cache-stale", { ai_thinking_enabled: true });
  release();
  const staleResult = await pendingRead;
  assert.equal(staleResult.ai_thinking_enabled, false);

  const freshResult = await getGuildSettingsData(fake.db, "guild-cache-stale");
  assert.equal(freshResult.ai_thinking_enabled, true);
  assert.equal(fake.selectAllCount, 2);
});

test("getGuildSettingsData returns a frozen empty object when no row exists", async () => {
  const fake = createFakeDb();

  const result = await getGuildSettingsData(fake.db, "guild-cache-empty");

  assert.deepEqual(result, {});
  assert.equal(Object.isFrozen(result), true);
});
