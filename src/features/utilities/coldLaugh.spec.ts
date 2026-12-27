import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ColdLaughHandler,
  coldLaughHitsForMessageContent,
  stripLinksForColdLaughContent,
} from "./coldLaugh.js";

const DEBOUNCE_WAIT_MS = 1_200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function createHandler(storePath: string): ColdLaughHandler {
  return new ColdLaughHandler({
    config: { COLD_LAUGH_STORE_PATH: storePath, GUILD_ID: "guild-1" },
    db: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => ({ guild_id: "guild-1", data: "{}" }),
          }),
        }),
      }),
    },
    log: { error() {}, warn() {} },
  } as never);
}

function createMessage(
  userId: string,
  content: string,
  onReply?: (payload: { content: string }) => void,
) {
  return {
    author: { bot: false, id: userId },
    guild: { id: "guild-1" },
    channelId: "channel-1",
    content,
    reply: async (payload: { content: string }) => {
      onReply?.(payload);
    },
  };
}

async function createTempDirectory(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "l4-cold-laugh-"));
}

test("coldLaugh keyword detection ignores links", () => {
  assert.equal(coldLaughHitsForMessageContent("https://example.com/落ち着けw"), 0);
  assert.equal(coldLaughHitsForMessageContent("x.com/user/status/123/落ち着けw"), 0);
  assert.equal(coldLaughHitsForMessageContent("youtu.be/怒んなやw"), 0);
  assert.equal(coldLaughHitsForMessageContent("notyoutube.com/watch?v=落ち着けw"), 2);
  assert.equal(coldLaughHitsForMessageContent("落ち着けw https://example.com/post"), 2);
  assert.equal(stripLinksForColdLaughContent("see youtu.be/落ち着けw now").trim(), "see   now");
});

test("coldLaugh strips bare links only when preceded by a boundary", () => {
  // 直前が通常の文字のときは裸URLとして扱わず残す。
  assert.equal(coldLaughHitsForMessageContent("abcyoutu.be/落ち着けw"), 2);

  // 直前が空白（半角・全角）や括弧のときはリンクとして除外する。
  assert.equal(coldLaughHitsForMessageContent("見て　youtu.be/落ち着けw"), 0);
  assert.equal(coldLaughHitsForMessageContent("(youtu.be/落ち着けw)"), 0);
  assert.equal(coldLaughHitsForMessageContent("<x.com/user/status/1/落ち着けw>"), 0);
  assert.equal(coldLaughHitsForMessageContent("abcHTTPS://example.com/落ち着けw"), 0);
});

test("coldLaugh replies with the updated count and saves the same JSON format on flush", async () => {
  const directory = await createTempDirectory();
  const storePath = path.join(directory, "cold_laugh_counts.json");
  let reply = "";
  try {
    const handler = createHandler(storePath);
    await handler.onMessage(
      createMessage("user-1", "落ち着けw", (payload) => { reply = payload.content; }) as never,
    );
    assert.match(reply, /2 回/);
    assert.equal(existsSync(storePath), false);
    await handler.flushColdLaughCounts();
    const raw = await readFile(storePath, "utf8");
    assert.equal(raw, JSON.stringify({ "user-1": 2 }, null, 2));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("100 consecutive hits coalesce into one or two async saves and keep the exact memory count", async () => {
  const directory = await createTempDirectory();
  const storePath = path.join(directory, "cold_laugh_counts.json");
  const originalWriteFile = fsPromises.writeFile;
  const originalRename = fsPromises.rename;
  let writeCount = 0;
  let renameCount = 0;
  fsPromises.writeFile = (async (...args: unknown[]) => {
    writeCount += 1;
    return (originalWriteFile as (...innerArgs: unknown[]) => Promise<void>)(...args);
  }) as typeof fsPromises.writeFile;
  fsPromises.rename = (async (...args: unknown[]) => {
    renameCount += 1;
    return (originalRename as (...innerArgs: unknown[]) => Promise<void>)(...args);
  }) as typeof fsPromises.rename;
  syncBuiltinESMExports();
  try {
    const handler = createHandler(storePath);
    let latestReply = "";
    for (let i = 0; i < 100; i += 1) {
      await handler.onMessage(
        createMessage("user-1", "ちょw", (payload) => { latestReply = payload.content; }) as never,
      );
    }
    assert.match(latestReply, /100 回/);
    assert.equal(existsSync(storePath), false);
    await sleep(DEBOUNCE_WAIT_MS);
    const saved = JSON.parse(await readFile(storePath, "utf8")) as Record<string, number>;
    assert.equal(saved["user-1"], 100);
    assert.ok(writeCount >= 1 && writeCount <= 2, `writeCount=${writeCount}`);
    assert.equal(renameCount, writeCount);
  } finally {
    fsPromises.writeFile = originalWriteFile;
    fsPromises.rename = originalRename;
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
});

test("hits during an in-flight save are serialized and never lost", async () => {
  const directory = await createTempDirectory();
  const storePath = path.join(directory, "cold_laugh_counts.json");
  const originalWriteFile = fsPromises.writeFile;
  let releaseFirstWrite!: () => void;
  const firstWriteRelease = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
  let markFirstWriteStarted!: () => void;
  const firstWriteStarted = new Promise<void>((resolve) => { markFirstWriteStarted = resolve; });
  let writeCount = 0;
  let activeWrites = 0;
  let maxActiveWrites = 0;
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      releaseFirstWrite();
    }
  };
  fsPromises.writeFile = (async (...args: unknown[]) => {
    writeCount += 1;
    const writeNumber = writeCount;
    activeWrites += 1;
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
    try {
      if (writeNumber === 1) {
        markFirstWriteStarted();
        await firstWriteRelease;
      }
      return await (originalWriteFile as (...innerArgs: unknown[]) => Promise<void>)(...args);
    } finally {
      activeWrites -= 1;
    }
  }) as typeof fsPromises.writeFile;
  syncBuiltinESMExports();
  try {
    const handler = createHandler(storePath);
    await handler.onMessage(createMessage("user-1", "ちょw") as never);
    const flushPromise = handler.flushColdLaughCounts();
    await firstWriteStarted;
    await handler.onMessage(createMessage("user-1", "ちょw") as never);
    release();
    await flushPromise;
    const saved = JSON.parse(await readFile(storePath, "utf8")) as Record<string, number>;
    assert.equal(saved["user-1"], 2);
    assert.equal(writeCount, 2);
    assert.equal(maxActiveWrites, 1);
  } finally {
    release();
    fsPromises.writeFile = originalWriteFile;
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
});

test("flush cancels the unref'ed debounce timer so shutdown leaves no timer behind", async () => {
  const directory = await createTempDirectory();
  const storePath = path.join(directory, "cold_laugh_counts.json");
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let debounceDelay: number | undefined;
  let debounceCallback: (() => void) | undefined;
  let timerUnrefCalled = false;
  let timerCleared = false;
  const fakeTimer = {
    unref() {
      timerUnrefCalled = true;
      return fakeTimer;
    },
  } as unknown as NodeJS.Timeout;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 1_000) {
      debounceDelay = delay;
      debounceCallback = callback as () => void;
      return fakeTimer;
    }
    return originalSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: NodeJS.Timeout) => {
    if (timer === fakeTimer) {
      timerCleared = true;
      return;
    }
    originalClearTimeout(timer as NodeJS.Timeout);
  }) as typeof clearTimeout;
  try {
    const handler = createHandler(storePath);
    await handler.onMessage(createMessage("user-1", "ちょw") as never);
    assert.equal(debounceDelay, 1_000);
    assert.equal(typeof debounceCallback, "function");
    assert.equal(timerUnrefCalled, true);
    await handler.flushColdLaughCounts();
    assert.equal(timerCleared, true);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    await rm(directory, { recursive: true, force: true });
  }
});
