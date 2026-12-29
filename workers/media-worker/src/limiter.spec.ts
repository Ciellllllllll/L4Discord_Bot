import assert from "node:assert/strict";
import test from "node:test";
import { Limiter, LimiterAbortError, WorkerBusyError } from "./limiter.js";

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

test("limits the number of concurrently running tasks", async () => {
  const limiter = new Limiter({ maxConcurrent: 2, maxQueue: 4 });
  const gates = Array.from({ length: 4 }, () => createDeferred());
  const started: number[] = [];
  let active = 0;
  let peak = 0;

  const runs = gates.map((gate, index) => limiter.run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    started.push(index);
    await gate.promise;
    active -= 1;
  }));

  await flush();
  assert.deepEqual(started, [0, 1]);

  gates[0]!.resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2]);

  gates[1]!.resolve();
  gates[2]!.resolve();
  gates[3]!.resolve();
  await Promise.all(runs);
  assert.equal(peak, 2);
});

test("rejects immediately when the queue is full", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueue: 1 });
  const gate = createDeferred();
  const first = limiter.run(() => gate.promise);
  const second = limiter.run(async () => "queued");

  await assert.rejects(limiter.run(async () => "overflow"), WorkerBusyError);

  gate.resolve();
  await first;
  assert.equal(await second, "queued");
});

test("removes an aborted waiter from the queue without leaking the slot", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueue: 1 });
  const gate = createDeferred();
  const first = limiter.run(() => gate.promise);
  const controller = new AbortController();
  const cancelled = limiter.run(async () => "cancelled", controller.signal);

  controller.abort();
  await assert.rejects(cancelled, LimiterAbortError);

  const queuedGate = createDeferred();
  let thirdStarted = false;
  const third = limiter.run(async () => {
    thirdStarted = true;
    await queuedGate.promise;
    return "third";
  });
  await flush();
  assert.equal(thirdStarted, false);

  gate.resolve();
  await first;
  queuedGate.resolve();
  assert.equal(await third, "third");
});

test("rejects an already aborted signal before acquiring a slot", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueue: 1 });
  await assert.rejects(limiter.run(async () => "never", AbortSignal.abort()), LimiterAbortError);
  assert.equal(await limiter.run(async () => "ok"), "ok");
});

test("does not release a slot twice", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueue: 0 });
  const release = await limiter.acquire();
  release();
  release();
  const held = await limiter.acquire();
  await assert.rejects(limiter.acquire(), WorkerBusyError);
  held();
});
