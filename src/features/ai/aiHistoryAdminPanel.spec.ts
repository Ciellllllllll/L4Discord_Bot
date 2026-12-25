import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleAiHistoryAdminStringSelect,
  HISTORY_ADMIN_CONVERSATION_SELECT_PREFIX,
} from "./aiHistoryAdminPanel.js";

type StoredRow = {
  id: number;
  guild_id: string;
  user_id: string;
  role: "user" | "assistant";
  content: string;
  created_at: Date;
};

// AiHistoryStore が使う最小限のインメモリ DB モック。
function makeMemoryAiHistoryDb(initialRows: StoredRow[]) {
  let rows = [...initialRows];

  return {
    getRows: () => [...rows],
    selectFrom: () => {
      const filters: Array<(row: StoredRow) => boolean> = [];
      const query = {
        select: () => query,
        where: (col: string, _op: string, value: string) => {
          filters.push((row) => String(row[col as keyof StoredRow]) === value);
          return query;
        },
        orderBy: () => query,
        execute: async () => rows.filter((row) => filters.every((fn) => fn(row))),
      };
      return query;
    },
    deleteFrom: () => {
      const filters: Array<(row: StoredRow) => boolean> = [];
      const query = {
        where: (col: string, op: string, value: string | number[]) => {
          if (op === "in" && Array.isArray(value)) {
            filters.push((row) => value.includes(Number(row[col as keyof StoredRow])));
          } else {
            filters.push((row) => String(row[col as keyof StoredRow]) === String(value));
          }
          return query;
        },
        executeTakeFirst: async () => {
          const before = rows.length;
          rows = rows.filter((row) => !filters.every((fn) => fn(row)));
          return { numDeletedRows: BigInt(before - rows.length) };
        },
        execute: async () => {
          const before = rows.length;
          rows = rows.filter((row) => !filters.every((fn) => fn(row)));
          return [{ numDeletedRows: BigInt(before - rows.length) }];
        },
      };
      return query;
    },
  };
}

test("handleAiHistoryAdminStringSelect updates the menu with recalculated ranges after deleting a conversation", async () => {
  const guildId = "100000000000000001";
  const ownerId = "200000000000000001";
  const targetUserId = "300000000000000001";

  const db = makeMemoryAiHistoryDb([
    { id: 1, guild_id: guildId, user_id: targetUserId, role: "user", content: "会話Aの質問", created_at: new Date(1) },
    { id: 2, guild_id: guildId, user_id: targetUserId, role: "assistant", content: "会話Aの返答", created_at: new Date(2) },
    { id: 3, guild_id: guildId, user_id: targetUserId, role: "user", content: "会話Bの質問", created_at: new Date(3) },
    { id: 4, guild_id: guildId, user_id: targetUserId, role: "assistant", content: "会話Bの返答", created_at: new Date(4) },
    { id: 5, guild_id: guildId, user_id: targetUserId, role: "user", content: "会話Cの質問", created_at: new Date(5) },
    { id: 6, guild_id: guildId, user_id: targetUserId, role: "assistant", content: "会話Cの返答", created_at: new Date(6) },
  ]);

  const ctx = {
    config: { GUILD_ID: guildId, OWNER_ID: ownerId, ADMIN_ROLE_ID: "role-1", AI_HISTORY_ADMIN_CHANNEL_ID: "" },
    aiHistoryDb: db,
    client: { guilds: { fetch: async () => null } },
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  };

  const updates: Array<{ content?: string; components?: Array<{ toJSON(): { components: Array<{ custom_id?: string; options?: Array<{ label: string; value: string }> }> } }> }> = [];
  const replies: unknown[] = [];

  const interaction = {
    guildId,
    user: { id: ownerId },
    customId: `${HISTORY_ADMIN_CONVERSATION_SELECT_PREFIX}${targetUserId}`,
    values: ["range:0:1"],
    update: async (payload: (typeof updates)[number]) => {
      updates.push(payload);
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const handled = await handleAiHistoryAdminStringSelect(interaction as never, ctx as never);

  assert.equal(handled, true);
  assert.equal(replies.length, 0);
  assert.equal(updates.length, 1);
  assert.match(updates[0]!.content ?? "", /削除しました。（2件）/);

  const menuJson = updates[0]!.components?.[0]?.toJSON().components[0];
  assert.equal(menuJson?.custom_id, `${HISTORY_ADMIN_CONVERSATION_SELECT_PREFIX}${targetUserId}`);
  const rangeValues = (menuJson?.options ?? []).map((opt) => ({ label: opt.label, value: opt.value }));
  assert.deepEqual(
    rangeValues.filter((item) => item.value.startsWith("range:")),
    [
      { label: "#2 会話Cの質問", value: "range:2:3" },
      { label: "#1 会話Bの質問", value: "range:0:1" },
    ],
  );

  // 更新されたメニューの「会話B」(range:0:1) を選べば、C ではなく B が消える。
  interaction.values = ["range:0:1"];
  await handleAiHistoryAdminStringSelect(interaction as never, ctx as never);
  assert.deepEqual(
    db.getRows().map((row) => row.content),
    ["会話Cの質問", "会話Cの返答"],
  );
});
