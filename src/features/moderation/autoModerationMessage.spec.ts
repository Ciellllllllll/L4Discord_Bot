import assert from "node:assert/strict";
import { test } from "node:test";
import { handleAutoModerationMessage, stopAutoModerationTimers } from "./autoModerationMessage.js";

test("handleAutoModerationMessage suppresses mentions when forwarding to modlog", async () => {
  const modlogPayloads: unknown[] = [];
  const replyPayloads: unknown[] = [];

  const modlogChannel = {
    isTextBased: () => true,
    isDMBased: () => false,
    send: async (payload: unknown) => {
      modlogPayloads.push(payload);
      return null;
    },
  };

  const message = {
    guild: { id: "guild-1" },
    author: { bot: false, id: "user-1", tag: "user#0001", toString: () => "<@user-1>" },
    member: {
      moderatable: false,
      permissions: { has: () => false },
    },
    content: "@everyone <@&999> discord.gg/test-invite",
    delete: async () => undefined,
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: unknown) => {
        replyPayloads.push(payload);
        return null;
      },
    },
  };

  const ctx = {
    config: { GUILD_ID: "guild-1" },
    automodDb: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => ({
              guild_id: "guild-1",
              data: {
                enabled: true,
                linkBlock: false,
                inviteBlock: true,
                spamBlock: false,
                spamThreshold: 5,
                spamWindowSec: 10,
                timeoutSec: 0,
                modlogChannelId: "1234567890",
              },
              updated_at: "2026-01-01T00:00:00.000Z",
            }),
          }),
        }),
      }),
    },
    client: {
      channels: {
        cache: new Map([["1234567890", modlogChannel]]),
        fetch: async () => modlogChannel,
      },
    },
  };

  try {
    const handled = await handleAutoModerationMessage(message as never, ctx as never);
    assert.equal(handled, true);
    assert.equal(replyPayloads.length, 1);
    assert.equal(modlogPayloads.length, 1);
    assert.deepEqual(
      (modlogPayloads[0] as { allowedMentions?: unknown }).allowedMentions,
      { parse: [] },
    );
  } finally {
    stopAutoModerationTimers();
  }
});
