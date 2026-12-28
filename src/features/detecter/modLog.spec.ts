import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfig } from "../../core/config.js";
import { resolveModLogChannelId } from "./modLog.js";

// Detecter のログ送信先が共通の代替順に従い、DETECTER_FALLBACK_CHANNEL_ID を最後に見ることを固定する。

function resolve(values: Partial<AppConfig>): string {
  return resolveModLogChannelId(values as AppConfig);
}

test("Detecter log channel uses MOD_LOG_CHANNEL_ID first", () => {
  assert.equal(
    resolve({
      MOD_LOG_CHANNEL_ID: "111111111111111111",
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
      DETECTER_FALLBACK_CHANNEL_ID: "444444444444444444",
    }),
    "111111111111111111",
  );
});

test("Detecter log channel uses LOG_CHANNEL_ID before LOGGER_CHANNEL_ID when MOD_LOG_CHANNEL_ID is unset", () => {
  assert.equal(
    resolve({
      LOG_CHANNEL_ID: "222222222222222222",
      LOGGER_CHANNEL_ID: "333333333333333333",
      DETECTER_FALLBACK_CHANNEL_ID: "444444444444444444",
    }),
    "222222222222222222",
  );
});

test("Detecter log channel uses DETECTER_FALLBACK_CHANNEL_ID only after the shared candidates", () => {
  assert.equal(
    resolve({
      LOGGER_CHANNEL_ID: "333333333333333333",
      DETECTER_FALLBACK_CHANNEL_ID: "444444444444444444",
    }),
    "333333333333333333",
  );
  assert.equal(
    resolve({ LOGGER_CHANNEL_ID: "not-a-channel", DETECTER_FALLBACK_CHANNEL_ID: "444444444444444444" }),
    "444444444444444444",
  );
  assert.equal(resolve({}), "");
});
