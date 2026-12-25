import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UserPromptStore } from "./userPromptStore.js";

type PromptFixture = {
  rootDir: string;
  basePromptPath: string;
  userPromptDir: string;
  userPromptPath: string;
};

function createFixture(): PromptFixture {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-prompt-store-spec-"));
  const basePromptPath = path.join(rootDir, "basePrompt.txt");
  const userPromptDir = path.join(rootDir, "prompts");
  fs.mkdirSync(userPromptDir, { recursive: true });
  fs.writeFileSync(basePromptPath, "base prompt", "utf8");
  const userPromptPath = path.join(userPromptDir, "1001_prompt.txt");
  fs.writeFileSync(userPromptPath, "user prompt", "utf8");
  return { rootDir, basePromptPath, userPromptDir, userPromptPath };
}

function createStore(fixture: PromptFixture): UserPromptStore {
  return new UserPromptStore({
    basePromptPath: fixture.basePromptPath,
    userPromptDir: fixture.userPromptDir,
  });
}

function trackReadFileSync(): { count: () => number; restore: () => void } {
  const originalReadFileSync = fs.readFileSync;
  let readCount = 0;

  // モジュールが参照する node:fs の readFileSync を数えるため、組み込みの公開値を同期する
  fs.readFileSync = ((...args: unknown[]) => {
    readCount += 1;
    return (originalReadFileSync as (...readArgs: unknown[]) => unknown)(...args);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();

  return {
    count: () => readCount,
    restore: () => {
      fs.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
    },
  };
}

void test("repeated reads reuse cached base and user prompts without readFileSync", () => {
  const fixture = createFixture();
  const tracker = trackReadFileSync();
  try {
    const store = createStore(fixture);

    // 初回だけファイルを読み、2 回目以降はメタデータ確認だけで済むことを確かめる
    assert.equal(store.load("1001", "alice"), "user prompt");
    assert.equal(store.refreshBasePrompt().resolved, "base prompt");
    assert.ok(store.updatedAt("1001", "alice") instanceof Date);
    const readsAfterWarmup = tracker.count();

    for (let i = 0; i < 5; i++) {
      assert.ok(store.updatedAt("1001", "alice") instanceof Date);
      assert.equal(store.refreshBasePrompt().resolved, "base prompt");
      assert.equal(store.load("1001", "alice"), "user prompt");
    }

    assert.equal(tracker.count(), readsAfterWarmup);
  } finally {
    tracker.restore();
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("reflects external base prompt edits and deletion immediately", () => {
  const fixture = createFixture();
  try {
    const store = createStore(fixture);
    assert.equal(store.refreshBasePrompt().resolved, "base prompt");

    // サイズが同じ外部編集でも、mtime の変化で読み直すことを確かめる
    fs.writeFileSync(fixture.basePromptPath, "BASE PROMPT", "utf8");
    const bumpedTime = new Date(Date.now() + 60_000);
    fs.utimesSync(fixture.basePromptPath, bumpedTime, bumpedTime);

    const refreshed = store.refreshBasePrompt();
    assert.equal(refreshed.template, "BASE PROMPT");
    assert.equal(refreshed.resolved, "BASE PROMPT");

    assert.equal(store.load("2002", "bob"), "BASE PROMPT");
    const created = fs.readFileSync(path.join(fixture.userPromptDir, "2002_prompt.txt"), "utf8");
    assert.equal(created, "BASE PROMPT");

    fs.rmSync(fixture.basePromptPath);
    assert.equal(store.refreshBasePrompt().resolved, "You are a helpful assistant. 簡潔に日本語で答えてください。");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("reflects external user prompt edits and deletion immediately", () => {
  const fixture = createFixture();
  try {
    const store = createStore(fixture);
    assert.equal(store.load("1001", "alice"), "user prompt");

    // サイズが同じ外部編集でも、mtime の変化で読み直すことを確かめる
    fs.writeFileSync(fixture.userPromptPath, "USER PROMPT", "utf8");
    const bumpedTime = new Date(Date.now() + 60_000);
    fs.utimesSync(fixture.userPromptPath, bumpedTime, bumpedTime);
    assert.equal(store.load("1001", "alice"), "USER PROMPT");

    fs.rmSync(fixture.userPromptPath);
    assert.equal(store.load("1001", "alice"), "base prompt");
    assert.equal(fs.existsSync(fixture.userPromptPath), true);
    assert.equal(fs.readFileSync(fixture.userPromptPath, "utf8"), "base prompt");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("reflects save and replaceRaw immediately", () => {
  const fixture = createFixture();
  try {
    const store = createStore(fixture);
    assert.equal(store.load("1001", "alice"), "user prompt");

    store.save("1001", "alice", "saved prompt");
    assert.equal(store.load("1001", "alice"), "saved prompt");

    store.replaceRaw("1001", "raw prompt");
    assert.equal(store.load("1001", "alice"), "raw prompt");

    store.save("1001", "alice", "   ");
    assert.equal(store.load("1001", "alice"), "base prompt");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("creates a missing prompt from the base and migrates a legacy file", () => {
  const fixture = createFixture();
  try {
    const legacyPath = path.join(fixture.userPromptDir, "bob_prompt.txt");
    fs.writeFileSync(legacyPath, "legacy prompt", "utf8");
    const store = createStore(fixture);

    assert.equal(store.load("2002", "bob"), "legacy prompt");
    const migrated = path.join(fixture.userPromptDir, "2002_prompt.txt");
    assert.equal(fs.readFileSync(migrated, "utf8"), "legacy prompt");

    assert.equal(store.load("3003", "carol"), "base prompt");
    const created = path.join(fixture.userPromptDir, "3003_prompt.txt");
    assert.equal(fs.readFileSync(created, "utf8"), "base prompt");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});
