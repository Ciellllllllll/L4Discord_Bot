import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "./db/types.js";
import {
  GUILD_SETTINGS_CACHE_TTL_MS,
  getGuildSettingsData,
  upsertGuildSettingsData,
} from "./guildSettings.js";

type StoredRow = {
  data: unknown;
  revision: number;
};

type FakeGuildSettingsDb = {
  db: Kysely<Database>;
  readonly selectAllCount: number;
  setData: (data: unknown) => void;
  failNextSelectAll: (count?: number) => void;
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
  let failSelectAllCount = 0;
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
        if (failSelectAllCount > 0) {
          failSelectAllCount -= 1;
          throw new Error("guild_settings db down");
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
    setData: (data: unknown) => {
      row = { data, revision: (row?.revision ?? 0) + 1 };
    },
    failNextSelectAll: (count = 1) => {
      failSelectAllCount = count;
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

test("getGuildSettingsData shares one in-flight read across concurrent calls", async () => {
  const fake = createFakeDb({ cold_keywords: ["a", "b"] });

  const results = await Promise.all(
    Array.from({ length: 6 }, () => getGuildSettingsData(fake.db, "guild-cache-concurrent")),
  );

  assert.equal(fake.selectAllCount, 1);
  for (const result of results) {
    assert.deepEqual(result, { cold_keywords: ["a", "b"] });
    assert.equal(result, results[0]);
  }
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

test("getGuildSettingsData does not cache a failed read", async () => {
  const fake = createFakeDb({ ai_thinking_enabled: true });
  fake.failNextSelectAll();

  await assert.rejects(
    getGuildSettingsData(fake.db, "guild-cache-failure"),
    /guild_settings db down/,
  );
  const result = await getGuildSettingsData(fake.db, "guild-cache-failure");

  assert.deepEqual(result, { ai_thinking_enabled: true });
  assert.equal(fake.selectAllCount, 2);
});

test("getGuildSettingsData refetches after the cache TTL expires", async () => {
  const fake = createFakeDb({ ai_thinking_enabled: false });
  let currentTime = 1_000;
  const now = () => currentTime;

  const first = await getGuildSettingsData(fake.db, "guild-cache-ttl", now);
  assert.equal(first.ai_thinking_enabled, false);

  fake.setData({ ai_thinking_enabled: true });
  currentTime += GUILD_SETTINGS_CACHE_TTL_MS - 1;
  const stillCached = await getGuildSettingsData(fake.db, "guild-cache-ttl", now);
  assert.equal(stillCached.ai_thinking_enabled, false);
  assert.equal(fake.selectAllCount, 1);

  currentTime += 1;
  const refreshed = await getGuildSettingsData(fake.db, "guild-cache-ttl", now);
  assert.equal(refreshed.ai_thinking_enabled, true);
  assert.equal(fake.selectAllCount, 2);
});

test("getGuildSettingsData keeps caches separate per Kysely instance", async () => {
  const firstDb = createFakeDb({ member_leave_channel_id: "channel-a" });
  const secondDb = createFakeDb({ member_leave_channel_id: "channel-b" });
  const guildId = "guild-cache-instance";

  const [first, second] = await Promise.all([
    getGuildSettingsData(firstDb.db, guildId),
    getGuildSettingsData(secondDb.db, guildId),
  ]);
  const [firstAgain, secondAgain] = await Promise.all([
    getGuildSettingsData(firstDb.db, guildId),
    getGuildSettingsData(secondDb.db, guildId),
  ]);

  assert.equal(first.member_leave_channel_id, "channel-a");
  assert.equal(second.member_leave_channel_id, "channel-b");
  assert.equal(firstAgain, first);
  assert.equal(secondAgain, second);
  assert.equal(firstDb.selectAllCount, 1);
  assert.equal(secondDb.selectAllCount, 1);
});

test("getGuildSettingsData returns deeply frozen settings", async () => {
  const fake = createFakeDb({
    cold_keywords: ["cold"],
    gif_auto_reply: {
      trigger_url: "https://example.com/t",
      response_url: "https://example.com/r",
    },
    panel_channels: { admin_channel_id: "admin" },
  });

  const result = await getGuildSettingsData(fake.db, "guild-cache-freeze");
  const keywords = result.cold_keywords;
  const gifAutoReply = result.gif_auto_reply;

  assert.ok(keywords);
  assert.ok(gifAutoReply);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(keywords), true);
  assert.equal(Object.isFrozen(gifAutoReply), true);
  assert.equal(Object.isFrozen(result.panel_channels), true);
  assert.throws(() => {
    gifAutoReply.trigger_url = "changed";
  }, TypeError);
  assert.throws(() => {
    keywords.push("changed");
  }, TypeError);
  assert.equal(gifAutoReply.trigger_url, "https://example.com/t");
  assert.deepEqual(keywords, ["cold"]);
});

test("getGuildSettingsData returns a frozen empty object when no row exists", async () => {
  const fake = createFakeDb();

  const result = await getGuildSettingsData(fake.db, "guild-cache-empty");

  assert.deepEqual(result, {});
  assert.equal(Object.isFrozen(result), true);
});
