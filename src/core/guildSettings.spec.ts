import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "./db/types.js";
import {
  getGuildSettingsData,
  updateGuildSettingsData,
  upsertGuildSettingsData,
} from "./guildSettings.js";

type StoredRow = {
  data: unknown;
  revision: number;
};

type FakeGuildSettingsDb = {
  db: Kysely<Database>;
  readonly selectAllCount: number;
  readonly revisionSelectCount: number;
  setData: (data: unknown) => void;
  holdNextSelectAll: () => () => void;
};

type FakeGuildSettingsDbOptions = {
  failAllUpdates?: boolean;
};

function normalizeStoredData(value: unknown): unknown {
  if (typeof value === "string") {
    return JSON.parse(value) as unknown;
  }
  return value;
}

function cloneStoredData(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function createFakeDb(
  initialData?: unknown,
  options: FakeGuildSettingsDbOptions = {},
): FakeGuildSettingsDb {
  let row: StoredRow | undefined =
    initialData === undefined ? undefined : { data: initialData, revision: 1 };
  const failAllUpdates = options.failAllUpdates ?? false;
  let selectAllCount = 0;
  let revisionSelectCount = 0;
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
          revisionSelectCount += 1;
          if (!row) {
            return undefined;
          }
          return { data: cloneStoredData(row.data), revision: row.revision };
        }
        selectAllCount += 1;
        const snapshot = row ? { data: cloneStoredData(row.data) } : undefined;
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

  const insertInto = () => {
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
    return insertQuery;
  };

  const updateTable = () => {
    let updateValues: { data?: unknown; revision?: number } = {};
    let expectedRevision: number | undefined;
    const updateQuery = {
      set: (values: { data?: unknown; revision?: number }) => {
        updateValues = values;
        return updateQuery;
      },
      where: (column: string, _operator: string, value: unknown) => {
        if (column === "revision") {
          expectedRevision = value as number;
        }
        return updateQuery;
      },
      executeTakeFirst: async () => {
        if (!row) {
          return { numUpdatedRows: 0 };
        }
        const isConflict = expectedRevision !== undefined && expectedRevision !== row.revision;
        if (failAllUpdates || isConflict) {
          return { numUpdatedRows: 0 };
        }
        row = {
          data: normalizeStoredData(updateValues.data),
          revision: updateValues.revision ?? row.revision,
        };
        return { numUpdatedRows: 1 };
      },
    };
    return updateQuery;
  };

  const db = {
    selectFrom,
    insertInto,
    updateTable,
  } as unknown as Kysely<Database>;

  return {
    db,
    get selectAllCount() {
      return selectAllCount;
    },
    get revisionSelectCount() {
      return revisionSelectCount;
    },
    setData: (data: unknown) => {
      row = { data, revision: (row?.revision ?? 0) + 1 };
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

test("updateGuildSettingsData keeps both concurrent updates by recomputing on conflict", async () => {
  const fake = createFakeDb({ cold_keywords: ["base"] });

  await Promise.all([
    updateGuildSettingsData(fake.db, "guild-update-concurrent", (current) => ({
      cold_keywords: [...(current.cold_keywords ?? []), "one"],
    })),
    updateGuildSettingsData(fake.db, "guild-update-concurrent", (current) => ({
      cold_keywords: [...(current.cold_keywords ?? []), "two"],
    })),
  ]);

  const saved = await getGuildSettingsData(fake.db, "guild-update-concurrent");
  assert.equal(saved.cold_keywords?.length, 3);
  assert.deepEqual([...(saved.cold_keywords ?? [])].sort(), ["base", "one", "two"]);
  assert.equal(fake.revisionSelectCount, 3);
});

test("updateGuildSettingsData computes from the database row instead of cached settings", async () => {
  const fake = createFakeDb({ cold_keywords: ["base"] });
  const cached = await getGuildSettingsData(fake.db, "guild-update-ignore-cache");
  assert.deepEqual(cached.cold_keywords, ["base"]);

  fake.setData({ cold_keywords: ["base", "external"] });
  await updateGuildSettingsData(fake.db, "guild-update-ignore-cache", (current) => ({
    cold_keywords: [...(current.cold_keywords ?? []), "local"],
  }));

  const saved = await getGuildSettingsData(fake.db, "guild-update-ignore-cache");
  assert.deepEqual(saved.cold_keywords, ["base", "external", "local"]);
});

test("updateGuildSettingsData throws after the retry limit when updates keep conflicting", async () => {
  const fake = createFakeDb({ cold_keywords: ["base"] }, { failAllUpdates: true });
  let computeCalls = 0;

  await assert.rejects(
    updateGuildSettingsData(fake.db, "guild-update-exhausted", (current) => {
      computeCalls += 1;
      return { cold_keywords: [...(current.cold_keywords ?? []), `attempt-${computeCalls}`] };
    }),
    /guild settings concurrent update retry exhausted/,
  );

  assert.equal(computeCalls, 5);
  assert.equal(fake.revisionSelectCount, 5);
  const saved = await getGuildSettingsData(fake.db, "guild-update-exhausted");
  assert.deepEqual(saved.cold_keywords, ["base"]);
});
