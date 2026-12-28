import assert from "node:assert/strict";
import { test } from "node:test";
import { handleAutoModRaidButton, handleAutoModStringSelect } from "./autoModerationHandlers.js";

test("handleAutoModStringSelect reads the guildId from the existing customId", async () => {
  const replies: Array<{ content?: string }> = [];
  const interaction = {
    customId: "automod_select:guild-1",
    guild: { id: "guild-2" },
    memberPermissions: { has: () => true },
    values: [],
    reply: async (payload: { content?: string }) => {
      replies.push(payload);
    },
  };

  const handled = await handleAutoModStringSelect(interaction as never, {} as never);

  assert.equal(handled, true);
  assert.equal(replies[0]?.content, "サーバーが一致しません。");
});

test("handleAutoModStringSelect ignores customIds with another prefix", async () => {
  const interaction = {
    customId: "other_select:guild-1",
    guild: { id: "guild-1" },
    memberPermissions: { has: () => true },
    values: [],
    reply: async () => undefined,
  };

  const handled = await handleAutoModStringSelect(interaction as never, {} as never);

  assert.equal(handled, false);
});

test("handleAutoModRaidButton reads guild ids from the existing cancel and confirm customIds", async () => {
  for (const customId of ["automod_raid_cancel:guild-2", "automod_raid_confirm:guild-2:1"]) {
    const replies: Array<{ content?: string }> = [];
    const interaction = {
      customId,
      guild: { id: "guild-1" },
      memberPermissions: { has: () => true },
      reply: async (payload: { content?: string }) => {
        replies.push(payload);
      },
    };

    const handled = await handleAutoModRaidButton(interaction as never, {} as never);

    assert.equal(handled, true);
    assert.equal(replies[0]?.content, "サーバーが一致しません。");
  }
});

test("handleAutoModRaidButton ignores customIds with another prefix", async () => {
  const handled = await handleAutoModRaidButton({
    customId: "other_raid:guild-1",
  } as never, {} as never);

  assert.equal(handled, false);
});
