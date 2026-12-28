import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createInMemoryAiUserPromptDb } from "../../test/inMemoryAiUserPromptDb.js";
import { importUserPromptFiles, UserPromptStore } from "./userPromptStore.js";

type PromptFixture = {
  rootDir: string;
  basePromptPath: string;
  userPromptDir: string;
};

function createFixture(): PromptFixture {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-prompt-store-spec-"));
  const basePromptPath = path.join(rootDir, "basePrompt.txt");
  const userPromptDir = path.join(rootDir, "prompts");
  fs.mkdirSync(userPromptDir, { recursive: true });
  fs.writeFileSync(basePromptPath, "base prompt", "utf8");
  return { rootDir, basePromptPath, userPromptDir };
}

function createStore(fixture: PromptFixture, db = createInMemoryAiUserPromptDb().db): UserPromptStore {
  return new UserPromptStore({
    db,
    basePromptPath: fixture.basePromptPath,
  });
}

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

    fs.rmSync(fixture.basePromptPath);
    assert.equal(store.refreshBasePrompt().resolved, "You are a helpful assistant. 簡潔に日本語で答えてください。");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("saves, loads, and replaces user prompts in the database", async () => {
  const fixture = createFixture();
  try {
    const memory = createInMemoryAiUserPromptDb();
    const store = createStore(fixture, memory.db);

    assert.equal(await store.load("1001"), "base prompt");
    assert.equal(await store.updatedAt("1001"), null);

    await store.save("1001", "  saved prompt  ");
    assert.equal(await store.load("1001"), "saved prompt");
    assert.ok((await store.updatedAt("1001")) instanceof Date);

    await store.replaceRaw("1001", "raw prompt");
    assert.equal(await store.load("1001"), "raw prompt");

    await store.replaceRaw("1001", "   ");
    assert.equal(await store.load("1001"), "raw prompt");

    await store.save("1001", "   ");
    assert.equal(await store.load("1001"), "base prompt");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("imports only user id files and warns once without names or contents", async () => {
  const fixture = createFixture();
  try {
    const memory = createInMemoryAiUserPromptDb();
    const importedPath = path.join(fixture.userPromptDir, "1001_prompt.txt");
    const secondPath = path.join(fixture.userPromptDir, "2002_prompt.txt");
    const legacyPath = path.join(fixture.userPromptDir, "bob_prompt.txt");
    const otherPath = path.join(fixture.userPromptDir, "notes.txt");
    fs.writeFileSync(importedPath, "first prompt", "utf8");
    fs.writeFileSync(secondPath, "second prompt", "utf8");
    fs.writeFileSync(legacyPath, "legacy secret", "utf8");
    fs.writeFileSync(otherPath, "other secret", "utf8");
    const importedTime = new Date("2026-01-02T03:04:05.000Z");
    fs.utimesSync(importedPath, importedTime, importedTime);

    const warnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
    const warn = (meta: Record<string, unknown>, message: string) => {
      warnings.push({ meta, message });
    };
    await importUserPromptFiles({
      db: memory.db,
      userPromptDir: fixture.userPromptDir,
      warn,
    });

    const store = createStore(fixture, memory.db);
    assert.equal(await store.load("1001"), "first prompt");
    assert.equal(await store.load("2002"), "second prompt");
    assert.equal(await store.load("bob"), "base prompt");
    assert.equal(memory.rows.has("bob"), false);
    assert.equal(memory.rows.has("notes"), false);
    assert.ok(Math.abs((await store.updatedAt("1001"))!.getTime() - importedTime.getTime()) < 1000);

    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]!.meta, { count: 2, failed: 0 });
    const logged = JSON.stringify(warnings[0]);
    for (const secret of ["bob", "notes", "legacy secret", "other secret", "1001", "2002"]) {
      assert.equal(logged.includes(secret), false);
    }

    assert.equal(fs.readFileSync(importedPath, "utf8"), "first prompt");
    assert.equal(fs.readFileSync(legacyPath, "utf8"), "legacy secret");
    assert.equal(fs.existsSync(secondPath), true);
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("does not overwrite existing or updated rows when files are imported again", async () => {
  const fixture = createFixture();
  try {
    const memory = createInMemoryAiUserPromptDb();
    const store = createStore(fixture, memory.db);
    await store.save("1001", "database prompt");
    fs.writeFileSync(path.join(fixture.userPromptDir, "1001_prompt.txt"), "file prompt", "utf8");
    fs.writeFileSync(path.join(fixture.userPromptDir, "2002_prompt.txt"), "second file prompt", "utf8");

    const warnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
    const warn = (meta: Record<string, unknown>, message: string) => {
      warnings.push({ meta, message });
    };
    await importUserPromptFiles({ db: memory.db, userPromptDir: fixture.userPromptDir, warn });
    assert.equal(await store.load("1001"), "database prompt");
    assert.equal(await store.load("2002"), "second file prompt");
    assert.equal(warnings.length, 0);

    await store.replaceRaw("2002", "updated prompt");
    await store.save("1001", "saved prompt");
    await importUserPromptFiles({ db: memory.db, userPromptDir: fixture.userPromptDir, warn });
    assert.equal(await store.load("2002"), "updated prompt");
    assert.equal(await store.load("1001"), "saved prompt");
    assert.equal(fs.readFileSync(path.join(fixture.userPromptDir, "2002_prompt.txt"), "utf8"), "second file prompt");
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

void test("keeps importing other files when one file fails and tolerates a missing directory", async () => {
  const fixture = createFixture();
  try {
    const memory = createInMemoryAiUserPromptDb({ failInsertsFor: ["1001"] });
    fs.writeFileSync(path.join(fixture.userPromptDir, "1001_prompt.txt"), "first prompt", "utf8");
    fs.writeFileSync(path.join(fixture.userPromptDir, "2002_prompt.txt"), "second prompt", "utf8");

    const warnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
    const warn = (meta: Record<string, unknown>, message: string) => {
      warnings.push({ meta, message });
    };
    await importUserPromptFiles({ db: memory.db, userPromptDir: fixture.userPromptDir, warn });

    const store = createStore(fixture, memory.db);
    assert.equal(await store.load("1001"), "base prompt");
    assert.equal(await store.load("2002"), "second prompt");
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]!.meta, { count: 1, failed: 1 });
    const logged = JSON.stringify(warnings);
    assert.equal(logged.includes("1001_prompt"), false);
    assert.equal(logged.includes("first prompt"), false);

    const missingWarnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
    await importUserPromptFiles({
      db: memory.db,
      userPromptDir: path.join(fixture.rootDir, "missing"),
      warn: (meta, message) => {
        missingWarnings.push({ meta, message });
      },
    });
    assert.equal(missingWarnings.length, 0);
  } finally {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});
