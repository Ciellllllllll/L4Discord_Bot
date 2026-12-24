import assert from "node:assert/strict";
import test from "node:test";
import {
  PermissionFlagsBits,
  PermissionsBitField,
  type ChatInputCommandInteraction,
  type GuildMember,
} from "discord.js";
import {
  handleModelTrackerCommand,
  missingNotificationPermissions,
} from "./modelTrackerCommands.js";

test("notification channel requires the bot to view, send and read message history", () => {
  const viewOnly = new PermissionsBitField([PermissionFlagsBits.ViewChannel]);
  assert.deepEqual(
    missingNotificationPermissions(viewOnly, false),
    ["メッセージを送信", "メッセージ履歴を読む"],
  );

  // 送信できても、履歴を読めなければ、正式公開の通知を返信で送れない
  const canSend = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
  ]);
  assert.deepEqual(missingNotificationPermissions(canSend, false), ["メッセージ履歴を読む"]);

  const canReply = canSend.add(PermissionFlagsBits.ReadMessageHistory);
  assert.deepEqual(missingNotificationPermissions(canReply, false), []);
});

test("thread notification channel requires sending messages in threads", () => {
  // 通常のメッセージ送信権限だけでは、スレッドに投稿できない
  const channelOnly = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
  ]);
  assert.deepEqual(missingNotificationPermissions(channelOnly, true), ["スレッドでメッセージを送信"]);
});

/** /model_tracker role を実行し、返信の文章を返す。DB への保存は、常に成功させる。 */
async function runRoleCommand(
  role: { id: string; mentionable: boolean } | null,
  botPermissions: bigint[],
): Promise<string> {
  let content = "";
  const interaction = {
    guildId: "guild",
    appPermissions: new PermissionsBitField(botPermissions),
    options: {
      getSubcommand: () => "role",
      getString: () => "openai",
      getRole: () => role,
    },
    reply: async (payload: { content: string }) => {
      content = payload.content;
    },
  } as unknown as ChatInputCommandInteraction;
  const ctx = {
    config: { OWNER_ID: "owner" },
    mainPgPool: { query: async () => ({ rows: [], rowCount: 1 }) },
  } as unknown as Parameters<typeof handleModelTrackerCommand>[1];
  await handleModelTrackerCommand(interaction, ctx, { id: "owner" } as GuildMember);
  return content;
}

test("setting a role warns only when the bot cannot mention it", async () => {
  const locked = { id: "role", mentionable: false };
  const warning = /通知が鳴らない可能性/;
  const content = await runRoleCommand(locked, [PermissionFlagsBits.SendMessages]);
  assert.match(content, /<@&role> をメンションします/);
  assert.match(content, warning);

  // ロールの設定か Bot の権限のどちらかがあれば届く。解除するときも注意は要らない
  const mentionable = { id: "role", mentionable: true };
  assert.doesNotMatch(await runRoleCommand(mentionable, []), warning);
  assert.doesNotMatch(await runRoleCommand(locked, [PermissionFlagsBits.MentionEveryone]), warning);
  assert.doesNotMatch(await runRoleCommand(null, []), warning);
});
