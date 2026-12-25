import assert from "node:assert/strict";
import test from "node:test";
import { TtlStore } from "./ttlStore.js";

test("TtlStore.has respects TTL and evicts expired entries", () => {
  let currentTime = 1_000;
  const store = new TtlStore<string>(500, () => currentTime);

  store.set("k1", "v1");
  assert.equal(store.has("k1"), true);

  currentTime = 1_500;
  assert.equal(store.has("k1"), true);

  currentTime = 1_501;
  assert.equal(store.has("k1"), false);
  assert.equal(store.get("k1"), null);
});

test("TtlStore.touch does not resurrect expired entries", () => {
  let currentTime = 1_000;
  const store = new TtlStore<string>(500, () => currentTime);

  store.set("k1", "v1");
  currentTime = 1_501;
  store.touch("k1");
  assert.equal(store.has("k1"), false);
});

function entriesOf(store: TtlStore<unknown>): Map<string, unknown> {
  return (store as unknown as { entries: Map<string, unknown> }).entries;
}

test("TtlStore.get returns null for expired key and deletes only that key", () => {
  let currentTime = 1_000;
  const store = new TtlStore<string>(500, () => currentTime);

  store.set("k1", "v1");
  store.set("k2", "v2");
  currentTime = 1_501;
  assert.equal(store.get("k1"), null);
  assert.equal(entriesOf(store).has("k1"), false);
  // 全件掃除はしないため、別の期限切れキーは k2 を取得したときに削除される。
  assert.equal(entriesOf(store).has("k2"), true);
  assert.equal(store.get("k2"), null);
  assert.equal(entriesOf(store).has("k2"), false);
});

test("TtlStore.set sweeps expired entries when active keys grow", () => {
  let currentTime = 1_000;
  const store = new TtlStore<string>(500, () => currentTime);

  for (let i = 0; i < 2_000; i += 1) {
    store.set(`old-${i}`, "old");
  }
  currentTime = 1_501;
  for (let i = 0; i < 500; i += 1) {
    store.set(`new-${i}`, "new");
  }

  const entries = entriesOf(store);
  assert.equal(entries.has("old-0"), false);
  assert.equal(entries.has("old-1999"), false);
  assert.equal(entries.has("new-499"), true);
  assert.ok(entries.size <= 500, `expired entries remain: ${entries.size}`);
});

test("TtlStore does not accumulate expired entries when entries expire between writes", () => {
  let currentTime = 1_000;
  const store = new TtlStore<number>(500, () => currentTime);

  for (let i = 0; i < 10_000; i += 1) {
    currentTime += 1_000;
    store.set(`key-${i}`, i);
  }

  assert.ok(entriesOf(store).size <= 256, `entries grew to ${entriesOf(store).size}`);
});

test("TtlStore.touch keeps expiry order so later sweeps remove other expired entries", () => {
  let currentTime = 1_000;
  const store = new TtlStore<string>(500, () => currentTime);

  store.set("k1", "v1");
  currentTime = 1_200;
  store.set("k2", "v2");
  currentTime = 1_300;
  store.touch("k1");
  currentTime = 1_750;
  store.set("k3", "v3");

  const entries = entriesOf(store);
  // k2 は期限切れだが、touch で末尾へ移した k1 より先に削除される必要がある。
  assert.equal(entries.has("k2"), false);
  assert.equal(entries.has("k1"), true);
  assert.equal(store.get("k1"), "v1");
});
