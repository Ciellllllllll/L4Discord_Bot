import assert from "node:assert/strict";
import test from "node:test";
import type { CoreDeps } from "../../core/deps.js";
import { incrementStampUsage, incrementStampUsages } from "./stampUsageStore.js";

type InsertRow = Record<string, unknown>;

type InsertCall = {
  rows: InsertRow[];
  conflictColumns: string[];
  updateSet: Record<string, unknown> | null;
};

// insertInto の呼び出しを記録し、テストごとに決めた失敗を返す偽の DB。
function createFakeDb(options: { failExecute?: boolean; failInsert?: boolean } = {}) {
  const calls: InsertCall[] = [];
  const db = {
    insertInto: (table: string) => {
      if (options.failInsert) {
        throw new Error(`unexpected insert into ${table}`);
      }
      assert.equal(table, "stamp_usage");
      const call: InsertCall = { rows: [], conflictColumns: [], updateSet: null };
      const insert = {
        values: (rows: InsertRow | InsertRow[]) => {
          call.rows = Array.isArray(rows) ? rows : [rows];
          return insert;
        },
        onConflict: (build: (oc: unknown) => unknown) => {
          build({
            columns: (columns: string[]) => {
              call.conflictColumns = columns;
              return {
                doUpdateSet: (update: Record<string, unknown>) => {
                  call.updateSet = update;
                  return insert;
                },
              };
            },
          });
          return insert;
        },
        execute: async () => {
          calls.push(call);
          if (options.failExecute) {
            throw new Error("stamp_usage db down");
          }
          return [];
        },
      };
      return insert;
    },
  };
  return { ctx: { db } as unknown as Pick<CoreDeps, "db">, calls };
}

test("incrementStampUsages upserts unique emojis in a single query", async () => {
  const { ctx, calls } = createFakeDb();

  await incrementStampUsages(ctx, "guild-1", "user-1", [
    { id: "a", name: "alpha" },
    { id: "b", name: "beta", count: 3 },
    { id: "long", name: "x".repeat(200), count: 2.9 },
  ]);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.conflictColumns, ["guild_id", "user_id", "emoji_id"]);
  assert.deepEqual(
    calls[0]!.rows.map((row) => ({
      guild_id: row.guild_id,
      user_id: row.user_id,
      emoji_id: row.emoji_id,
      emoji_name: row.emoji_name,
      count: row.count,
    })),
    [
      { guild_id: "guild-1", user_id: "user-1", emoji_id: "a", emoji_name: "alpha", count: 1n },
      { guild_id: "guild-1", user_id: "user-1", emoji_id: "b", emoji_name: "beta", count: 3n },
      {
        guild_id: "guild-1",
        user_id: "user-1",
        emoji_id: "long",
        emoji_name: "x".repeat(128),
        count: 2n,
      },
    ],
  );
  assert.deepEqual(Object.keys(calls[0]!.updateSet ?? {}).sort(), [
    "count",
    "emoji_name",
    "updated_at",
  ]);
});

test("incrementStampUsages merges duplicate emoji ids and keeps the last name", async () => {
  const { ctx, calls } = createFakeDb();

  await incrementStampUsages(ctx, "guild-1", "user-1", [
    { id: "a", name: "first", count: 2 },
    { id: "b", name: "other" },
    { id: "a", name: "second", count: 0 },
    { id: "a", name: "third" },
  ]);

  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0]!.rows.map((row) => ({
      emoji_id: row.emoji_id,
      emoji_name: row.emoji_name,
      count: row.count,
    })),
    [
      { emoji_id: "a", emoji_name: "third", count: 4n },
      { emoji_id: "b", emoji_name: "other", count: 1n },
    ],
  );
});

test("incrementStampUsages sends no query for empty input", async () => {
  const { ctx, calls } = createFakeDb();

  await incrementStampUsages(ctx, "guild-1", "user-1", []);
  assert.equal(calls.length, 0);
});

test("incrementStampUsages splits a large batch into chunks", async () => {
  const { ctx, calls } = createFakeDb();
  const items = Array.from({ length: 501 }, (_, index) => ({
    id: `emoji-${index}`,
    name: `name-${index}`,
  }));

  await incrementStampUsages(ctx, "guild-1", "user-1", items);

  assert.deepEqual(calls.map((call) => call.rows.length), [500, 1]);
  const ids = calls.flatMap((call) => call.rows.map((row) => row.emoji_id));
  assert.equal(new Set(ids).size, 501);
});

test("incrementStampUsages propagates database errors", async () => {
  const { ctx } = createFakeDb({ failExecute: true });

  await assert.rejects(
    incrementStampUsages(ctx, "guild-1", "user-1", [{ id: "a", name: "alpha" }]),
    /stamp_usage db down/,
  );
});

test("incrementStampUsage upserts a single emoji with the given count", async () => {
  const { ctx, calls } = createFakeDb();

  await incrementStampUsage(ctx, "guild-1", "user-1", { id: "a", name: "alpha" }, 5);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.rows.length, 1);
  assert.equal(calls[0]!.rows[0]!.count, 5n);
  assert.deepEqual(calls[0]!.conflictColumns, ["guild_id", "user_id", "emoji_id"]);
});
