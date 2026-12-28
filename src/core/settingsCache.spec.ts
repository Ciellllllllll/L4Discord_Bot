import assert from "node:assert/strict";
import { test } from "node:test";
import { SettingsCache } from "./settingsCache.js";

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test("SettingsCache caches repeated reads and returns the same reference", async () => {
  const cache = new SettingsCache<{ value: number }, object>(30_000);
  const db = {};
  let loadCount = 0;

  const first = await cache.get(db, "key", async () => {
    loadCount += 1;
    return { value: loadCount };
  });
  const second = await cache.get(db, "key", async () => {
    loadCount += 1;
    return { value: loadCount };
  });

  assert.equal(loadCount, 1);
  assert.equal(first, second);
  assert.deepEqual(second, { value: 1 });
});

test("SettingsCache shares one in-flight load across concurrent calls", async () => {
  const cache = new SettingsCache<{ value: number }, object>(30_000);
  const db = {};
  const deferred = createDeferred<{ value: number }>();
  let loadCount = 0;
  const load = () => {
    loadCount += 1;
    return deferred.promise;
  };

  const pending = Array.from({ length: 6 }, () => cache.get(db, "key", load));
  await flushEventLoop();
  assert.equal(loadCount, 1);

  deferred.resolve({ value: 42 });
  const results = await Promise.all(pending);

  assert.equal(loadCount, 1);
  for (const result of results) {
    assert.equal(result, results[0]);
    assert.deepEqual(result, { value: 42 });
  }
});

test("SettingsCache invalidates cached values immediately", async () => {
  const cache = new SettingsCache<{ value: number }, object>(30_000);
  const db = {};
  let loadCount = 0;
  const load = async () => {
    loadCount += 1;
    return { value: loadCount };
  };

  const before = await cache.get(db, "key", load);
  cache.invalidate(db, "key");
  const after = await cache.get(db, "key", load);

  assert.equal(before.value, 1);
  assert.equal(after.value, 2);
  assert.equal(loadCount, 2);
});

test("SettingsCache does not cache a result invalidated while it was loading", async () => {
  const cache = new SettingsCache<{ value: string }, object>(30_000);
  const db = {};
  const deferred = createDeferred<{ value: string }>();
  let loadCount = 0;

  const pendingRead = cache.get(db, "key", () => {
    loadCount += 1;
    return deferred.promise;
  });
  await flushEventLoop();
  assert.equal(loadCount, 1);

  cache.invalidate(db, "key");
  deferred.resolve({ value: "stale" });

  const staleResult = await pendingRead;
  assert.equal(staleResult.value, "stale");

  const freshResult = await cache.get(db, "key", async () => {
    loadCount += 1;
    return { value: "fresh" };
  });

  assert.equal(freshResult.value, "fresh");
  assert.equal(loadCount, 2);
});

test("SettingsCache does not cache a failed load and retries on the next call", async () => {
  const cache = new SettingsCache<{ value: number }, object>(30_000);
  const db = {};
  let loadCount = 0;

  await assert.rejects(
    cache.get(db, "key", async () => {
      loadCount += 1;
      throw new Error("database down");
    }),
    /database down/,
  );
  const result = await cache.get(db, "key", async () => {
    loadCount += 1;
    return { value: 7 };
  });

  assert.deepEqual(result, { value: 7 });
  assert.equal(loadCount, 2);
});

test("SettingsCache refetches after the TTL expires", async () => {
  const cache = new SettingsCache<{ value: number }, object>(1_000);
  const db = {};
  let currentTime = 5_000;
  const now = () => currentTime;
  let loadCount = 0;
  const load = async () => {
    loadCount += 1;
    return { value: loadCount };
  };

  const first = await cache.get(db, "key", load, now);
  assert.equal(first.value, 1);

  currentTime += 999;
  const stillCached = await cache.get(db, "key", load, now);
  assert.equal(stillCached.value, 1);
  assert.equal(loadCount, 1);

  currentTime += 1;
  const refreshed = await cache.get(db, "key", load, now);
  assert.equal(refreshed.value, 2);
  assert.equal(loadCount, 2);
});

test("SettingsCache keeps entries separate per database instance and key", async () => {
  const cache = new SettingsCache<{ value: string }, object>(30_000);
  const firstDb = {};
  const secondDb = {};
  let loadCount = 0;
  const loadFor = (value: string) => async () => {
    loadCount += 1;
    return { value };
  };

  const first = await cache.get(firstDb, "guild", loadFor("first-a"));
  const second = await cache.get(secondDb, "guild", loadFor("second-a"));
  const otherKey = await cache.get(firstDb, "other", loadFor("first-b"));
  const firstAgain = await cache.get(firstDb, "guild", loadFor("unused"));

  assert.equal(first.value, "first-a");
  assert.equal(second.value, "second-a");
  assert.equal(otherKey.value, "first-b");
  assert.equal(firstAgain, first);
  assert.equal(loadCount, 3);
});

test("SettingsCache returns deeply frozen values", async () => {
  const cache = new SettingsCache<{ nested: { items: string[] } }, object>(30_000);
  const db = {};

  const result = await cache.get(db, "key", async () => ({
    nested: { items: ["value"] },
  }));

  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.nested), true);
  assert.equal(Object.isFrozen(result.nested.items), true);
  assert.throws(() => {
    result.nested.items.push("changed");
  }, TypeError);
  assert.deepEqual(result.nested.items, ["value"]);
});

test("SettingsCache invalidate is a no-op when nothing is cached", async () => {
  const cache = new SettingsCache<{ value: number }, object>(30_000);
  const db = {};

  cache.invalidate(db, "key");
  const result = await cache.get(db, "key", async () => ({ value: 3 }));

  assert.deepEqual(result, { value: 3 });
});
