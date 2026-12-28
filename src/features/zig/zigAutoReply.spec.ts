import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "discord.js";
import { handleZigAutoReply } from "./zigAutoReply.js";

type ZigAutoReplyDeps = Parameters<typeof handleZigAutoReply>[1];

test("handleZigAutoReply replies with the configured message link", async () => {
  const sent: unknown[] = [];
  const message = {
    guild: { id: "guild-1" },
    author: { bot: false, id: "user-1" },
    webhookId: null,
    system: false,
    content: "zig",
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: unknown) => {
        sent.push(payload);
      },
    },
  } as unknown as Message;
  const ctx = {
    config: {
      GUILD_ID: "guild-1",
      ZIG_MESSAGE_LINK: "https://discord.com/channels/111/222/333",
    },
    client: { user: { id: "bot-1" } },
  } as unknown as ZigAutoReplyDeps;

  const handled = await handleZigAutoReply(message, ctx);
  assert.equal(handled, true);
  assert.deepEqual(sent, [{
    content: "zig←うおｗ\nhttps://discord.com/channels/111/222/333",
    allowedMentions: { parse: [] },
  }]);
});
