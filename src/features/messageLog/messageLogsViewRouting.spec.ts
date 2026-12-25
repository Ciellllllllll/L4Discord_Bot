import assert from "node:assert/strict";
import test from "node:test";
import type { ButtonInteraction } from "discord.js";
import { TtlStore } from "../../core/ttlStore.js";
import { MESSAGE_LOG_LIST_PREFIX } from "./messageLogRenderer.js";
import { routeMessageLogButton } from "./messageLogsView.js";

test("routeMessageLogButton does not sweep sessions for unrelated button customIds", async () => {
  const originalSweep = TtlStore.prototype.sweep;
  let sweepCount = 0;
  TtlStore.prototype.sweep = function patchedSweep(this: TtlStore<unknown>): void {
    sweepCount += 1;
    originalSweep.call(this);
  };
  try {
    // 無関係なボタンではセッションの全件掃除を呼ばない。
    const unrelated = { customId: "other:feature:button" } as unknown as ButtonInteraction;
    assert.equal(await routeMessageLogButton(unrelated, {} as never), false);
    assert.equal(sweepCount, 0);

    // メッセージログ用の customId に一致した後なら掃除を呼ぶ。
    const malformedList = { customId: `${MESSAGE_LOG_LIST_PREFIX}short` } as unknown as ButtonInteraction;
    assert.equal(await routeMessageLogButton(malformedList, {} as never), false);
    assert.equal(sweepCount, 1);
  } finally {
    TtlStore.prototype.sweep = originalSweep;
  }
});
