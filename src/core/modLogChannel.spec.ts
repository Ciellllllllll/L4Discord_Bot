import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveModLogChannelId } from "./modLogChannel.js";

// 共通の代替順（MOD_LOG_CHANNEL_ID → LOG_CHANNEL_ID → LOGGER_CHANNEL_ID）と、空文字・数字以外の値の扱いを固定する。

test("resolveModLogChannelId uses MOD_LOG_CHANNEL_ID before LOG_CHANNEL_ID and LOGGER_CHANNEL_ID", () => {
  assert.equal(
    resolveModLogChannelId({
      MOD_LOG_CHANNEL_ID: "111111111111111111",
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
    }),
    "111111111111111111",
  );
});

test("resolveModLogChannelId uses LOG_CHANNEL_ID before LOGGER_CHANNEL_ID", () => {
  assert.equal(
    resolveModLogChannelId({
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
    }),
    "222222222222222222",
  );
  assert.equal(
    resolveModLogChannelId({ LOGGER_CHANNEL_ID: "333333333333333333" }),
    "333333333333333333",
  );
});

test("resolveModLogChannelId skips empty and non-numeric values and continues to the next candidate", () => {
  assert.equal(
    resolveModLogChannelId({
      MOD_LOG_CHANNEL_ID: "",
      LOG_CHANNEL_ID: "not-a-channel",
      LOGGER_CHANNEL_ID: "333333333333333333",
    }),
    "333333333333333333",
  );
  assert.equal(
    resolveModLogChannelId({ MOD_LOG_CHANNEL_ID: "  ", LOG_CHANNEL_ID: "", LOGGER_CHANNEL_ID: "abc" }),
    "",
  );
});

test("resolveModLogChannelId returns the trimmed numeric value", () => {
  assert.equal(
    resolveModLogChannelId({ MOD_LOG_CHANNEL_ID: " 111111111111111111 " }),
    "111111111111111111",
  );
});
