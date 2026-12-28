import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { AppConfig } from "../../core/config.js";
import type { AutomoderationDatabase, Database } from "../../core/db/types.js";
import { getDefaultAutoModSettings, getMergedAutoModSettings, updateAutoModSettings } from "./autoModerationSettings.js";
import { copyAutomodFromGuildSettingsIfMissing } from "./copyAutomodFromGuildSettings.js";

type StoredAutomodRow = {
  data: unknown;
  updated_at: Date;
  revision: number;
};

type FakeAutomodDb = {
  db: Kysely<AutomoderationDatabase>;
  readonly selectAllCount: number;
  readonly revisionSelectCount: number;
  readonly writeCount: number;
  getData: (guildId: string) => unknown;
  setData: (guildId: string, data: unknown) => void;
  holdNextSelectAll: () => () => void;
  holdNextRevisionSelect: () => () => void;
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

function createHold(setGate: (gate: Promise<void> | undefined) => void): () => void {
  let resolveGate: () => void = () => undefined;
  setGate(
    new Promise<void>((resolve) => {
      resolveGate = resolve;
    }),
  );
  return () => {
    setGate(undefined);
    resolveGate();
  };
}

function createFakeAutomodDb(initial?: { guildId: string; data: unknown }): FakeAutomodDb {
  const rows = new Map<string, StoredAutomodRow>();
  if (initial) {
    rows.set(initial.guildId, {
      data: normalizeStoredData(initial.data),
      updated_at: new Date(),
      revision: 0,
    });
  }
  let selectAllCount = 0;
  let revisionSelectCount = 0;
  let writeCount = 0;
  let selectAllGate: Promise<void> | undefined;
  let revisionSelectGate: Promise<void> | undefined;

  const selectFrom = () => {
    let selectMode: "all" | "guild_id" | "revision" = "all";
    let targetGuildId = "";
    const query: Record<string, unknown> = {};
    query.selectAll = () => {
      selectMode = "all";
      return query;
    };
    query.select = (columns: string | string[]) => {
      const firstColumn = Array.isArray(columns) ? columns[0] : columns;
      selectMode = firstColumn === "guild_id" ? "guild_id" : "revision";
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
      let gate: Promise<void> | undefined;
      if (selectMode === "all") {
        selectAllCount += 1;
        gate = selectAllGate;
        selectAllGate = undefined;
      } else {
        revisionSelectCount += 1;
        gate = revisionSelectGate;
        revisionSelectGate = undefined;
      }
      const snapshot = rows.get(targetGuildId);
      if (gate) {
        await gate;
      }
      if (!snapshot) {
        return undefined;
      }
      if (selectMode === "revision") {
        return { data: snapshot.data, revision: snapshot.revision };
      }
      return {
        guild_id: targetGuildId,
        data: snapshot.data,
        updated_at: snapshot.updated_at,
        revision: snapshot.revision,
      };
    };
    return query;
  };

  const insertInto = () => {
    let insertValues: Record<string, unknown> = {};
    const query: Record<string, unknown> = {};
    query.values = (values: Record<string, unknown>) => {
      insertValues = values;
      return query;
    };
    query.onConflict = (
      callback: (target: {
        column: (name: string) => { doNothing: () => Record<string, unknown> };
      }) => unknown,
    ) => {
      callback({ column: () => ({ doNothing: () => query }) });
      return query;
    };
    const insertRow = (): boolean => {
      const guildId = String(insertValues.guild_id);
      if (rows.has(guildId)) {
        return false;
      }
      rows.set(guildId, {
        data: normalizeStoredData(insertValues.data),
        updated_at: (insertValues.updated_at as Date | undefined) ?? new Date(),
        revision: typeof insertValues.revision === "number" ? insertValues.revision : 0,
      });
      writeCount += 1;
      return true;
    };
    query.executeTakeFirst = async () => {
      const inserted = insertRow();
      return { numInsertedOrUpdatedRows: inserted ? 1 : 0 };
    };
    query.execute = async () => {
      insertRow();
    };
    return query;
  };

  const updateTable = () => {
    let updateValues: Record<string, unknown> = {};
    let targetGuildId = "";
    let expectedRevision: number | undefined;
    const query: Record<string, unknown> = {};
    query.set = (values: Record<string, unknown>) => {
      updateValues = values;
      return query;
    };
    query.where = (column: string, _operator: string, value: unknown) => {
      if (column === "revision") {
        expectedRevision = value as number;
      } else if (column === "guild_id") {
        targetGuildId = String(value);
      }
      return query;
    };
    query.executeTakeFirst = async () => {
      const existing = rows.get(targetGuildId);
      if (!existing) {
        return { numUpdatedRows: 0 };
      }
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        return { numUpdatedRows: 0 };
      }
      rows.set(targetGuildId, {
        data: normalizeStoredData(updateValues.data),
        updated_at: (updateValues.updated_at as Date | undefined) ?? existing.updated_at,
        revision: typeof updateValues.revision === "number" ? updateValues.revision : existing.revision,
      });
      writeCount += 1;
      return { numUpdatedRows: 1 };
    };
    return query;
  };

  const db = {
    selectFrom,
    insertInto,
    updateTable,
  } as unknown as Kysely<AutomoderationDatabase>;

  return {
    db,
    get selectAllCount() {
      return selectAllCount;
    },
    get revisionSelectCount() {
      return revisionSelectCount;
    },
    get writeCount() {
      return writeCount;
    },
    getData: (guildId: string) => rows.get(guildId)?.data,
    setData: (guildId: string, data: unknown) => {
      const existing = rows.get(guildId);
      rows.set(guildId, {
        data: normalizeStoredData(data),
        updated_at: new Date(),
        revision: (existing?.revision ?? 0) + 1,
      });
    },
    holdNextSelectAll: () => createHold((gate) => { selectAllGate = gate; }),
    holdNextRevisionSelect: () => createHold((gate) => { revisionSelectGate = gate; }),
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
  assert.equal(fake.selectAllCount, 2);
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
  assert.equal(fake.selectAllCount, 2);
});

test("updateAutoModSettings keeps both concurrent updates by retrying with the latest revision", async () => {
  const guildId = "guild-automod-concurrent-update";
  const fake = createFakeAutomodDb({ guildId, data: { linkBlock: false } });
  const ctx = { config: {} as AppConfig, automodDb: fake.db };
  const releaseFirstRead = fake.holdNextRevisionSelect();

  const firstUpdate = updateAutoModSettings(ctx, guildId, { linkBlock: true });
  await flushEventLoop();
  assert.equal(fake.revisionSelectCount, 1);

  await updateAutoModSettings(ctx, guildId, { inviteBlock: true });
  releaseFirstRead();
  await firstUpdate;

  const stored = fake.getData(guildId) as Record<string, unknown>;
  assert.equal(stored.linkBlock, true);
  assert.equal(stored.inviteBlock, true);
  assert.equal("enabled" in stored, false);
  assert.equal(fake.writeCount, 2);
});

test("updateAutoModSettings saves only the changed values and adds defaults on read", async () => {
  const guildId = "guild-automod-defaults-on-read";
  const fake = createFakeAutomodDb();
  const ctx = {
    config: { MOD_LOG_CHANNEL_ID: "1234567890" } as AppConfig,
    automodDb: fake.db,
  };

  const updated = await updateAutoModSettings(ctx, guildId, { linkBlock: true });

  assert.equal(updated.linkBlock, true);
  assert.equal(updated.enabled, true);
  assert.equal(updated.modlogChannelId, "1234567890");
  assert.deepEqual(fake.getData(guildId), { linkBlock: true });

  const merged = await getMergedAutoModSettings(ctx, guildId);
  assert.equal(merged.linkBlock, true);
  assert.equal(merged.spamBlock, true);
  assert.equal(merged.modlogChannelId, "1234567890");
});

test("getMergedAutoModSettings reads an existing row that contains every field", async () => {
  const guildId = "guild-automod-all-fields";
  const stored = {
    enabled: false,
    linkBlock: true,
    inviteBlock: true,
    spamBlock: false,
    spamWindowSec: 15,
    spamThreshold: 10,
    timeoutSec: 300,
    modlogChannelId: " 9876543210 ",
  };
  const fake = createFakeAutomodDb({ guildId, data: stored });
  const ctx = {
    config: { MOD_LOG_CHANNEL_ID: "1111111111" } as AppConfig,
    automodDb: fake.db,
  };

  const result = await getMergedAutoModSettings(ctx, guildId);

  assert.deepEqual(result, { ...stored, modlogChannelId: "9876543210" });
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

test("getDefaultAutoModSettings resolves the AutoMod log channel with the shared fallback order", () => {
  const resolve = (values: Partial<AppConfig>) =>
    getDefaultAutoModSettings({ config: values as AppConfig }).modlogChannelId;

  assert.equal(
    resolve({
      MOD_LOG_CHANNEL_ID: "111111111111111111",
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
    }),
    "111111111111111111",
  );
  assert.equal(
    resolve({
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
    }),
    "222222222222222222",
  );
  assert.equal(
    resolve({ LOG_CHANNEL_ID: "", LOGGER_CHANNEL_ID: "333333333333333333" }),
    "333333333333333333",
  );
  assert.equal(resolve({ LOG_CHANNEL_ID: "not-a-channel", LOGGER_CHANNEL_ID: "abc" }), "");
});
