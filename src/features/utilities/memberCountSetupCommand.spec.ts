import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import { handleMemberCountSetup } from "./memberCountSetupCommand.js";

function makeSetupFixtures(options: {
  isAdmin?: boolean;
  hasMember?: boolean;
  hasManageChannels?: boolean;
  hasGuild?: boolean;
} = {}) {
  const replies: unknown[] = [];
  const deferReplies: unknown[] = [];
  const editReplies: unknown[] = [];
  const createdChannels: Array<Record<string, unknown>> = [];

  const guild = options.hasGuild === false
    ? null
    : {
      members: {
        me: {
          permissions: {
            has: (flag: bigint) =>
              flag === PermissionFlagsBits.ManageChannels && (options.hasManageChannels ?? true),
          },
        },
      },
      channels: {
        create: async (input: Record<string, unknown>) => {
          createdChannels.push(input);
          return {
            id: `created-${createdChannels.length}`,
            name: String(input.name),
          };
        },
      },
    };

  const interaction = {
    guild,
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
    deferReply: async (payload: unknown) => {
      deferReplies.push(payload);
    },
    editReply: async (payload: unknown) => {
      editReplies.push(payload);
    },
  };

  const member = options.hasMember === false
    ? null
    : {
      id: "user-1",
      guild: { ownerId: "guild-owner-1" },
      permissions: { has: () => options.isAdmin ?? true },
      roles: { cache: { has: () => false } },
    };

  const ctx = {
    config: {
      OWNER_ID: "owner-1",
      ADMIN_ROLE_ID: "admin-role-1",
    },
  };

  return {
    interaction,
    member,
    ctx,
    replies,
    deferReplies,
    editReplies,
    createdChannels,
  };
}

test("handleMemberCountSetup denies non-admin caller without creating channels", async () => {
  const { interaction, member, ctx, replies, deferReplies, createdChannels } = makeSetupFixtures({
    isAdmin: false,
  });

  await handleMemberCountSetup(interaction as never, ctx as never, member as never);

  assert.deepEqual(replies, [{ content: "権限がありません。", flags: MessageFlags.Ephemeral }]);
  assert.deepEqual(deferReplies, []);
  assert.deepEqual(createdChannels, []);
});

test("handleMemberCountSetup rejects when bot lacks ManageChannels permission", async () => {
  const { interaction, member, ctx, replies, deferReplies, createdChannels } = makeSetupFixtures({
    hasManageChannels: false,
  });

  await handleMemberCountSetup(interaction as never, ctx as never, member as never);

  assert.deepEqual(replies, [
    { content: "BOTにチャンネル管理権限が必要です。", flags: MessageFlags.Ephemeral },
  ]);
  assert.deepEqual(deferReplies, []);
  assert.deepEqual(createdChannels, []);
});

test("handleMemberCountSetup creates category and voice channel and edits reply", async () => {
  const { interaction, member, ctx, replies, deferReplies, editReplies, createdChannels } =
    makeSetupFixtures();

  await handleMemberCountSetup(interaction as never, ctx as never, member as never);

  assert.deepEqual(replies, []);
  assert.deepEqual(deferReplies, [{ flags: MessageFlags.Ephemeral }]);
  assert.deepEqual(createdChannels, [
    {
      name: "Member Count",
      type: ChannelType.GuildCategory,
      reason: "member_count_setup",
    },
    {
      name: "総メンバー数",
      type: ChannelType.GuildVoice,
      parent: "created-1",
      reason: "member_count_setup",
    },
  ]);
  assert.deepEqual(editReplies, ["カテゴリとボイスチャンネルを作成しました: Member Count"]);
});
