import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadBokeruOdaiList } from "./bokeruOdai.js";

const text1 = { id: "t1", type: "text", text: "こんな校長先生は嫌だ" } as const;
const text2 = { id: "t2", type: "text", text: "こんな寿司屋は嫌だ" } as const;
const localImageA = { id: "img:a.jpg", type: "image", imagePath: "a.jpg" } as const;
const localImageB = { id: "img:b.png", type: "image", imagePath: "b.png" } as const;

function trackReadFile(): { count: () => number; restore: () => void } {
  const originalReadFile = fs.promises.readFile;
  let readCount = 0;

  // モジュールが参照する node:fs/promises の readFile を数えるため、組み込みの公開値を同期する
  fs.promises.readFile = ((...args: unknown[]) => {
    readCount += 1;
    return (originalReadFile as (...readArgs: unknown[]) => unknown)(...args);
  }) as typeof fs.promises.readFile;
  syncBuiltinESMExports();

  return {
    count: () => readCount,
    restore: () => {
      fs.promises.readFile = originalReadFile;
      syncBuiltinESMExports();
    },
  };
}

function trackJsonParse(): { count: () => number; restore: () => void } {
  const originalParse = JSON.parse;
  let parseCount = 0;

  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCount += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;

  return {
    count: () => parseCount,
    restore: () => {
      JSON.parse = originalParse;
    },
  };
}

void test("repeated loads reuse cached Bokete.json without reading or parsing again", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "bokeru-odai-cache-"));
  const filePath = join(rootDir, "Bokete.json");
  const imageDir = join(rootDir, "images");
  await writeFile(filePath, JSON.stringify([text1, text2]), "utf8");

  const readTracker = trackReadFile();
  const parseTracker = trackJsonParse();
  try {
    // 初回だけファイルを読み、2 回目以降は stat の確認だけで済むことを確かめる
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, text2]);
    const readsAfterFirst = readTracker.count();
    const parsesAfterFirst = parseTracker.count();
    assert.equal(readsAfterFirst, 1);
    assert.equal(parsesAfterFirst, 1);

    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, text2]);
    }
    assert.equal(readTracker.count(), readsAfterFirst);
    assert.equal(parseTracker.count(), parsesAfterFirst);
  } finally {
    readTracker.restore();
    parseTracker.restore();
    await rm(rootDir, { recursive: true, force: true });
  }
});

void test("reflects Bokete.json edits and deletion immediately", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "bokeru-odai-cache-"));
  const filePath = join(rootDir, "Bokete.json");
  const imageDir = join(rootDir, "images");
  try {
    await writeFile(filePath, JSON.stringify([text1]), "utf8");
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1]);

    // サイズが同じ外部編集でも、mtime の変化で読み直すことを確かめる
    await writeFile(filePath, JSON.stringify([text2]), "utf8");
    const bumpedTime = new Date(Date.now() + 60_000);
    await utimes(filePath, bumpedTime, bumpedTime);
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text2]);

    await rm(filePath);
    await assert.rejects(() => loadBokeruOdaiList(filePath, imageDir), { code: "ENOENT" });

    await writeFile(filePath, JSON.stringify([text1, text2]), "utf8");
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, text2]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

void test("reflects local image additions and deletions immediately", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "bokeru-odai-cache-"));
  const filePath = join(rootDir, "Bokete.json");
  const imageDir = join(rootDir, "images");
  try {
    await mkdir(imageDir, { recursive: true });
    await writeFile(filePath, JSON.stringify([text1]), "utf8");
    await writeFile(join(imageDir, "a.jpg"), "a");

    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, localImageA]);

    await writeFile(join(imageDir, "b.png"), "b");
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, localImageA, localImageB]);

    await rm(join(imageDir, "a.jpg"));
    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, localImageB]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

void test("returns a fresh array so callers cannot corrupt the cached odai list", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "bokeru-odai-cache-"));
  const filePath = join(rootDir, "Bokete.json");
  const imageDir = join(rootDir, "images");
  try {
    await writeFile(filePath, JSON.stringify([text1, text2]), "utf8");
    const first = await loadBokeruOdaiList(filePath, imageDir);
    first.pop();
    first.push({ id: "x", type: "text", text: "追加のお題" });

    assert.deepEqual(await loadBokeruOdaiList(filePath, imageDir), [text1, text2]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

void test("rejects local image ids that duplicate Bokete.json ids", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "bokeru-odai-cache-"));
  const filePath = join(rootDir, "Bokete.json");
  const imageDir = join(rootDir, "images");
  try {
    await mkdir(imageDir, { recursive: true });
    await writeFile(filePath, JSON.stringify([{ id: "img:a.jpg", type: "text", text: "重複確認" }]), "utf8");
    await writeFile(join(imageDir, "a.jpg"), "a");

    await assert.rejects(() => loadBokeruOdaiList(filePath, imageDir), /重複/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
