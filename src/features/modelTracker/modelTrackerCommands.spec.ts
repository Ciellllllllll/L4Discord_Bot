import assert from "node:assert/strict";
import test from "node:test";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { missingNotificationPermissions } from "./modelTrackerCommands.js";

test("notification channel requires the bot to view and send messages", () => {
  const viewOnly = new PermissionsBitField([PermissionFlagsBits.ViewChannel]);
  assert.deepEqual(missingNotificationPermissions(viewOnly, false), ["メッセージを送信"]);

  const canSend = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
  ]);
  assert.deepEqual(missingNotificationPermissions(canSend, false), []);
});

test("thread notification channel requires sending messages in threads", () => {
  // 通常のメッセージ送信権限だけでは、スレッドに投稿できない
  const channelOnly = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
  ]);
  assert.deepEqual(missingNotificationPermissions(channelOnly, true), ["スレッドでメッセージを送信"]);
});
