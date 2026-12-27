import assert from "node:assert/strict";
import { test } from "node:test";
import { handlePacchiMessage } from "./pacchiMessageHandler.js";

const EMOJI_ID = "123456789012345678";

// 学習が有効なサーバーで1件処理し、学習のトランザクションで実行した INSERT を返す。
async function collectLearningInserts(
  content: string,
  analyzer: "go-worker" | "kuromoji",
): Promise<string[]> {
  const inserts: string[] = [];
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("INSERT INTO pacchi_settings")) {
        return {
          rows: [{
            guild_id: "guild-1",
            enabled: true,
            default_talk_enabled: false,
            default_learn_enabled: true,
            speak_rate: "normal",
            cooldown_seconds: 60,
            last_spoke_at: null,
            last_learned_at: null,
          }],
        };
      }
      if (sql.includes("FROM pacchi_channel_settings")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    connect: async () => ({
      query: async (sql: string) => {
        const table = /INSERT INTO (pacchi_\w+)/.exec(sql)?.[1];
        if (table) {
          inserts.push(table);
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    }),
  };

  const ctx = {
    config: {
      GUILD_ID: "guild-1",
      JAPANESE_WORKER_ENABLED: analyzer === "go-worker",
      JAPANESE_WORKER_URL: "http://127.0.0.1:1",
      JAPANESE_WORKER_TIMEOUT_MS: 500,
      PACCHI_LEARNING_ANALYZER: analyzer,
      PACCHI_PATTERN_LEARNING_ENABLED: true,
      PACCHI_AI_FINAL_CHECK_ENABLED: false,
      PACCHI_GENERATION_MODE: "template",
      PACCHI_WIKIPEDIA_API_BASE_URL: "http://127.0.0.1:1",
    },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    client: { user: { id: "bot-1" } },
    mainPgPool: pool,
    aiRouter: {},
  };

  const message = {
    guildId: "guild-1",
    channelId: "ch-1",
    id: "msg-1",
    content,
    author: { bot: false, id: "user-1" },
    webhookId: null,
    system: false,
    attachments: { size: 0 },
    stickers: { values: () => [].values() },
    guild: { emojis: { cache: new Map([[EMOJI_ID, {}]]) }, stickers: { cache: new Map() } },
    reply: async () => undefined,
  };

  await handlePacchiMessage(ctx as never, message as never);

  return inserts;
}

test("handlePacchiMessage never saves text judged unsafe for learning", async () => {
  for (const analyzer of ["go-worker", "kuromoji"] as const) {
    assert.deepEqual(await collectLearningInserts("ぱっちぃ 郵便番号は123-4567だよ", analyzer), []);
  }
});

test("handlePacchiMessage still learns custom emojis from text it does not save", async () => {
  const content = `ぱっちぃ 元気 <:hello:${EMOJI_ID}>`;
  assert.deepEqual(await collectLearningInserts(content, "kuromoji"), ["pacchi_emojis"]);
});

function createTalkTestHarness(options?: {
  cooldownSeconds?: number;
  channelId?: string;
  onReply?: (payload: { content: string }) => Promise<void>;
}) {
  const replies: string[] = [];
  const loggedReplies: Array<{ trigger: string; reply: string }> = [];
  let touchSpokeCount = 0;

  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("INSERT INTO pacchi_settings")) {
        return {
          rows: [{
            guild_id: "guild-1",
            enabled: true,
            default_talk_enabled: true,
            default_learn_enabled: false,
            speak_rate: "normal",
            cooldown_seconds: options?.cooldownSeconds ?? 60,
            last_spoke_at: null,
            last_learned_at: null,
          }],
        };
      }
      if (sql.includes("FROM pacchi_channel_settings")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE pacchi_settings SET last_spoke_at")) {
        touchSpokeCount += 1;
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO pacchi_reply_logs")) {
        loggedReplies.push({
          trigger: String(params?.[4] ?? ""),
          reply: String(params?.[5] ?? ""),
        });
        return { rows: [] };
      }
      return { rows: [] };
    },
    connect: async () => ({
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => undefined,
    }),
  };

  const ctx = {
    config: {
      GUILD_ID: "guild-1",
      JAPANESE_WORKER_ENABLED: false,
      JAPANESE_WORKER_URL: "http://127.0.0.1:1",
      JAPANESE_WORKER_TIMEOUT_MS: 500,
      PACCHI_LEARNING_ANALYZER: "kuromoji",
      PACCHI_PATTERN_LEARNING_ENABLED: false,
      PACCHI_AI_FINAL_CHECK_ENABLED: false,
      PACCHI_GENERATION_MODE: "template",
      PACCHI_WIKIPEDIA_API_BASE_URL: "http://127.0.0.1:1/api/rest_v1/page/summary",
    },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    client: { user: { id: "bot-1" } },
    mainPgPool: pool,
    aiRouter: {},
  };

  const makeMessage = (content: string, id = "msg-1") => ({
    guildId: "guild-1",
    channelId: options?.channelId ?? "ch-talk-1",
    id,
    content,
    author: { bot: false, id: "user-1" },
    webhookId: null,
    system: false,
    attachments: { size: 0 },
    stickers: { values: () => [].values() },
    guild: { emojis: { cache: new Map() }, stickers: { cache: new Map() } },
    reply: async (payload: { content: string }) => {
      replies.push(payload.content);
      if (options?.onReply) {
        await options.onReply(payload);
      }
    },
  });

  return {
    ctx,
    makeMessage,
    replies,
    loggedReplies,
    getTouchSpokeCount: () => touchSpokeCount,
  };
}

test("handlePacchiMessage replies, records spoke/log, and respects channel cooldown", async () => {
  const harness = createTalkTestHarness({ channelId: "ch-cooldown-spec", cooldownSeconds: 60 });

  const first = await handlePacchiMessage(harness.ctx as never, harness.makeMessage("ぱっちぃ おやすみ") as never);
  assert.equal(first, true);
  assert.equal(harness.replies.length, 1);
  assert.equal(harness.getTouchSpokeCount(), 1);
  assert.deepEqual(harness.loggedReplies, [
    { trigger: "sleep_start", reply: "おやすみ。ぱっちぃが覚えた" },
  ]);

  // クールダウン中は同じチャンネルで再返信しない。
  const second = await handlePacchiMessage(harness.ctx as never, harness.makeMessage("ぱっちぃ おやすみ", "msg-2") as never);
  assert.equal(second, false);
  assert.equal(harness.replies.length, 1);
  assert.equal(harness.getTouchSpokeCount(), 1);
});

test("handlePacchiMessage truncates term reply to 1200 chars for both reply and log", async () => {
  const originalFetch = globalThis.fetch;
  const longExtract = "あ".repeat(1500);
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ title: "長い記事", extract: longExtract }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  try {
    const harness = createTalkTestHarness({ channelId: "ch-term-spec", cooldownSeconds: 60 });
    const handled = await handlePacchiMessage(harness.ctx as never, harness.makeMessage("テストってなんやねん") as never);
    assert.equal(handled, true);
    assert.equal(harness.replies.length, 1);
    assert.equal(harness.replies[0]?.length, 1200);
    assert.equal(harness.loggedReplies.length, 1);
    assert.equal(harness.loggedReplies[0]?.trigger, "term");
    assert.equal(harness.loggedReplies[0]?.reply.length, 1200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handlePacchiMessage releases pendingChatChannels after called reply finishes or throws", async () => {
  let releaseFirstReply!: () => void;
  let firstReplyStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstReplyStarted = resolve;
  });
  let shouldThrow = true;

  const harness = createTalkTestHarness({
    channelId: "ch-pending-spec",
    cooldownSeconds: 0,
    onReply: async () => {
      if (shouldThrow) {
        shouldThrow = false;
        firstReplyStarted();
        await new Promise<void>((resolve) => {
          releaseFirstReply = resolve;
        });
        throw new Error("reply failed");
      }
    },
  });

  const firstCall = handlePacchiMessage(harness.ctx as never, harness.makeMessage("ぱっちぃ こんにちは") as never);
  await firstStartedPromise;

  // 1件目の生成・返信中は同じチャンネルの呼びかけを未処理で返す。
  const concurrent = await handlePacchiMessage(
    harness.ctx as never,
    harness.makeMessage("ぱっちぃ もう一度", "msg-2") as never,
  );
  assert.equal(concurrent, false);

  releaseFirstReply();
  const firstResult = await firstCall;
  assert.equal(firstResult, false);

  // 例外で終わった後も pendingChatChannels が解除され、次の呼びかけに返信できる。
  const afterFailure = await handlePacchiMessage(
    harness.ctx as never,
    harness.makeMessage("ぱっちぃ 復帰確認", "msg-3") as never,
  );
  assert.equal(afterFailure, true);
  assert.equal(harness.loggedReplies.length, 1);
  assert.equal(harness.loggedReplies[0]?.trigger, "called");
});
