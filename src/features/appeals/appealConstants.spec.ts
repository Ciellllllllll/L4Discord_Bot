import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfig } from "../../core/config.js";
import { resolveAppealReviewChannelId } from "./appealConstants.js";

// 異議申し立ての審査チャンネルが APPEAL_REVIEW_CHANNEL_ID → 共通の代替順 → MODMAIL_LOG_CHANNEL_ID の順で選ばれることを固定する。

function resolve(values: Partial<AppConfig>): string | undefined {
  return resolveAppealReviewChannelId(values as AppConfig);
}

test("appeal review channel uses APPEAL_REVIEW_CHANNEL_ID first", () => {
  assert.equal(
    resolve({
      APPEAL_REVIEW_CHANNEL_ID: "111111111111111111",
      MOD_LOG_CHANNEL_ID: "222222222222222222",
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
      MODMAIL_LOG_CHANNEL_ID: "555555555555555555",
    }),
    "111111111111111111",
  );
});

test("appeal review channel uses the shared fallback order when APPEAL_REVIEW_CHANNEL_ID is unset", () => {
  assert.equal(
    resolve({
      MOD_LOG_CHANNEL_ID: "222222222222222222",
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
      MODMAIL_LOG_CHANNEL_ID: "555555555555555555",
    }),
    "222222222222222222",
  );
  assert.equal(
    resolve({
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
      MODMAIL_LOG_CHANNEL_ID: "555555555555555555",
    }),
    "333333333333333333",
  );
  assert.equal(
    resolve({
      LOGGER_CHANNEL_ID: "444444444444444444",
      MODMAIL_LOG_CHANNEL_ID: "555555555555555555",
    }),
    "444444444444444444",
  );
});

test("appeal review channel uses MODMAIL_LOG_CHANNEL_ID last and skips empty or non-numeric values", () => {
  assert.equal(
    resolve({
      APPEAL_REVIEW_CHANNEL_ID: "abc",
      MOD_LOG_CHANNEL_ID: "",
      LOG_CHANNEL_ID: "not-a-channel",
      LOGGER_CHANNEL_ID: "   ",
      MODMAIL_LOG_CHANNEL_ID: "555555555555555555",
    }),
    "555555555555555555",
  );
  assert.equal(resolve({ APPEAL_REVIEW_CHANNEL_ID: "", MODMAIL_LOG_CHANNEL_ID: "abc" }), undefined);
});
