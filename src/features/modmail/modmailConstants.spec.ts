import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfig } from "../../core/config.js";
import { resolveModmailParentChannelId } from "./modmailConstants.js";

// Modmail の親チャンネルが MOD_LOG_CHANNEL_ID → MODMAIL_LOG_CHANNEL_ID → LOG_CHANNEL_ID → LOGGER_CHANNEL_ID の順で選ばれることを固定する。

function resolve(values: Partial<AppConfig>): string | undefined {
  return resolveModmailParentChannelId(values as AppConfig);
}

test("Modmail parent channel uses MOD_LOG_CHANNEL_ID before MODMAIL_LOG_CHANNEL_ID", () => {
  assert.equal(
    resolve({
      MOD_LOG_CHANNEL_ID: "111111111111111111",
      MODMAIL_LOG_CHANNEL_ID: "222222222222222222",
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
    }),
    "111111111111111111",
  );
});

test("Modmail parent channel keeps MODMAIL_LOG_CHANNEL_ID before LOG_CHANNEL_ID", () => {
  assert.equal(
    resolve({
      MODMAIL_LOG_CHANNEL_ID: "222222222222222222",
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
    }),
    "222222222222222222",
  );
});

test("Modmail parent channel uses the shared fallback order after MODMAIL_LOG_CHANNEL_ID", () => {
  assert.equal(
    resolve({
      LOG_CHANNEL_ID: "333333333333333333",
      LOGGER_CHANNEL_ID: "444444444444444444",
    }),
    "333333333333333333",
  );
  assert.equal(resolve({ LOGGER_CHANNEL_ID: "444444444444444444" }), "444444444444444444");
});

test("Modmail parent channel skips empty and non-numeric values", () => {
  assert.equal(
    resolve({
      MOD_LOG_CHANNEL_ID: "not-a-channel",
      MODMAIL_LOG_CHANNEL_ID: "",
      LOG_CHANNEL_ID: "333333333333333333",
    }),
    "333333333333333333",
  );
  assert.equal(resolve({ MOD_LOG_CHANNEL_ID: "", MODMAIL_LOG_CHANNEL_ID: "abc" }), undefined);
});
