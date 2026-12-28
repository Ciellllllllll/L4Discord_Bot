import assert from "node:assert/strict";
import { test } from "node:test";
import { canUseAi, markAiUse } from "./userCooldown.js";

test("canUseAi blocks until the cooldown passes", (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const userId = "cooldown-user-1";

  assert.equal(canUseAi(userId, 15_000), true);
  markAiUse(userId);
  now += 14_999;
  assert.equal(canUseAi(userId, 15_000), false);
  now += 1;
  assert.equal(canUseAi(userId, 15_000), true);
});

test("canUseAi ignores a record after its expiry", (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const userId = "cooldown-user-expired";
  markAiUse(userId);

  // 記録の保持期間（1時間）を過ぎると、待ち時間をどれだけ長く指定しても古い記録に止められない。
  now += 60 * 60 * 1000 + 1;
  assert.equal(canUseAi(userId, 24 * 60 * 60 * 1000), true);
});
