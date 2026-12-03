import assert from "node:assert/strict";
import { test } from "node:test";
import { httpError, mapWithLimit, PermanentError, withRetry } from "./deepseekRequest.mjs";

test("retries temporary failures and stops at the limit", async () => {
  let calls = 0;
  assert.equal(await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw httpError("API", 429, "");
    return "ok";
  }, { delays: [0, 0] }), "ok");
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw httpError("API", 503, ""); }, { delays: [0] }), /503/);
  assert.equal(calls, 2);
});

test("does not retry permanent failures or after the deadline", async () => {
  let calls = 0;
  const fail = (error) => async () => { calls += 1; throw error; };
  await assert.rejects(withRetry(fail(httpError("API", 401, "")), { delays: [0] }), PermanentError);
  await assert.rejects(withRetry(fail(new Error("x")), { delays: [0], signal: AbortSignal.abort() }), /x/);
  assert.equal(calls, 2);
  assert.ok(httpError("API", 403, "Forbidden") instanceof PermanentError);
  assert.ok(!(httpError("API", 403, "API rate limit exceeded") instanceof PermanentError));
});

test("limits concurrency and keeps the order", async () => {
  let running = 0;
  let peak = 0;
  const results = await mapWithLimit([1, 2, 3, 4, 5], 2, async (value) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapWithLimit([], 2, async () => 1), []);
});
