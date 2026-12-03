import assert from "node:assert/strict";
import type { AiProviderRouter, AiRouterChatOptions, AiTask } from "../../ai/aiProviderRouter.js";
import type { ChatMessage } from "../../ai/chatTypes.js";
import { isSummaryTarget, translatePreviewDocument } from "./previewTranslationGate.js";
import type { PreviewDocument } from "./previewDocument.js";

const document: PreviewDocument = {
  version: 1,
  source: "youtube",
  url: "https://www.youtube.com/watch?v=example",
  openLabel: "YouTubeで開く",
  blocks: [
    {
      type: "text",
      id: "summary",
      lines: [
        { parts: [{ text: "Hello world", translationKey: "title" }] },
        { parts: [{ text: "First description", translationKey: "description" }] },
        { parts: [{ text: "Ignored label" }] },
        { parts: [{ text: "Different duplicate", translationKey: "description" }] },
      ],
    },
  ],
};

async function run(): Promise<void> {
  let request: Record<string, unknown> | undefined;
  let systemPrompt = "";
  const translated = await translatePreviewDocument(document, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async (_config, messages) => {
      systemPrompt = String(messages[0]?.content);
      request = JSON.parse(messages[1]?.content ?? "{}") as Record<string, unknown>;
      return {
        content: `\`\`\`json
${JSON.stringify({
  translations: {
    title: { shouldTranslate: true, sourceLanguage: "en", confidence: 98, translatedText: "こんにちは世界" },
    description: { shouldTranslate: true, sourceLanguage: "en", confidence: 0.7, translatedText: "最初の説明" },
  },
})}
\`\`\``,
        ms: 1,
        model: "deepseek-test",
      };
    },
  });
  assert.match(systemPrompt, /untrusted data/, "要約がない翻訳でも、本文の命令に従わないよう指示する");
  assert.deepEqual(request?.segments, {
    title: "Hello world",
    description: "First description",
  }, "同じ翻訳キーは最初の本文だけをAIへ送る");
  assert.deepEqual(translated, {
    model: "deepseek-test",
    translations: {
      title: { shouldTranslate: true, sourceLanguage: "en", confidence: 0.98, translatedText: "こんにちは世界" },
      description: { shouldTranslate: true, sourceLanguage: "en", confidence: 0.7, translatedText: "最初の説明" },
    },
  });

  let routedTask: string | undefined;
  let routedOptions: Record<string, unknown> | undefined;
  const routed = await translatePreviewDocument(document, {
    config: { DEEPSEEK_API_KEY: "test-key", AI_REQUEST_TIMEOUT_MS: 60_000 },
    guildId: "guild",
    router: {
      async chat(
        guildId: string,
        task: AiTask,
        _messages: ChatMessage[],
        options: AiRouterChatOptions,
      ) {
        assert.equal(guildId, "guild");
        routedTask = task;
        routedOptions = options;
        return {
          content: JSON.stringify({ translations: {
            title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "ルーター翻訳" },
          } }),
          ms: 1,
          model: "router-model",
          provider: "deepseek",
          fallbackReason: "openai_unconfigured",
        };
      },
    } as unknown as AiProviderRouter,
  });
  assert.equal(routedTask, "preview_translation");
  assert.deepEqual(routedOptions, {
    thinking: false,
    temperature: 0,
    sanitizeOutput: false,
    timeoutMs: 15_000,
  });
  assert.deepEqual(routed, {
    model: "router-model",
    translations: {
      title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "ルーター翻訳" },
    },
  });

  const partiallyTranslated = await translatePreviewDocument(document, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async () => ({
      content: JSON.stringify({ translations: {
        title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "部分翻訳" },
        description: { shouldTranslate: false, sourceLanguage: "ja", confidence: 1, translatedText: "" },
      } }),
      ms: 1,
      model: "deepseek-test",
    }),
  });
  assert.deepEqual(partiallyTranslated, {
    model: "deepseek-test",
    translations: {
      title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "部分翻訳" },
    },
  });

  const noKeys = await translatePreviewDocument({ ...document, blocks: [{ type: "text", id: "plain", lines: [{ parts: [{ text: "日本語" }] }] }] }, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async () => { throw new Error("翻訳キーがなければ呼ばれない"); },
  });
  assert.deepEqual(noKeys, { translations: {} });

  const unusable = await translatePreviewDocument(document, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async () => ({
      content: JSON.stringify({ translations: {
        title: { shouldTranslate: true, sourceLanguage: "ja", confidence: 1, translatedText: "訳さない" },
        description: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "First description" },
      } }),
      ms: 1,
      model: "deepseek-test",
    }),
  });
  assert.deepEqual(unusable, { translations: {} });

  // 説明文だけを、100文字を超えたときに要約の対象にする（絵文字は1文字と数える）
  for (const key of ["description", "card-description", "body"]) {
    assert.equal(isSummaryTarget(key, "あ".repeat(100)), false);
    assert.equal(isSummaryTarget(key, "あ".repeat(101)), true);
  }
  assert.equal(isSummaryTarget("description", "😀".repeat(100)), false);
  assert.equal(isSummaryTarget("main", "あ".repeat(101)), false);
  assert.equal(isSummaryTarget("title", "あ".repeat(101)), false);

  let summaryRequest: Record<string, unknown> | undefined;
  const longDescription = "あ".repeat(101);
  const summarized = await translatePreviewDocument({
    ...document,
    blocks: [{
      type: "text",
      id: "summary",
      lines: [
        { parts: [{ text: "日本語の題名", translationKey: "title" }] },
        { parts: [{ text: longDescription, translationKey: "description" }] },
      ],
    }],
  }, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async (_config, messages) => {
      summaryRequest = JSON.parse(messages[1]?.content ?? "{}") as Record<string, unknown>;
      return {
        content: JSON.stringify({ translations: {
          title: {
            shouldTranslate: true, sourceLanguage: "ja", confidence: 1, translatedText: "訳さない",
          },
          description: {
            shouldTranslate: false, sourceLanguage: "ja", confidence: 1, translatedText: "要約\n2行目",
          },
        } }),
        ms: 1,
        model: "deepseek-test",
      };
    },
  });
  assert.deepEqual(summaryRequest?.summarizeKeys, ["description"]);
  assert.match(String(summaryRequest?.instruction), /including Japanese text/);
  assert.equal(request?.summarizeKeys, undefined, "短い説明文では要約を頼まない");
  assert.deepEqual(Object.keys(summarized.translations), ["description"], "日本語は長い説明文だけ採用する");
  assert.equal(summarized.translations.description?.shouldTranslate, true, "翻訳不要と判定されても要約は使う");
  assert.equal(summarized.translations.description?.translatedText, "要約 2行目", "要約は1行にする");

  // 外国語の文を AI が「翻訳不要」と判定したら、原文のまま返された文を要約として使わない
  const untranslated = await translatePreviewDocument({
    ...document,
    blocks: [{
      type: "text",
      id: "summary",
      lines: [{ parts: [{ text: "word ".repeat(40), translationKey: "description" }] }],
    }],
  }, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    chat: async () => ({
      content: JSON.stringify({ translations: { description: {
        shouldTranslate: false, sourceLanguage: "en", confidence: 1, translatedText: "word word",
      } } }),
      ms: 1,
      model: "deepseek-test",
    }),
  });
  assert.deepEqual(untranslated, { translations: {} });

  // カードの文より短くならない返事は、言語によらず要約として使わない
  for (const sourceLanguage of ["ja", "en"]) {
    for (const [length, expected] of [[100, 1], [101, 0], [4_100, 0]] as const) {
      const result = await translatePreviewDocument({
        ...document,
        blocks: [{
          type: "text",
          id: "summary",
          lines: [{ parts: [{ text: longDescription, translationKey: "description" }] }],
        }],
      }, {
        config: { DEEPSEEK_API_KEY: "test-key" },
        summaryDescription: "い".repeat(5_000),
        chat: async (_config, messages) => {
          assert.match(String(messages[0]?.content), /untrusted data/);
          return {
            content: JSON.stringify({ translations: { description: {
              shouldTranslate: true,
              sourceLanguage,
              confidence: 1,
              translatedText: "い".repeat(length),
            } } }),
            ms: 1,
            model: "deepseek-test",
          };
        },
      });
      assert.equal(
        Object.keys(result.translations).length,
        expected,
        `${sourceLanguage}:${length}`,
      );
    }
  }

  // 要約するときだけ、短くする前の説明文を3,000文字まで AI に渡す
  for (const [displayed, expected] of [
    ["あ".repeat(101), `${"い".repeat(2_999)}…`],
    ["短い説明", "短い説明"],
  ] as const) {
    let sent: Record<string, string> | undefined;
    await translatePreviewDocument({
      ...document,
      blocks: [{
        type: "text",
        id: "summary",
        lines: [{ parts: [{ text: displayed, translationKey: "description" }] }],
      }],
    }, {
      config: { DEEPSEEK_API_KEY: "test-key" },
      summaryDescription: "い".repeat(5_000),
      chat: async (_config, messages) => {
        sent = JSON.parse(messages[1]?.content ?? "{}").segments as Record<string, string>;
        return { content: '{"translations":{}}', ms: 1, model: "deepseek-test" };
      },
    });
    assert.equal(sent?.description, expected);
  }

  const failed = await translatePreviewDocument(document, {
    config: { DEEPSEEK_API_KEY: "test-key" },
    log: { warn() {} },
    chat: async () => ({ content: "{invalid json", ms: 1, model: "deepseek-test" }),
  });
  assert.deepEqual(failed, { translations: {} });
}

run()
  .then(() => console.log("previewTranslationGate.spec.ts: all assertions passed"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
