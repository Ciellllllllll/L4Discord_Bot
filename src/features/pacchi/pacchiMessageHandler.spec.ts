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
