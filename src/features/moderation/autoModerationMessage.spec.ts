import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionFlagsBits } from "discord.js";
import { handleAutoModerationMessage, stopAutoModerationTimers } from "./autoModerationMessage.js";

type WarnCall = { fields: Record<string, unknown>; message: string };

function createViolationHarness(options: {
  deleteError?: unknown;
  timeoutError?: unknown;
  moderatable?: boolean;
  memberMissing?: boolean;
  timeoutSec?: number;
  noticeSendError?: unknown;
  modlogSendError?: unknown;
  authorId?: string;
  content?: string;
  inviteBlock?: boolean;
  spamBlock?: boolean;
  spamThreshold?: number;
  spamWindowSec?: number;
}) {
  const noticePayloads: string[] = [];
  const modlogPayloads: string[] = [];
  const warns: WarnCall[] = [];
  let timeoutCalls = 0;

  const modlogChannel = {
    isTextBased: () => true,
    isDMBased: () => false,
    send: async (payload: { content?: string }) => {
      if (options.modlogSendError) {
        throw options.modlogSendError;
      }
      modlogPayloads.push(payload.content ?? "");
      return null;
    },
  };

  const authorId = options.authorId ?? "user-1";
  const message = {
    id: "message-1",
    guild: { id: "guild-1" },
    author: { bot: false, id: authorId, tag: "user#0001", toString: () => `<@${authorId}>` },
    member: options.memberMissing
      ? null
      : {
          moderatable: options.moderatable ?? true,
          permissions: { has: () => false },
          timeout: async () => {
            timeoutCalls += 1;
            if (options.timeoutError) {
              throw options.timeoutError;
            }
          },
        },
    content: options.content ?? "secret violation body discord.gg/test-invite",
    delete: async () => {
      if (options.deleteError) {
        throw options.deleteError;
      }
    },
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: { content?: string }) => {
        if (options.noticeSendError) {
          throw options.noticeSendError;
        }
        noticePayloads.push(payload.content ?? "");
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
                inviteBlock: options.inviteBlock ?? true,
                spamBlock: options.spamBlock ?? false,
                spamThreshold: options.spamThreshold ?? 5,
                spamWindowSec: options.spamWindowSec ?? 10,
                timeoutSec: options.timeoutSec ?? 600,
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
    log: {
      warn: (fields: Record<string, unknown>, message: string) => {
        warns.push({ fields, message });
      },
    },
  };

  return { message, ctx, noticePayloads, modlogPayloads, warns, getTimeoutCalls: () => timeoutCalls };
}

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
    log: {
      warn: () => undefined,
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

test("AutoMod records delete failure in notice and modlog and logs identifiers only", async () => {
  const deleteError = new Error("Missing Permissions");
  const harness = createViolationHarness({ deleteError, timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.warns.length, 1);
    assert.equal(harness.warns[0]!.fields.err, deleteError);
    assert.equal(harness.warns[0]!.fields.guildId, "guild-1");
    assert.equal(harness.warns[0]!.fields.userId, "user-1");
    assert.equal(harness.warns[0]!.fields.messageId, "message-1");
    assert.deepEqual(Object.keys(harness.warns[0]!.fields).sort(), ["err", "guildId", "messageId", "userId"]);
    assert.match(harness.noticePayloads[0]!, /自動削除に失敗/);
    assert.match(harness.modlogPayloads[0]!, /削除: 失敗/);
    assert.match(harness.modlogPayloads[0]!, /タイムアウト: 成功/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod records timeout failure in modlog and warns with identifiers", async () => {
  const timeoutError = new Error("Missing Permissions");
  const harness = createViolationHarness({ timeoutError, timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.warns.length, 1);
    assert.equal(harness.warns[0]!.fields.err, timeoutError);
    assert.equal(harness.warns[0]!.fields.guildId, "guild-1");
    assert.equal(harness.warns[0]!.fields.userId, "user-1");
    assert.equal(harness.warns[0]!.fields.messageId, "message-1");
    assert.doesNotMatch(harness.noticePayloads[0]!, /自動削除に失敗/);
    assert.match(harness.modlogPayloads[0]!, /削除: 成功/);
    assert.match(harness.modlogPayloads[0]!, /タイムアウト: 失敗/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod reports timeout as not executed when member is not moderatable", async () => {
  const harness = createViolationHarness({ moderatable: false, timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.getTimeoutCalls(), 0);
    assert.equal(harness.warns.length, 0);
    assert.match(harness.modlogPayloads[0]!, /削除: 成功/);
    assert.match(harness.modlogPayloads[0]!, /権限が足りず未実施/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod reports timeout as not executed when member information is missing", async () => {
  const harness = createViolationHarness({ memberMissing: true, timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.getTimeoutCalls(), 0);
    assert.equal(harness.warns.length, 0);
    assert.match(harness.modlogPayloads[0]!, /削除: 成功/);
    assert.match(harness.modlogPayloads[0]!, /メンバー情報が無く未実施/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod records successful delete and timeout without warnings", async () => {
  const harness = createViolationHarness({ timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.getTimeoutCalls(), 1);
    assert.equal(harness.warns.length, 0);
    assert.doesNotMatch(harness.noticePayloads[0]!, /自動削除に失敗/);
    assert.match(harness.modlogPayloads[0]!, /削除: 成功/);
    assert.match(harness.modlogPayloads[0]!, /タイムアウト: 成功/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod treats an already deleted message as not failed", async () => {
  const unknownMessageError = Object.assign(new Error("Unknown Message"), { code: 10008 });
  const harness = createViolationHarness({ deleteError: unknownMessageError, timeoutSec: 600 });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.warns.length, 0);
    assert.doesNotMatch(harness.noticePayloads[0]!, /自動削除に失敗/);
    assert.match(harness.modlogPayloads[0]!, /削除: 既に削除済み/);
    assert.match(harness.modlogPayloads[0]!, /タイムアウト: 成功/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod skips the spam count for edits and still counts normal posts", async () => {
  const deletes: string[] = [];
  const message = {
    id: "edit-1",
    guild: { id: "guild-edit-spam" },
    author: { bot: false, id: "user-edit-spam", tag: "user#0001", toString: () => "<@user>" },
    member: { moderatable: false, permissions: { has: () => false } },
    content: "hello",
    delete: async () => {
      deletes.push("deleted");
    },
    channel: { isTextBased: () => false, isDMBased: () => false },
  };
  const ctx = {
    config: { GUILD_ID: "guild-edit-spam" },
    automodDb: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => ({
              guild_id: "guild-edit-spam",
              data: {
                enabled: true,
                linkBlock: false,
                inviteBlock: false,
                spamBlock: true,
                spamThreshold: 1,
                spamWindowSec: 10,
                timeoutSec: 0,
                modlogChannelId: "",
              },
              updated_at: "2026-01-01T00:00:00.000Z",
            }),
          }),
        }),
      }),
    },
    client: { channels: { cache: new Map(), fetch: async () => null } },
    log: { warn: () => undefined },
  };

  const handledEdit = await handleAutoModerationMessage(message as never, ctx as never, { isEdit: true });
  assert.equal(handledEdit, false);
  assert.deepEqual(deletes, []);

  const handledPost = await handleAutoModerationMessage(message as never, ctx as never);
  assert.equal(handledPost, true);
  assert.deepEqual(deletes, ["deleted"]);
});

test("AutoMod warns when notice and modlog sends fail", async () => {
  const noticeError = new Error("Missing Access");
  const modlogError = new Error("Missing Access");
  const harness = createViolationHarness({ timeoutSec: 0, noticeSendError: noticeError, modlogSendError: modlogError });

  try {
    const handled = await handleAutoModerationMessage(harness.message as never, harness.ctx as never);

    assert.equal(handled, true);
    assert.equal(harness.warns.length, 2);
    assert.equal(harness.warns[0]!.fields.err, noticeError);
    assert.equal(harness.warns[0]!.fields.guildId, "guild-1");
    assert.equal(harness.warns[0]!.fields.userId, "user-1");
    assert.equal(harness.warns[0]!.fields.messageId, "message-1");
    assert.equal(harness.warns[1]!.fields.err, modlogError);
    assert.equal(harness.warns[1]!.fields.guildId, "guild-1");
    assert.equal(harness.warns[1]!.fields.userId, "user-1");
    assert.equal(harness.warns[1]!.fields.messageId, "message-1");
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod counts messages inside the spam window and resets after a violation", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const harness = createViolationHarness({
    authorId: "spam-user-1",
    content: "hello",
    inviteBlock: false,
    spamBlock: true,
    spamThreshold: 3,
    spamWindowSec: 10,
    timeoutSec: 0,
  });

  try {
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), false);
    now += 1_000;
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), false);
    now += 1_000;
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), true);
    // 違反後は回数をリセットし、直後の1件では違反にしない。
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), false);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod keeps a spam message exactly at the window boundary and drops older ones", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const boundary = createViolationHarness({
    authorId: "spam-user-boundary",
    content: "hello",
    inviteBlock: false,
    spamBlock: true,
    spamThreshold: 2,
    spamWindowSec: 10,
    timeoutSec: 0,
  });
  const outside = createViolationHarness({
    authorId: "spam-user-outside",
    content: "hello",
    inviteBlock: false,
    spamBlock: true,
    spamThreshold: 2,
    spamWindowSec: 10,
    timeoutSec: 0,
  });

  try {
    assert.equal(await handleAutoModerationMessage(boundary.message as never, boundary.ctx as never), false);
    assert.equal(await handleAutoModerationMessage(outside.message as never, outside.ctx as never), false);
    now += 10_000;
    assert.equal(await handleAutoModerationMessage(boundary.message as never, boundary.ctx as never), true);
    now += 1;
    assert.equal(await handleAutoModerationMessage(outside.message as never, outside.ctx as never), false);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod forgets spam records after their expiry", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const harness = createViolationHarness({
    authorId: "spam-user-expired",
    content: "hello",
    inviteBlock: false,
    spamBlock: true,
    spamThreshold: 2,
    // 記録の保持期間（24時間）より長い判定窓でも、期限切れの記録は数えない。
    spamWindowSec: 25 * 60 * 60,
    timeoutSec: 0,
  });

  try {
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), false);
    now += 24 * 60 * 60 * 1000 + 1;
    assert.equal(await handleAutoModerationMessage(harness.message as never, harness.ctx as never), false);
  } finally {
    stopAutoModerationTimers();
  }
});

function asAutomodFake<T>(value: object): T {
  return value as never;
}

test("AutoMod blocks external links with millisecond timeout and reason when linkBlock is enabled", async () => {
  let deleteCalls = 0;
  const timeoutCalls: Array<{ ms: number; reason: string }> = [];
  const noticePayloads: string[] = [];
  const modlogPayloads: string[] = [];

  const modlogChannel = {
    isTextBased: () => true,
    isDMBased: () => false,
    send: async (payload: { content?: string }) => {
      modlogPayloads.push(payload.content ?? "");
      return null;
    },
  };

  const message = asAutomodFake<Parameters<typeof handleAutoModerationMessage>[0]>({
    id: "link-msg-1",
    guild: { id: "guild-1" },
    author: { bot: false, id: "user-link", tag: "user#0001", toString: () => "<@user-link>" },
    member: {
      moderatable: true,
      permissions: { has: () => false },
      timeout: async (ms: number, reason: string) => {
        timeoutCalls.push({ ms, reason });
      },
    },
    content: "こちらを見てください https://example.com/path",
    delete: async () => {
      deleteCalls += 1;
    },
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: { content?: string }) => {
        noticePayloads.push(payload.content ?? "");
        return null;
      },
    },
  });

  const ctx = asAutomodFake<Parameters<typeof handleAutoModerationMessage>[1]>({
    config: { GUILD_ID: "guild-1" },
    automodDb: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => ({
              guild_id: "guild-1",
              data: {
                enabled: true,
                linkBlock: true,
                inviteBlock: false,
                spamBlock: false,
                spamThreshold: 5,
                spamWindowSec: 10,
                timeoutSec: 300,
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
        fetch: async (id: string) => (id === "1234567890" ? modlogChannel : null),
      },
    },
    log: { warn: () => undefined },
  });

  try {
    const handled = await handleAutoModerationMessage(message, ctx);

    assert.equal(handled, true);
    assert.equal(deleteCalls, 1);
    assert.deepEqual(timeoutCalls, [{ ms: 300_000, reason: "External link blocked by AutoMod" }]);
    assert.match(noticePayloads[0]!, /External link blocked by AutoMod/);
    assert.match(modlogPayloads[0]!, /External link blocked by AutoMod/);
    assert.match(modlogPayloads[0]!, /削除: 成功/);
    assert.match(modlogPayloads[0]!, /タイムアウト: 成功/);
  } finally {
    stopAutoModerationTimers();
  }
});

test("AutoMod ignores excluded authors, disabled settings, non-target guilds, and clean messages", async () => {
  const runCase = async (options: {
    guildId?: string | null;
    isBot?: boolean;
    hasManageMessages?: boolean;
    enabled?: boolean;
    content?: string;
  }) => {
    let deleteCalls = 0;
    const message = asAutomodFake<Parameters<typeof handleAutoModerationMessage>[0]>({
      id: "msg-clean",
      guild: options.guildId === null ? null : { id: options.guildId ?? "guild-1" },
      author: {
        bot: options.isBot ?? false,
        id: "user-clean",
        tag: "user#0001",
        toString: () => "<@user-clean>",
      },
      member: {
        moderatable: true,
        permissions: {
          has: (flag: bigint) => Boolean(options.hasManageMessages) && flag === PermissionFlagsBits.ManageMessages,
        },
        timeout: async () => undefined,
      },
      content: options.content ?? "discord.gg/test-invite https://example.com",
      delete: async () => {
        deleteCalls += 1;
      },
      channel: { isTextBased: () => true, isDMBased: () => false, send: async () => null },
    });
    const ctx = asAutomodFake<Parameters<typeof handleAutoModerationMessage>[1]>({
      config: { GUILD_ID: "guild-1" },
      automodDb: {
        selectFrom: () => ({
          selectAll: () => ({
            where: () => ({
              executeTakeFirst: async () => ({
                guild_id: "guild-1",
                data: {
                  enabled: options.enabled ?? true,
                  linkBlock: true,
                  inviteBlock: true,
                  spamBlock: false,
                  spamThreshold: 5,
                  spamWindowSec: 10,
                  timeoutSec: 600,
                  modlogChannelId: "",
                },
                updated_at: "2026-01-01T00:00:00.000Z",
              }),
            }),
          }),
        }),
      },
      client: { channels: { cache: new Map(), fetch: async () => null } },
      log: { warn: () => undefined },
    });
    const handled = await handleAutoModerationMessage(message, ctx);
    return { handled, deleteCalls };
  };

  assert.deepEqual(await runCase({ hasManageMessages: true }), { handled: false, deleteCalls: 0 });
  assert.deepEqual(await runCase({ isBot: true }), { handled: false, deleteCalls: 0 });
  assert.deepEqual(await runCase({ guildId: "other-guild" }), { handled: false, deleteCalls: 0 });
  assert.deepEqual(await runCase({ guildId: null }), { handled: false, deleteCalls: 0 });
  assert.deepEqual(await runCase({ enabled: false }), { handled: false, deleteCalls: 0 });
  assert.deepEqual(await runCase({ content: "普通の会話メッセージです" }), { handled: false, deleteCalls: 0 });
});
