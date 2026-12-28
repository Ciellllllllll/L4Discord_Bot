import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "discord.js";
import type { BotContext } from "../bot/context.js";
import { handlePrefixMessage } from "./prefixHandlers.js";

void test("prefix commands run when BOT_VERSION is below their former minimum gate version", async () => {
  const replies: unknown[] = [];
  const message = {
    author: { bot: false, id: "user" },
    guildId: "guild",
    content: "!reload",
    reply: async (payload: unknown) => {
      replies.push(payload);
      return {} as never;
    },
  } as unknown as Message;
  const ctx = {
    config: { GUILD_ID: "guild", BOT_PROFILE: "production", BOT_VERSION: "0.0.1", OWNER_ID: "owner" },
    log: { info: () => undefined, debug: () => undefined },
  } as unknown as BotContext;

  const handled = await handlePrefixMessage(message, ctx);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["OWNER専用です。"]);
});
