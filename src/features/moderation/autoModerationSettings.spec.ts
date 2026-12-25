import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreDeps } from "../../core/deps.js";
import { copyAutomodFromGuildSettingsIfMissing } from "./copyAutomodFromGuildSettings.js";
import {
  AUTOMOD_SETTINGS_CACHE_TTL_MS,
  getMergedAutoModSettings,
  updateAutoModSettings,
} from "./autoModerationSettings.js";

const TEST_CONFIG = {
  MOD_LOG_CHANNEL_ID: "",
  LOGGER_CHANNEL_ID: "",
  LOG_CHANNEL_ID: "",
} as unknown as CoreDeps["config"];

function createFakeAutomodDb() {
  const rows = new Map<string, unknown>();
  let selectCount = 0;
  let writeCount = 0;
  let failNextSelectCount = 0;
  let holdGate: Promise<void> | undefined;

  const db = {
    selectFrom(table: string) {
      if (table !== "automod_guild_settings") {
        throw new Error(`unexpected table: ${table}`);
      }
      let targetGuildId = "";
      let selectsAll = true;
      const query = {
        selectAll() {
          selectsAll = true;
          return query;
        },
        select() {
          selectsAll = false;
          return query;
        },
        where(column: string, _op: string, value: string) {
          if (column !== "guild_id") {
            throw new Error(`unexpected column: ${column}`);
          }
          targetGuildId = value;
          return query;
        },
        async executeTakeFirst() {
          selectCount += 1;
          const hasRow = rows.has(targetGuildId);
          const data = rows.get(targetGuildId);
          const gate = holdGate;
          holdGate = undefined;
          if (gate) {
            await gate;
          }
          if (failNextSelectCount > 0) {
            failNextSelectCount -= 1;
            throw new Error("automod db down");
          }
          if (!hasRow) {
            return undefined;
          }
          if (!selectsAll) {
            return { guild_id: targetGuildId };
          }
          return {
            guild_id: targetGuildId,
            data,
            updated_at: new Date("2026-01-01T00:00:00.000Z"),
          };
        },
      };
      return query;
    },
    insertInto(table: string) {
      if (table !== "automod_guild_settings") {
        throw new Error(`unexpected table: ${table}`);
      }
      let insertValues: Record<string, unknown> = {};
      let conflictValues: Record<string, unknown> | undefined;
      const query = {
        values(values: Record<string, unknown>) {
          insertValues = values;
          return query;
        },
        onConflict(
          callback: (oc: {
            column: (name: string) => {
              doUpdateSet: (values: Record<string, unknown>) => unknown;
            };
          }) => unknown,
        ) {
          callback({
            column: () => ({
              doUpdateSet: (values) => {
                conflictValues = values;
                return query;
              },
            }),
          });
          return query;
        },
        async execute() {
          writeCount += 1;
          const guildId = String(insertValues.guild_id);
          const existing = rows.get(guildId);
          if (existing === undefined) {
            rows.set(guildId, insertValues.data);
            return;
          }
          if (conflictValues) {
            rows.set(guildId, conflictValues.data);
          }
        },
      };
      return query;
    },
  };

  return {
    db: db as unknown as CoreDeps["automodDb"],
    get selectCount() {
      return selectCount;
    },
    get writeCount() {
      return writeCount;
    },
    setData: (guildId: string, data: unknown) => {
      rows.set(guildId, data);
    },
    failNextSelects: (count = 1) => {
      failNextSelectCount = count;
    },
    holdNextSelect: () => {
      let release: () => void = () => undefined;
      holdGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        holdGate = undefined;
        release();
      };
    },
  };
}

function createFakeGuildDb(data: unknown): CoreDeps["db"] {
  const query = {
    selectAll() {
      return query;
    },
    where() {
      return query;
    },
    async executeTakeFirst() {
      return { data };
    },
  };
  const db = {
    selectFrom(table: string) {
      if (table !== "guild_settings") {
        throw new Error(`unexpected table: ${table}`);
      }
      return query;
    },
  };
  return db as unknown as CoreDeps["db"];
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test("getMergedAutoModSettings caches repeated reads for the same guild", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-cache", { inviteBlock: true, spamBlock: false });
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  const first = await getMergedAutoModSettings(ctx, "guild-cache");
  const second = await getMergedAutoModSettings(ctx, "guild-cache");

  assert.equal(fake.selectCount, 1);
  assert.equal(first.enabled, true);
  assert.equal(first.inviteBlock, true);
  assert.equal(first.spamBlock, false);
  assert.equal(second, first);
});

test("getMergedAutoModSettings shares one in-flight read across concurrent calls", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-concurrent", { linkBlock: true });
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  const results = await Promise.all(
    Array.from({ length: 6 }, () => getMergedAutoModSettings(ctx, "guild-concurrent")),
  );

  assert.equal(fake.selectCount, 1);
  for (const result of results) {
    assert.equal(result.linkBlock, true);
    assert.equal(result, results[0]);
  }
});

test("updateAutoModSettings invalidates the cached settings immediately", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-update", { inviteBlock: false });
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  const before = await getMergedAutoModSettings(ctx, "guild-update");
  assert.equal(before.inviteBlock, false);
  assert.equal(fake.selectCount, 1);

  const updated = await updateAutoModSettings(ctx, "guild-update", { inviteBlock: true });
  assert.equal(updated.inviteBlock, true);
  assert.equal(fake.writeCount, 1);

  const after = await getMergedAutoModSettings(ctx, "guild-update");
  assert.equal(after.inviteBlock, true);
  assert.equal(fake.selectCount, 2);
});

test("copyAutomodFromGuildSettingsIfMissing invalidates the cached settings", async () => {
  const fake = createFakeAutomodDb();
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  const before = await getMergedAutoModSettings(ctx, "guild-copy");
  assert.equal(before.inviteBlock, false);
  assert.equal(fake.selectCount, 1);

  const guildDb = createFakeGuildDb({
    automod_settings: { inviteBlock: true, spamBlock: false },
  });
  await copyAutomodFromGuildSettingsIfMissing(
    { automodDb: fake.db, db: guildDb },
    "guild-copy",
  );

  const after = await getMergedAutoModSettings(ctx, "guild-copy");
  assert.equal(after.inviteBlock, true);
  assert.equal(after.spamBlock, false);
  assert.equal(fake.selectCount, 3);
  assert.equal(fake.writeCount, 1);
});

test("an in-flight read does not cache a stale result after a concurrent copy", async () => {
  const fake = createFakeAutomodDb();
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };
  const release = fake.holdNextSelect();

  const pendingRead = getMergedAutoModSettings(ctx, "guild-stale");
  await flushEventLoop();
  assert.equal(fake.selectCount, 1);

  const guildDb = createFakeGuildDb({ automod_settings: { inviteBlock: true } });
  await copyAutomodFromGuildSettingsIfMissing(
    { automodDb: fake.db, db: guildDb },
    "guild-stale",
  );
  release();
  const staleResult = await pendingRead;
  assert.equal(staleResult.inviteBlock, false);

  const freshResult = await getMergedAutoModSettings(ctx, "guild-stale");
  assert.equal(freshResult.inviteBlock, true);
  assert.equal(fake.selectCount, 3);
});

test("getMergedAutoModSettings does not cache a failed read", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-failure", { enabled: false });
  fake.failNextSelects();
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  await assert.rejects(
    getMergedAutoModSettings(ctx, "guild-failure"),
    /automod db down/,
  );
  const result = await getMergedAutoModSettings(ctx, "guild-failure");

  assert.equal(result.enabled, false);
  assert.equal(fake.selectCount, 2);
});

test("getMergedAutoModSettings refetches after the cache TTL expires", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-ttl", { inviteBlock: false });
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };
  let currentTime = 1_000;
  const now = () => currentTime;

  const first = await getMergedAutoModSettings(ctx, "guild-ttl", now);
  assert.equal(first.inviteBlock, false);

  fake.setData("guild-ttl", { inviteBlock: true });
  currentTime += AUTOMOD_SETTINGS_CACHE_TTL_MS - 1;
  const stillCached = await getMergedAutoModSettings(ctx, "guild-ttl", now);
  assert.equal(stillCached.inviteBlock, false);
  assert.equal(fake.selectCount, 1);

  currentTime += 1;
  const refreshed = await getMergedAutoModSettings(ctx, "guild-ttl", now);
  assert.equal(refreshed.inviteBlock, true);
  assert.equal(fake.selectCount, 2);
});

test("getMergedAutoModSettings keeps caches separate per automodDb instance", async () => {
  const firstFake = createFakeAutomodDb();
  const secondFake = createFakeAutomodDb();
  firstFake.setData("guild-instance", { modlogChannelId: "1111111111" });
  secondFake.setData("guild-instance", { modlogChannelId: "2222222222" });

  const [first, second] = await Promise.all([
    getMergedAutoModSettings(
      { config: TEST_CONFIG, automodDb: firstFake.db },
      "guild-instance",
    ),
    getMergedAutoModSettings(
      { config: TEST_CONFIG, automodDb: secondFake.db },
      "guild-instance",
    ),
  ]);
  const [firstAgain, secondAgain] = await Promise.all([
    getMergedAutoModSettings(
      { config: TEST_CONFIG, automodDb: firstFake.db },
      "guild-instance",
    ),
    getMergedAutoModSettings(
      { config: TEST_CONFIG, automodDb: secondFake.db },
      "guild-instance",
    ),
  ]);

  assert.equal(first.modlogChannelId, "1111111111");
  assert.equal(second.modlogChannelId, "2222222222");
  assert.equal(firstAgain, first);
  assert.equal(secondAgain, second);
  assert.equal(firstFake.selectCount, 1);
  assert.equal(secondFake.selectCount, 1);
});

test("getMergedAutoModSettings returns deeply frozen cached settings", async () => {
  const fake = createFakeAutomodDb();
  fake.setData("guild-freeze", { inviteBlock: true });
  const ctx = { config: TEST_CONFIG, automodDb: fake.db };

  const result = await getMergedAutoModSettings(ctx, "guild-freeze");
  assert.equal(Object.isFrozen(result), true);
  assert.throws(() => {
    result.inviteBlock = false;
  }, TypeError);

  const again = await getMergedAutoModSettings(ctx, "guild-freeze");
  assert.equal(again.inviteBlock, true);
  assert.equal(fake.selectCount, 1);
});
