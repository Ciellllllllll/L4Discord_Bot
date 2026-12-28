import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionFlagsBits } from "discord.js";
import {
  handleEmojiGuardMessage,
  handleEmojiGuardReaction,
  messageContainsEmoji,
} from "./emojiGuard.js";

test("messageContainsEmoji does not flag non-allowlisted text-default symbols or FE0E-qualified allowlisted symbols", () => {
  for (const text of [
    "〰",
    "〽",
    "㊗",
    "㊙",
    "⌨",
    "♀",
    "♂",
    "♨",
    "©",
    "®",
    "™",
    "‼",
    "⁉",
    "↔",
    "↩",
    "↪",
    "ℹ",
    "★",
    "☆",
    "★5 レビュー",
    "1",
    "#",
    "*",
    "Copyright © 2026",
    "♥\uFE0E",
    "❤\uFE0E",
    "▶\uFE0E",
    "✉\uFE0E",
  ]) {
    assert.equal(messageContainsEmoji(text), false, `expected false for: ${text}`);
  }
});

test("messageContainsEmoji detects Emoji_Presentation, FE0F, allowlisted text-default, ZWJ, flag, keycap, skin-tone, unassigned Extended_Pictographic, and custom emojis", () => {
  for (const text of [
    "😀",
    "😀\uFE0E",
    "👍\uFE0E",
    "🔥",
    "👍🏽",
    // 明示的許可リスト（16文字すべて）
    "❤",
    "♥",
    "♠",
    "♣",
    "♦",
    "✔",
    "✌",
    "☺",
    "☀",
    "▶",
    "◀",
    "⬆",
    "⬇",
    "⬅",
    "➡",
    "✉",
    // U+FE0F 付きの Emoji
    "〰\uFE0F",
    "©\uFE0F",
    "‼️",
    "❤️",
    "♨\uFE0F",
    // ZWJ・国旗・キーキャップ
    "👨‍👩‍👧",
    "🇯🇵",
    "1️⃣",
    // Unicode 未割り当ての Extended_Pictographic 領域（将来の絵文字候補 U+1FAF9）
    "\u{1FAF9}",
    "<:custom:123456789012345678>",
    "<a:anim:123456789012345678>",
  ]) {
    assert.equal(messageContainsEmoji(text), true, `expected true for: ${text}`);
  }
});

function asEmojiFake<T>(value: object): T {
  return value as never;
}

function createEmojiGuardCtx(settings: {
  emoji_restricted_user_ids?: string[];
  auto_reply_excluded_channel_ids?: string[];
}) {
  return asEmojiFake<Parameters<typeof handleEmojiGuardMessage>[1]>({
    db: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => ({ data: settings }),
          }),
        }),
      }),
    },
  });
}

function createEmojiMessage(options: {
  guildId?: string | null;
  channelId?: string;
  authorId?: string;
  isBot?: boolean;
  content?: string;
  botCanManageMessages?: boolean;
  deleteError?: Error;
} = {}) {
  let deleteCalls = 0;
  const canManage = options.botCanManageMessages ?? true;
  const expectedChannelId = options.channelId ?? "channel-1";
  const message = asEmojiFake<Parameters<typeof handleEmojiGuardMessage>[0]>({
    guildId: options.guildId === undefined ? "guild-1" : options.guildId,
    channelId: expectedChannelId,
    author: {
      id: options.authorId ?? "restricted-user",
      bot: options.isBot ?? false,
    },
    content: options.content ?? "こんにちは 😀",
    guild: {
      members: {
        me: {
          permissionsIn: (channelId: string) => {
            assert.equal(channelId, expectedChannelId);
            return {
              has: (flag: bigint) => canManage && flag === PermissionFlagsBits.ManageMessages,
            };
          },
        },
      },
    },
    delete: async () => {
      deleteCalls += 1;
      if (options.deleteError) {
        throw options.deleteError;
      }
    },
  });
  return { message, getDeleteCalls: () => deleteCalls };
}

test("handleEmojiGuardMessage deletes emoji message from restricted user and returns true", async () => {
  const ctx = createEmojiGuardCtx({ emoji_restricted_user_ids: ["restricted-user"] });
  const { message, getDeleteCalls } = createEmojiMessage();

  const handled = await handleEmojiGuardMessage(message, ctx);

  assert.equal(handled, true);
  assert.equal(getDeleteCalls(), 1);
});

test("handleEmojiGuardMessage still returns true without throwing when message delete fails", async () => {
  const ctx = createEmojiGuardCtx({ emoji_restricted_user_ids: ["restricted-user"] });
  const { message, getDeleteCalls } = createEmojiMessage({
    deleteError: new Error("Missing Permissions"),
  });

  const handled = await handleEmojiGuardMessage(message, ctx);

  assert.equal(handled, true);
  assert.equal(getDeleteCalls(), 1);
});

test("handleEmojiGuardMessage does not delete non-target messages", async () => {
  const ctx = createEmojiGuardCtx({
    emoji_restricted_user_ids: ["restricted-user"],
    auto_reply_excluded_channel_ids: ["excluded-channel"],
  });

  const cases = [
    createEmojiMessage({ authorId: "normal-user" }),
    createEmojiMessage({ content: "絵文字を含まない通常投稿" }),
    createEmojiMessage({ channelId: "excluded-channel" }),
    createEmojiMessage({ isBot: true }),
    createEmojiMessage({ botCanManageMessages: false }),
    createEmojiMessage({ guildId: null }),
  ];

  for (const item of cases) {
    const handled = await handleEmojiGuardMessage(item.message, ctx);
    assert.equal(handled, false);
    assert.equal(item.getDeleteCalls(), 0);
  }
});

test("handleEmojiGuardReaction removes reaction for restricted user and ignores non-targets and missing permissions", async () => {
  const ctx = createEmojiGuardCtx({
    emoji_restricted_user_ids: ["restricted-user"],
    auto_reply_excluded_channel_ids: ["excluded-channel"],
  });

  const removedUsers: string[] = [];
  const makeReaction = (channelId: string, options: { removeError?: Error; botCanManageMessages?: boolean } = {}) => {
    const canManage = options.botCanManageMessages ?? true;
    return asEmojiFake<Parameters<typeof handleEmojiGuardReaction>[0]>({
      partial: false,
      message: {
        guildId: "guild-1",
        channelId,
        guild: {
          members: {
            me: {
              permissionsIn: (id: string) => {
                assert.equal(id, channelId);
                return {
                  has: (flag: bigint) => canManage && flag === PermissionFlagsBits.ManageMessages,
                };
              },
            },
          },
        },
      },
      users: {
        remove: async (userId: string) => {
          removedUsers.push(userId);
          if (options.removeError) {
            throw options.removeError;
          }
        },
      },
    });
  };
  const makeUser = (id: string, bot = false) =>
    asEmojiFake<Parameters<typeof handleEmojiGuardReaction>[1]>({ id, bot });

  await handleEmojiGuardReaction(makeReaction("channel-1"), makeUser("restricted-user"), ctx);
  assert.deepEqual(removedUsers, ["restricted-user"]);

  await assert.doesNotReject(() =>
    handleEmojiGuardReaction(
      makeReaction("channel-1", { removeError: new Error("Missing Permissions") }),
      makeUser("restricted-user"),
      ctx,
    ),
  );
  assert.deepEqual(removedUsers, ["restricted-user", "restricted-user"]);

  await handleEmojiGuardReaction(makeReaction("channel-1", { botCanManageMessages: false }), makeUser("restricted-user"), ctx);
  await handleEmojiGuardReaction(makeReaction("channel-1"), makeUser("normal-user"), ctx);
  await handleEmojiGuardReaction(makeReaction("excluded-channel"), makeUser("restricted-user"), ctx);
  await handleEmojiGuardReaction(makeReaction("channel-1"), makeUser("restricted-user", true), ctx);
  assert.equal(removedUsers.length, 2);
});
