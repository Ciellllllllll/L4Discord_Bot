import assert from "node:assert/strict";
import { test } from "node:test";
import { handlePacchiPrefixMessage } from "./pacchiPrefix.js";

test("handlePacchiPrefixMessage tells that pacchi_rate changes the reply wait time", async () => {
  const updates: Array<{ params?: unknown[] }> = [];
  const replies: string[] = [];
  const ctx = {
    config: { OWNER_ID: "owner", ADMIN_ROLE_ID: "admin-role" },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    mainPgPool: {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("UPDATE pacchi_settings SET speak_rate")) {
          updates.push({ params });
          return { rows: [] };
        }
        if (sql.includes("SELECT * FROM pacchi_settings")) {
          return {
            rows: [{
              guild_id: "guild-1",
              enabled: true,
              default_talk_enabled: true,
              default_learn_enabled: true,
              speak_rate: "normal",
              cooldown_seconds: 60,
              last_spoke_at: null,
              last_learned_at: null,
            }],
          };
        }
        return { rows: [] };
      },
    },
  };
  const message = {
    guildId: "guild-1",
    channelId: "ch-1",
    member: { id: "owner" },
    reply: async (payload: { content: string }) => {
      replies.push(payload.content);
    },
  };

  const handled = await handlePacchiPrefixMessage(message as never, ctx as never, "pacchi_rate", ["high"]);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["返信レートを high にしました。一度返信すると、次の返信まで 30 秒空けます。"]);
  assert.deepEqual(updates.map((update) => update.params?.[0]), ["high"]);
  assert.deepEqual(updates.map((update) => update.params?.[1]), [30]);
});
