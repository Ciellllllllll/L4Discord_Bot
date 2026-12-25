import assert from "node:assert/strict";
import { test } from "node:test";
import { handleLolAdminAddCommand, handleLolAdminRemoveCommand } from "./lolWatcherCommands.js";

function makeCommandFixtures() {
  const replies: unknown[] = [];
  let dbQueryCount = 0;

  const interaction = {
    options: {
      getString: () => "Faker#KR1",
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const ctx = {
    config: {
      OWNER_ID: "owner-1",
      ADMIN_ROLE_ID: "admin-role-1",
      DEEPLOL_WATCHER_ENABLED: true,
    },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    mainPgPool: {
      query: async () => {
        dbQueryCount += 1;
        return { rows: [], rowCount: 0 };
      },
    },
  };

  const nonAdminMember = {
    id: "user-1",
    guild: { ownerId: "guild-owner-1" },
    permissions: { has: () => false },
    roles: { cache: { has: () => false } },
  };

  return {
    interaction,
    ctx,
    nonAdminMember,
    replies,
    getDbQueryCount: () => dbQueryCount,
  };
}

test("handleLolAdminAddCommand stops without touching DB when caller is not admin", async () => {
  const { interaction, ctx, nonAdminMember, replies, getDbQueryCount } = makeCommandFixtures();

  await handleLolAdminAddCommand(interaction as never, ctx as never, nonAdminMember as never);

  assert.equal(replies.length, 1);
  assert.match(JSON.stringify(replies[0]), /権限がありません/);
  assert.equal(getDbQueryCount(), 0);
});

test("handleLolAdminRemoveCommand stops without touching DB when caller is not admin", async () => {
  const { interaction, ctx, nonAdminMember, replies, getDbQueryCount } = makeCommandFixtures();

  await handleLolAdminRemoveCommand(interaction as never, ctx as never, nonAdminMember as never);

  assert.equal(replies.length, 1);
  assert.match(JSON.stringify(replies[0]), /権限がありません/);
  assert.equal(getDbQueryCount(), 0);
});
