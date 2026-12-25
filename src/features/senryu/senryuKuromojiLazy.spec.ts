import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType } from "discord.js";
import type { Message } from "discord.js";
import kuromoji from "kuromoji";
import {
  isKuromojiTokenizerReady,
  shouldLoadKuromojiAtStartup,
} from "./senryuKuromoji.js";
import { runSenryuPipeline } from "./senryuService.js";
import type { SenryuServiceDeps } from "./senryuService.js";
import type { SenryuRepository } from "./senryuRepository.js";
import type { SenryuRecord, SavedSenryuRecord } from "./senryuTypes.js";

function makeMessage(content: string): Message {
  return {
    id: "message",
    guildId: "guild",
    guild: { id: "guild" },
    channelId: "channel",
    channel: {
      id: "channel",
      type: ChannelType.GuildText,
      isThread: () => false,
    },
    author: {
      id: "author",
      bot: false,
    },
    content,
  } as unknown as Message;
}

function makeCtx(): SenryuServiceDeps {
  return {
    config: {
      GUILD_ID: "guild",
      SENRYU_ENABLED: true,
      SENRYU_MAX_CONTENT_LENGTH: 2000,
      SENRYU_DETECTOR_MODE: "go-worker",
      SENRYU_WORKER_FALLBACK_ENABLED: true,
      SENRYU_WORKER_FALLBACK_ON_NO_MATCH: false,
      SENRYU_MORA_TOLERANCE: 0,
      SENRYU_BEST_CANDIDATE: false,
      SENRYU_JS_HAIKU_VERIFY_ENABLED: false,
      SENRYU_AI_REVIEW_ENABLED: false,
      SENRYU_SAVE_ENABLED: false,
      SENRYU_REPLY_ENABLED: false,
      SENRYU_AUTO_MUTE_ON_PERMISSION_ERROR: true,
      SENRYU_KUROMOJI_DICT_PATH: undefined,
      JAPANESE_WORKER_ENABLED: true,
      JAPANESE_WORKER_URL: "http://127.0.0.1:8787",
      JAPANESE_WORKER_TIMEOUT_MS: 100,
    },
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  } as unknown as SenryuServiceDeps;
}

function makeRepo(): SenryuRepository {
  return {
    async saveSenryu(record: SenryuRecord): Promise<SavedSenryuRecord> {
      return { ...record, id: "saved" };
    },
    async deleteSenryu(): Promise<void> {},
  };
}

test("startup load runs only when normal operation needs kuromoji", () => {
  const base = {
    SENRYU_DETECTOR_MODE: "kuromoji" as const,
    SENRYU_WORKER_FALLBACK_ON_NO_MATCH: false,
    SENRYU_WORKER_FALLBACK_ENABLED: true,
    JAPANESE_WORKER_ENABLED: true,
  };

  assert.equal(shouldLoadKuromojiAtStartup(base), true);
  assert.equal(
    shouldLoadKuromojiAtStartup({ ...base, SENRYU_DETECTOR_MODE: "go-worker" }),
    false,
  );
  assert.equal(
    shouldLoadKuromojiAtStartup({
      ...base,
      SENRYU_DETECTOR_MODE: "go-worker",
      SENRYU_WORKER_FALLBACK_ON_NO_MATCH: true,
    }),
    true,
  );
  assert.equal(
    shouldLoadKuromojiAtStartup({
      ...base,
      SENRYU_DETECTOR_MODE: "go-worker",
      JAPANESE_WORKER_ENABLED: false,
    }),
    true,
  );
  assert.equal(
    shouldLoadKuromojiAtStartup({
      ...base,
      SENRYU_DETECTOR_MODE: "go-worker",
      JAPANESE_WORKER_ENABLED: false,
      SENRYU_WORKER_FALLBACK_ENABLED: false,
    }),
    false,
  );
  // worker が無効で fallback もしない設定では、一致なし用の設定が有効でも kuromoji は使われない
  assert.equal(
    shouldLoadKuromojiAtStartup({
      ...base,
      SENRYU_DETECTOR_MODE: "go-worker",
      JAPANESE_WORKER_ENABLED: false,
      SENRYU_WORKER_FALLBACK_ENABLED: false,
      SENRYU_WORKER_FALLBACK_ON_NO_MATCH: true,
    }),
    false,
  );
});

test("pure ASCII messages skip before kuromoji initialization", async () => {
  assert.equal(isKuromojiTokenizerReady(), false);

  const mutableKuromoji = kuromoji as unknown as {
    builder: typeof kuromoji.builder;
  };
  const originalBuilder = mutableKuromoji.builder;
  let buildCount = 0;
  mutableKuromoji.builder = (options) => {
    buildCount += 1;
    return originalBuilder(options);
  };
  try {
    for (const content of [
      "hello",
      "the quick brown fox ".repeat(90).slice(0, 1900),
      "const value = 1;\nconsole.log(value);",
    ]) {
      const ctx = makeCtx();
      ctx.config.SENRYU_DETECTOR_MODE = "kuromoji";
      const handled = await runSenryuPipeline(ctx, makeMessage(content), makeRepo());
      assert.equal(handled, false);
    }
  } finally {
    mutableKuromoji.builder = originalBuilder;
  }

  assert.equal(buildCount, 0);
  assert.equal(isKuromojiTokenizerReady(), false);
});

test("fallback works without prior init and concurrent first use builds once", async () => {
  assert.equal(isKuromojiTokenizerReady(), false);

  const mutableKuromoji = kuromoji as unknown as {
    builder: typeof kuromoji.builder;
  };
  const originalBuilder = mutableKuromoji.builder;
  let buildCount = 0;
  mutableKuromoji.builder = (options) => {
    buildCount += 1;
    return originalBuilder(options);
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "bad" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
  try {
    const results = await Promise.all([
      runSenryuPipeline(makeCtx(), makeMessage("古池や蛙飛び込む水の音"), makeRepo()),
      runSenryuPipeline(makeCtx(), makeMessage("古池や蛙飛び込む水の音"), makeRepo()),
    ]);
    assert.deepEqual(results, [true, true]);
  } finally {
    globalThis.fetch = originalFetch;
    mutableKuromoji.builder = originalBuilder;
  }

  assert.equal(buildCount, 1);
  assert.equal(isKuromojiTokenizerReady(), true);
});
