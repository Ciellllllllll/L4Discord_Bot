import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { trackStampMessage } from "./trackReaction.js";

type InsertRow = Record<string, unknown>;

// スタンプ更新の insert を記録する偽の DB。
function createFakeDb() {
  const calls: InsertRow[][] = [];
  const db = {
    insertInto: (table: string) => {
      assert.equal(table, "stamp_usage");
      const call: InsertRow[] = [];
      const insert = {
        values: (rows: InsertRow | InsertRow[]) => {
          call.splice(0, call.length, ...(Array.isArray(rows) ? rows : [rows]));
          return insert;
        },
        onConflict: () => insert,
        execute: async () => {
          calls.push([...call]);
          return [];
        },
      };
      return insert;
    },
  };
  return { ctx: { db } as unknown as Pick<CoreDeps, "db">, calls };
}

test("trackStampMessage updates all emojis and stickers in one query", async () => {
  const { ctx, calls } = createFakeDb();
  const message = {
    guildId: "guild-1",
    author: { id: "user-1", bot: false },
    content:
      "<:wave:123456789012345678> hi <:wave:123456789012345678> " +
      "🎉 🎉 <:star:223456789012345678>",
    stickers: new Map([["sticker-1", { id: "sticker-1", name: "sticker-name" }]]),
  } as unknown as Message;

  await trackStampMessage(message, ctx as never);

  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0]!.map((row) => ({
      emoji_id: row.emoji_id,
      emoji_name: row.emoji_name,
      count: row.count,
    })),
    [
      { emoji_id: "123456789012345678", emoji_name: "wave", count: 2n },
      { emoji_id: "223456789012345678", emoji_name: "star", count: 1n },
      { emoji_id: "u:🎉", emoji_name: "🎉", count: 2n },
      { emoji_id: "s:sticker-1", emoji_name: "sticker-name", count: 1n },
    ],
  );
});
