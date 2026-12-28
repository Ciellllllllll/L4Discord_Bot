import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfig } from "../core/config.js";
import { resolveAppealReviewChannelId } from "../features/appeals/appealConstants.js";
import { resolveModLogChannelId } from "../features/detecter/modLog.js";
import { getDefaultAutoModSettings } from "../features/moderation/autoModerationSettings.js";
import { resolveModmailParentChannelId } from "../features/modmail/modmailConstants.js";

// MOD_LOG_CHANNEL_ID が設定済みなら、共通の代替順を使う機能はどれも同じチャンネルを選ぶ。

test("all moderation log destinations use MOD_LOG_CHANNEL_ID when it is configured", () => {
  const config = {
    MOD_LOG_CHANNEL_ID: "111111111111111111",
    LOG_CHANNEL_ID: "222222222222222222",
    LOGGER_CHANNEL_ID: "333333333333333333",
  } as AppConfig;

  const destinations = [
    getDefaultAutoModSettings({ config }).modlogChannelId,
    resolveModLogChannelId(config),
    resolveModmailParentChannelId(config),
    resolveAppealReviewChannelId(config),
  ];

  assert.deepEqual(destinations, [
    "111111111111111111",
    "111111111111111111",
    "111111111111111111",
    "111111111111111111",
  ]);
});
