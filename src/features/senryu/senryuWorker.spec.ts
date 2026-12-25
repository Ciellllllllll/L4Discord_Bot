import assert from "node:assert/strict";
import { ChannelType } from "discord.js";
import type { Message } from "discord.js";
import { initKuromojiTokenizer } from "./senryuKuromoji.js";
import { isChannelMutedForSenryu } from "./senryuFilters.js";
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

function makeCtx(timeoutMs = 100, workerFallbackEnabled = false): SenryuServiceDeps {
  const logs: unknown[] = [];
  return {
    config: {
      GUILD_ID: "guild",
      SENRYU_ENABLED: true,
      SENRYU_MAX_CONTENT_LENGTH: 2000,
      SENRYU_DETECTOR_MODE: "go-worker",
      SENRYU_WORKER_FALLBACK_ENABLED: workerFallbackEnabled,
      SENRYU_WORKER_FALLBACK_ON_NO_MATCH: false,
      SENRYU_MORA_TOLERANCE: 0,
      SENRYU_BEST_CANDIDATE: false,
      SENRYU_JS_HAIKU_VERIFY_ENABLED: true,
      SENRYU_AI_REVIEW_ENABLED: true,
      SENRYU_SAVE_ENABLED: false,
      SENRYU_REPLY_ENABLED: false,
      SENRYU_AUTO_MUTE_ON_PERMISSION_ERROR: true,
      JAPANESE_WORKER_ENABLED: true,
      JAPANESE_WORKER_URL: "http://127.0.0.1:8787",
      JAPANESE_WORKER_TIMEOUT_MS: timeoutMs,
    },
    log: {
      info: (...args: unknown[]) => logs.push(args),
      warn: (...args: unknown[]) => logs.push(args),
      error: (...args: unknown[]) => logs.push(args),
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

function responseJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withFetch(fetchImpl: typeof fetch, fn: () => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function run(): Promise<void> {
  // 純 ASCII の短文・長文・コードは、日本語解析ワーカーを呼ばずにスキップする。
  const asciiCases = [
    "hello",
    "the quick brown fox ".repeat(90).slice(0, 1900),
    "const value = 1;\nconsole.log(value);",
  ];
  let asciiWorkerCalls = 0;
  await withFetch(async () => {
    asciiWorkerCalls += 1;
    return responseJson({
      matched: true,
      text: "unexpected",
      phrases: ["unexpected", "unexpected", "unexpected"],
      error: null,
    });
  }, async () => {
    for (const content of asciiCases) {
      const handled = await runSenryuPipeline(makeCtx(), makeMessage(content), makeRepo());
      assert.equal(handled, false);
    }
  });
  assert.equal(asciiWorkerCalls, 0);

  // 全角英数や日本語混じりは、純 ASCII ではないため従来どおり解析する。
  const nonAsciiCases = ["ＡＢＣ１２３", "ＡＢＣ１２３古池や蛙飛び込む水の音", "コードが1行abcある"];
  let nonAsciiWorkerCalls = 0;
  await withFetch(async () => {
    nonAsciiWorkerCalls += 1;
    return responseJson({
      matched: true,
      text: "春風に コードが揺れて バグが咲く",
      phrases: ["春風に", "コードが揺れて", "バグが咲く"],
      error: null,
    });
  }, async () => {
    for (const content of nonAsciiCases) {
      const handled = await runSenryuPipeline(makeCtx(), makeMessage(content), makeRepo());
      assert.equal(handled, true);
    }
  });
  assert.equal(nonAsciiWorkerCalls, nonAsciiCases.length);

  await withFetch(async () => responseJson({
    matched: true,
    text: "春風に コードが揺れて バグが咲く",
    phrases: ["春風に", "コードが揺れて", "バグが咲く"],
    error: null,
  }), async () => {
    const handled = await runSenryuPipeline(makeCtx(), makeMessage("春風にコードが揺れてバグが咲く"), makeRepo());
    assert.equal(handled, true);
  });

  await withFetch(async () => responseJson({
    matched: false,
    text: null,
    phrases: [],
    error: null,
  }), async () => {
    const handled = await runSenryuPipeline(makeCtx(), makeMessage("川柳ではない"), makeRepo());
    assert.equal(handled, false);
  });

  await withFetch(async () => responseJson({ error: "bad" }, 500), async () => {
    const handled = await runSenryuPipeline(makeCtx(), makeMessage("春風にコードが揺れてバグが咲く"), makeRepo());
    assert.equal(handled, false);
  });

  await withFetch((_input, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal) {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }
  }), async () => {
    const handled = await runSenryuPipeline(makeCtx(1), makeMessage("春風にコードが揺れてバグが咲く"), makeRepo());
    assert.equal(handled, false);
  });

  // 返信に失敗したら、保存した川柳を取り消し、そのチャンネルの検出を止める。
  await withFetch(async () => responseJson({
    matched: true,
    text: "春風に コードが揺れて バグが咲く",
    phrases: ["春風に", "コードが揺れて", "バグが咲く"],
    error: null,
  }), async () => {
    const steps: string[] = [];
    const ctx = makeCtx();
    ctx.config.SENRYU_SAVE_ENABLED = true;
    ctx.config.SENRYU_REPLY_ENABLED = true;
    const message = makeMessage("春風にコードが揺れてバグが咲く");
    (message as { reply: unknown }).reply = async () => {
      steps.push("reply");
      throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
    };
    message.channel.id = "reply-failed-channel";
    const handled = await runSenryuPipeline(ctx, message, {
      async saveSenryu(record: SenryuRecord): Promise<SavedSenryuRecord> {
        steps.push("save");
        return { ...record, id: "saved" };
      },
      async deleteSenryu(id: string): Promise<void> {
        steps.push(`delete:${id}`);
      },
    });
    assert.equal(handled, false);
    assert.deepEqual(steps, ["save", "reply", "delete:saved"]);
    assert.equal(isChannelMutedForSenryu("reply-failed-channel"), true);
  });

  await initKuromojiTokenizer(undefined, {
    info: () => undefined,
    error: () => undefined,
  } as never);
  await withFetch(async () => responseJson({
    matched: true,
    text: "bad",
    phrases: ["bad"],
    error: null,
  }), async () => {
    const handled = await runSenryuPipeline(
      makeCtx(100, true),
      makeMessage("古池や蛙飛び込む水の音"),
      makeRepo(),
    );
    assert.equal(handled, true);
  });
}

void run()
  .then(() => {
    console.log("senryuWorker.spec.ts: all assertions passed");
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
