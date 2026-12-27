import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleLolAdminAddCommand,
  handleLolAdminRemoveCommand,
  handleLolPrefixCommand,
} from "./lolWatcherCommands.js";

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

function makePrefixFixtures(options: {
  enabled?: boolean;
  isAdmin?: boolean;
  hasMember?: boolean;
  channelId?: string;
  sendable?: boolean;
  initialNotificationChannelId?: string | null;
} = {}) {
  const replies: unknown[] = [];
  const infoLogs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  let savedChannelId: string | null = options.initialNotificationChannelId ?? null;
  let dbQueryCount = 0;

  const member = options.hasMember === false
    ? null
    : {
      id: "user-1",
      guild: { ownerId: "guild-owner-1" },
      permissions: { has: () => options.isAdmin ?? true },
      roles: { cache: { has: () => false } },
    };

  const message = {
    author: { id: "user-1" },
    member,
    channelId: options.channelId ?? "channel-1",
    channel: {
      isSendable: () => options.sendable ?? true,
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const ctx = {
    config: {
      OWNER_ID: "owner-1",
      ADMIN_ROLE_ID: "admin-role-1",
      DEEPLOL_WATCHER_ENABLED: options.enabled ?? true,
    },
    log: {
      debug: () => undefined,
      info: (fields: Record<string, unknown>, msg: string) => {
        infoLogs.push({ fields, msg });
      },
      warn: () => undefined,
      error: () => undefined,
    },
    mainPgPool: {
      query: async (sql: string, params?: unknown[]) => {
        dbQueryCount += 1;
        if (sql.includes("SELECT key, value, updated_at FROM lol_watcher_status")) {
          if (savedChannelId === null) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [{ key: "notification_channel_id", value: savedChannelId, updated_at: "2026-01-01T00:00:00.000Z" }],
            rowCount: 1,
          };
        }
        if (sql.includes("INSERT INTO lol_watcher_status")) {
          savedChannelId = (params?.[1] as string | null) ?? null;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
  };

  return {
    message,
    ctx,
    replies,
    infoLogs,
    getSavedChannelId: () => savedChannelId,
    getDbQueryCount: () => dbQueryCount,
  };
}

test("handleLolPrefixCommand replies disabled message when watcher is disabled", async () => {
  const { message, ctx, replies, getDbQueryCount } = makePrefixFixtures({ enabled: false });

  const handled = await handleLolPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["lol watcher は無効です。"]);
  assert.equal(getDbQueryCount(), 0);
});

test("handleLolPrefixCommand denies non-admin caller without touching DB", async () => {
  const { message, ctx, replies, infoLogs, getDbQueryCount } = makePrefixFixtures({ isAdmin: false });

  const handled = await handleLolPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["このコマンドは管理者のみ使用できます。"]);
  assert.deepEqual(infoLogs, [
    { fields: { command: "lol", userId: "user-1", outcome: "not_admin" }, msg: "prefix command" },
  ]);
  assert.equal(getDbQueryCount(), 0);
});

test("handleLolPrefixCommand rejects non-sendable channel without touching DB", async () => {
  const { message, ctx, replies, getDbQueryCount } = makePrefixFixtures({ sendable: false });

  const handled = await handleLolPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["このチャンネルはLoL通知先に設定できません。"]);
  assert.equal(getDbQueryCount(), 0);
});

test("handleLolPrefixCommand sets notification channel when unset and updates when changed", async () => {
  const first = makePrefixFixtures({ channelId: "channel-1", initialNotificationChannelId: null });
  const firstHandled = await handleLolPrefixCommand(first.message as never, first.ctx as never);

  assert.equal(firstHandled, true);
  assert.equal(first.getSavedChannelId(), "channel-1");
  assert.deepEqual(first.replies, ["LoL通知先をこのチャンネルに設定しました。"]);
  assert.deepEqual(first.infoLogs, [
    { fields: { command: "lol", userId: "user-1", channelId: "channel-1" }, msg: "prefix command" },
  ]);

  const second = makePrefixFixtures({ channelId: "channel-2", initialNotificationChannelId: "channel-1" });
  const secondHandled = await handleLolPrefixCommand(second.message as never, second.ctx as never);

  assert.equal(secondHandled, true);
  assert.equal(second.getSavedChannelId(), "channel-2");
  assert.deepEqual(second.replies, ["LoL通知先を <#channel-1> からこのチャンネルに変更しました。"]);
  assert.deepEqual(second.infoLogs, [
    { fields: { command: "lol", userId: "user-1", channelId: "channel-2" }, msg: "prefix command" },
  ]);
});
