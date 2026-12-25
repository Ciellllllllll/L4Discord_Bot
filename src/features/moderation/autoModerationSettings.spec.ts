import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { AppConfig } from "../../core/config.js";
import type { AutomoderationDatabase, Database } from "../../core/db/types.js";
import {
  AUTOMOD_SETTINGS_CACHE_TTL_MS,
  getMergedAutoModSettings,
  updateAutoModSettings,
} from "./autoModerationSettings.js";
import { copyAutomodFromGuildSettingsIfMissing } from "./copyAutomodFromGuildSettings.js";

type StoredAutomodRow = {
  data: unknown;
  updated_at: Date;
};

type FakeAutomodDb = {
  db: Kysely<AutomoderationDatabase>;
  readonly selectAllCount: number;
  readonly writeCount: number;
  setData: (guildId: string, data: unknown) => void;
  failNextSelectAll: (count?: number) => void;
  holdNextSelectAll: () => () => void;
};

type FakeGuildSettingsDb = {
  db: Kysely<Database>;
};

function normalizeStoredData(value: unknown): unknown {
  if (typeof value === "string") {
    return JSON.parse(value) as unknown;
  }
  return value;
}

function createFakeAutomodDb(initial?: { guildId: string; data: unknown }): FakeAutomodDb {
  const rows = new Map<string, StoredAutomodRow>();
  if (initial) {
    rows.set(initial.guildId, {
      data: normalizeStoredData(initial.data),
      updated_at: new Date(),
    });
  }
  let selectAllCount = 0;
  let writeCount = 0;
  let failSelectAllCount = 0;
  let holdGate: Promise<void> | undefined;

  const selectFrom = () => {
    let selectMode: "all" | "guild_id" = "all";
    let targetGuildId = "";
    const query: Record<string, unknown> = {};
    query.selectAll = () => {
      selectMode = "all";
      return query;
    };
    query.select = () => {
      selectMode = "guild_id";
      return query;
    };
    query.where = (_column: string, _operator: string, value: string) => {
      targetGuildId = value;
      return query;
    };
    query.executeTakeFirst = async () => {
      if (selectMode === "guild_id") {
        return rows.has(targetGuildId) ? { guild_id: targetGuildId } : undefined;
      }
      selectAllCount += 1;
      const snapshot = rows.get(targetGuildId);
      const gate = holdGate;
      holdGate = undefined;
      if (gate) {
        await gate;
      }
      if (failSelectAllCount > 0) {
        failSelectAllCount -= 1;
        throw new Error("automod settings db down");
      }
      if (!snapshot) {
        return undefined;
      }
      return {
        guild_id: targetGuildId,
        data: snapshot.data,
        updated_at: snapshot.updated_at,
      };
    };
    return query;
  };

  const insertInto = () => {
    let insertValues: Record<string, unknown> = {};
    let updateValues: Record<string, unknown> | undefined;
    const query: Record<string, unknown> = {};
    query.values = (values: Record<string, unknown>) => {
      insertValues = values;
      return query;
    };
    query.onConflict = (
      callback: (target: {
        column: (name: string) => { doUpdateSet: (values: Record<string, unknown>) => void };
      }) => unknown,
    ) => {
      callback({
        column: () => ({
          doUpdateSet: (values: Record<string, unknown>) => {
            updateValues = values;
          },
        }),
      });
      return query;
    };
    query.execute = async () => {
      const guildId = String(insertValues.guild_id);
      const existing = rows.get(guildId);
      const values = existing && updateValues ? updateValues : insertValues;
      rows.set(guildId, {
        data: normalizeStoredData(values.data),
        updated_at: (values.updated_at as Date | undefined) ?? new Date(),
      });
      writeCount += 1;
    };
    return query;
  };

  const db = {
    selectFrom,
    insertInto,
  } as unknown as Kysely<AutomoderationDatabase>;

  return {
    db,
    get selectAllCount() {
      return selectAllCount;
    },
    get writeCount() {
      return writeCount;
    },
    setData: (guildId: string, data: unknown) => {
      rows.set(guildId, {
        data: normalizeStoredData(data),
        updated_at: new Date(),
      });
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

function createFakeGuildSettingsDb(initialData?: unknown): FakeGuildSettingsDb {
  const query: Record<string, unknown> = {};
  query.selectAll = () => query;
  query.where = () => query;
  query.executeTakeFirst = async () => {
    if (initialData === undefined) {
      return undefined;
    }
    return { data: initialData };
  };
  const db = {
    selectFrom: () => query,
  } as unknown as Kysely<Database>;
  return { db };
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test("getMergedAutoModSettings caches repeated reads for the same guild", async () => {
  const guildId = "guild-automod-cache-sequential";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: true } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };

  const first = await getMergedAutoModSettings(ctx, guildId);
  const second = await getMergedAutoModSettings(ctx, guildId);

  assert.equal(fake.selectAllCount, 1);
  assert.equal(first.linkBlock, true);
  assert.equal(first.enabled, true);
  assert.equal(second, first);
});

test("getMergedAutoModSettings shares one in-flight read across concurrent calls", async () => {
  const guildId = "guild-automod-cache-concurrent";
  const fake = createFakeAutomodDb({ guildId, data: { inviteBlock: true } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };

  const results = await Promise.all(
    Array.from({ length: 6 }, () => getMergedAutoModSettings(ctx, guildId)),
  );

  assert.equal(fake.selectAllCount, 1);
  for (const result of results) {
    assert.equal(result.inviteBlock, true);
    assert.equal(result, results[0]);
  }
});

test("updateAutoModSettings invalidates cached settings immediately after update", async () => {
  const guildId = "guild-automod-cache-update";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: false } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };

  const before = await getMergedAutoModSettings(ctx, guildId);
  assert.equal(before.linkBlock, false);
  assert.equal(fake.selectAllCount, 1);

  const updated = await updateAutoModSettings(ctx, guildId, { linkBlock: true });
  assert.equal(updated.linkBlock, true);
  assert.equal(fake.writeCount, 1);

  const after = await getMergedAutoModSettings(ctx, guildId);
  assert.equal(after.linkBlock, true);
  assert.equal(fake.selectAllCount, 3);
});

test("an in-flight read does not cache a stale result after a concurrent update", async () => {
  const guildId = "guild-automod-cache-stale";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: false } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };
  const release = fake.holdNextSelectAll();

  const pendingRead = getMergedAutoModSettings(ctx, guildId);
  await flushEventLoop();
  assert.equal(fake.selectAllCount, 1);

  await updateAutoModSettings(ctx, guildId, { linkBlock: true });
  release();
  const staleResult = await pendingRead;
  assert.equal(staleResult.linkBlock, false);

  const freshResult = await getMergedAutoModSettings(ctx, guildId);
  assert.equal(freshResult.linkBlock, true);
  assert.equal(fake.selectAllCount, 3);
});

test("getMergedAutoModSettings does not cache a failed read", async () => {
  const guildId = "guild-automod-cache-failure";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: true } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };
  fake.failNextSelectAll();

  await assert.rejects(
    getMergedAutoModSettings(ctx, guildId),
    /automod settings db down/,
  );
  const result = await getMergedAutoModSettings(ctx, guildId);

  assert.equal(result.linkBlock, true);
  assert.equal(fake.selectAllCount, 2);
});

test("getMergedAutoModSettings refetches after the cache TTL expires", async () => {
  const guildId = "guild-automod-cache-ttl";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: false } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };
  let currentTime = 1_000;
  const now = () => currentTime;

  const first = await getMergedAutoModSettings(ctx, guildId, now);
  assert.equal(first.linkBlock, false);

  fake.setData(guildId, { linkBlock: true });
  currentTime += AUTOMOD_SETTINGS_CACHE_TTL_MS - 1;
  const stillCached = await getMergedAutoModSettings(ctx, guildId, now);
  assert.equal(stillCached.linkBlock, false);
  assert.equal(fake.selectAllCount, 1);

  currentTime += 1;
  const refreshed = await getMergedAutoModSettings(ctx, guildId, now);
  assert.equal(refreshed.linkBlock, true);
  assert.equal(fake.selectAllCount, 2);
});

test("getMergedAutoModSettings keeps caches separate per Kysely instance", async () => {
  const guildId = "guild-automod-cache-instance";
  const firstFake = createFakeAutomodDb({ guildId, data: { linkBlock: true } });
  const secondFake = createFakeAutomodDb({ guildId, data: { inviteBlock: true } });
  const firstCtx = { config: {} as AppConfig, automodDb: firstFake.db };
  const secondCtx = { config: {} as AppConfig, automodDb: secondFake.db };

  const [first, second] = await Promise.all([
    getMergedAutoModSettings(firstCtx, guildId),
    getMergedAutoModSettings(secondCtx, guildId),
  ]);
  const [firstAgain, secondAgain] = await Promise.all([
    getMergedAutoModSettings(firstCtx, guildId),
    getMergedAutoModSettings(secondCtx, guildId),
  ]);

  assert.equal(first.linkBlock, true);
  assert.equal(second.inviteBlock, true);
  assert.equal(firstAgain, first);
  assert.equal(secondAgain, second);
  assert.equal(firstFake.selectAllCount, 1);
  assert.equal(secondFake.selectAllCount, 1);
});

test("getMergedAutoModSettings returns deeply frozen settings", async () => {
  const guildId = "guild-automod-cache-freeze";
  const fake = createFakeAutomodDb({
    guildId,
    data: {
      linkBlock: true,
      modlogChannelId: "1234567890",
      extra: { nested: ["value"] },
    },
  });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };

  const result = await getMergedAutoModSettings(ctx, guildId);
  const extra = (result as unknown as { extra: { nested: string[] } }).extra;

  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(extra), true);
  assert.equal(Object.isFrozen(extra.nested), true);
  assert.throws(() => {
    result.linkBlock = false;
  }, TypeError);
  assert.throws(() => {
    extra.nested.push("changed");
  }, TypeError);
  assert.equal(result.linkBlock, true);
  assert.deepEqual(extra.nested, ["value"]);
});

test("copyAutomodFromGuildSettingsIfMissing invalidates cached defaults after insert", async () => {
  const guildId = "guild-automod-cache-copy";
  const fakeAutomod = createFakeAutomodDb();
  const fakeGuildSettings = createFakeGuildSettingsDb({
    automod_settings: {
      linkBlock: true,
      inviteBlock: true,
      spamThreshold: 9,
    },
  });
  const ctx = {
    config: {} as AppConfig,
    automodDb: fakeAutomod.db,
    db: fakeGuildSettings.db,
  };

  const before = await getMergedAutoModSettings(ctx, guildId);
  assert.equal(before.linkBlock, false);
  assert.equal(fakeAutomod.selectAllCount, 1);

  await copyAutomodFromGuildSettingsIfMissing(ctx, guildId);
  const after = await getMergedAutoModSettings(ctx, guildId);

  assert.equal(after.linkBlock, true);
  assert.equal(after.inviteBlock, true);
  assert.equal(after.spamThreshold, 9);
  assert.equal(fakeAutomod.selectAllCount, 2);
  assert.equal(fakeAutomod.writeCount, 1);
  assert.equal(Object.isFrozen(after), true);
});
