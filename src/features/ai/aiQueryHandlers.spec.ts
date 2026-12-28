import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags } from "discord.js";
import { handleAiHistoryClearButton } from "./aiQueryHandlers.js";
import { HISTORY_CLEAR_Q_PREFIX } from "./aiQueryService.js";

test("handleAiHistoryClearButton reads the guildId:ownerId customId and rejects a different user", async () => {
  const replies: Array<{ content?: string; flags?: unknown }> = [];
  const interaction = {
    customId: `${HISTORY_CLEAR_Q_PREFIX}111:222`,
    user: { id: "333" },
    guildId: "111",
    reply: async (payload: { content?: string; flags?: unknown }) => {
      replies.push(payload);
    },
  };

  const handled = await handleAiHistoryClearButton(interaction as never, {} as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, [{
    content: "この履歴は /q 実行ユーザーのみ削除できます。",
    flags: MessageFlags.Ephemeral,
  }]);
});

test("handleAiHistoryClearButton ignores customIds with another prefix", async () => {
  const replies: unknown[] = [];
  const interaction = {
    customId: "other:111:222",
    user: { id: "222" },
    guildId: "111",
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const handled = await handleAiHistoryClearButton(interaction as never, {} as never);

  assert.equal(handled, false);
  assert.equal(replies.length, 0);
});
