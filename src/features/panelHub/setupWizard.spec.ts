import assert from "node:assert/strict";
import { test } from "node:test";
import { handleSetupChannelSelect } from "./setupWizard.js";

function createFakeDb(seenSessionIds: string[]) {
  const builder = {
    selectAll: () => builder,
    where: (column: string, _operator: string, value: unknown) => {
      if (column === "id") {
        seenSessionIds.push(String(value));
      }
      return builder;
    },
    executeTakeFirst: async () => null,
  };
  return { selectFrom: () => builder };
}

test("handleSetupChannelSelect reads the session id from each existing customId prefix", async () => {
  for (const [prefix, sessionId] of [
    ["panels:chAdm:", "sid-admin"],
    ["panels:chVc:", "sid-vc"],
    ["panels:chMm:", "sid-modmail"],
  ] as const) {
    const seenSessionIds: string[] = [];
    const updates: unknown[] = [];
    const edits: Array<{ content?: string }> = [];
    const interaction = {
      customId: `${prefix}${sessionId}`,
      user: { id: "user-1" },
      values: ["channel-1"],
      update: async (payload: unknown) => {
        updates.push(payload);
      },
      editReply: async (payload: { content?: string }) => {
        edits.push(payload);
      },
    };

    const handled = await handleSetupChannelSelect(
      interaction as never,
      { db: createFakeDb(seenSessionIds) } as never,
    );

    assert.equal(handled, true);
    assert.equal(updates.length, 1);
    assert.deepEqual(seenSessionIds, [sessionId]);
    assert.equal(edits[0]?.content, "セッションが無効です。");
  }
});

test("handleSetupChannelSelect ignores customIds with another prefix", async () => {
  const updates: unknown[] = [];
  const interaction = {
    customId: "panels:unknown:sid-1",
    user: { id: "user-1" },
    values: [],
    update: async (payload: unknown) => {
      updates.push(payload);
    },
    editReply: async () => undefined,
  };

  const handled = await handleSetupChannelSelect(
    interaction as never,
    { db: createFakeDb([]) } as never,
  );

  assert.equal(handled, false);
  assert.equal(updates.length, 0);
});
