import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags, ComponentType } from "discord.js";
import { buildSteamReplyPayloads, sendSteamLinkExpansion } from "./steamLinkExpansion.js";
import type { SteamPagePreview } from "../../steam/steamStoreParsing.js";
import type { SteamReplyTarget } from "./steamPreviewSource.js";

function componentJson(value: unknown): string {
  return JSON.stringify(value);
}

test("Steam返信はComponents v2、メンションなし、翻訳状態、Steam Clientボタンを持つ", async () => {
  const payloads = await buildSteamReplyPayloads([{
    canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
    appid: "730",
  }], {
    client: {
      fetchPagePreview: async () => ({
        canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
        appid: "730",
        title: "Counter-Strike 2",
        body: "A tactical shooter.",
        price: { kind: "paid" as const, usd: 9.99 },
        rating: { label: "Mostly Positive", percent: 76, reviewCount: 78_889 },
      }),
    },
    exchangeRate: async () => 150.15015015015015,
    config: { DEEPSEEK_API_KEY: "" } as never,
    translate: async () => ({
      model: "test-model",
      translations: {
        body: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "戦術シューター。" },
        rating: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "非常に好評" },
      },
    }),
  });

  assert.equal(payloads.length, 1);
  const payload = payloads[0]!;
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.embeds, []);
  assert.equal("content" in payload, false);
  assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(payload.previewState?.document.source, "steam");
  assert.equal(componentJson(payload.components).includes("評価: 非常に好評 - 76%"), true);
  assert.equal(componentJson(payload.components).includes("Steam Clientで開く"), true);
  assert.equal(componentJson(payload.components).includes("https://ciellllllllll.github.io/L4Discord_Bot/open-client/?steam=730"), true);
  assert.equal(componentJson(payload.components).includes(`"type":${ComponentType.Container}`), true);
});

test("Steam評価はAI結果が使えない場合だけ標準の日本語へ戻す", async () => {
  const cases = [
    { name: "省略", label: "Mostly Positive", rating: undefined, expected: "やや好評" },
    {
      name: "翻訳不要",
      label: "Mostly Positive",
      rating: { shouldTranslate: false, sourceLanguage: "en", confidence: 1, translatedText: "" },
      expected: "やや好評",
    },
    {
      name: "空文字",
      label: "Mostly Positive",
      rating: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "  " },
      expected: "やや好評",
    },
    { name: "未知ラベル", label: "New Rating", rating: undefined, expected: "New Rating" },
  ];

  for (const testCase of cases) {
    const [payload] = await buildSteamReplyPayloads([{
      canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
      appid: "730",
    }], {
      client: {
        fetchPagePreview: async () => ({
          canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
          appid: "730",
          title: "Counter-Strike 2",
          body: "A tactical shooter.",
          price: { kind: "paid" as const, usd: 9.99 },
          rating: { label: testCase.label, percent: 76, reviewCount: 78_889 },
        }),
      },
      exchangeRate: 150,
      translate: async () => ({
        model: "test-model",
        translations: {
          body: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "戦術シューター。" },
          ...(testCase.rating ? { rating: testCase.rating } : {}),
        },
      }),
    });

    const components = componentJson(payload?.components);
    assert.equal(components.includes(`評価: ${testCase.expected} - 76%`), true, testCase.name);
  }
});

test("Steamは先頭を先に送り、遅い先頭でも順番を保つ", async () => {
  const targets: SteamReplyTarget[] = [
    { canonicalUrl: "https://store.steampowered.com/app/10/Game_One/", appid: "10" },
    { canonicalUrl: "https://store.steampowered.com/app/20/Game_Two/", appid: "20" },
  ];
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  };
  const waitUntil = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i += 1) {
      await Promise.resolve();
    }
    assert.equal(condition(), true);
  };
  const runCase = async (resolveOrder: readonly [0 | 1, 0 | 1]): Promise<void> => {
    let releaseTranslation!: () => void;
    const translation = new Promise<void>((resolve) => {
      releaseTranslation = resolve;
    });
    const gates = new Map<string, {
      promise: Promise<SteamPagePreview>;
      resolve: (value: SteamPagePreview) => void;
    }>();
    for (const target of targets) {
      let resolve!: (value: SteamPagePreview) => void;
      const promise = new Promise<SteamPagePreview>((done) => {
        resolve = done;
      });
      gates.set(target.canonicalUrl, { promise, resolve });
    }
    const initialKeys: string[] = [];
    const finalKeys: string[] = [];
    let initialSentCalls = 0;
    let fetchCalls = 0;
    const run = sendSteamLinkExpansion(
      { guildId: "guild-1", channelId: "channel-1" } as never,
      targets,
      {
        db: {} as never,
        config: {} as never,
        log: { warn() {} },
        replyInitial: async (_message, key) => {
          initialKeys.push(key);
          return true;
        },
        replyExpansion: async (_message, key) => {
          finalKeys.push(key);
          return { id: key } as never;
        },
        onInitialSent: () => {
          initialSentCalls += 1;
        },
        buildReplyPayloads: (buildTargets, options) => buildSteamReplyPayloads(buildTargets, {
          ...options,
          exchangeRate: null,
          translate: async () => {
            await translation;
            return { translations: {} };
          },
          client: {
            fetchPagePreview: (url: string) => {
              fetchCalls += 1;
              return gates.get(url)!.promise;
            },
          },
        }),
      },
    );
    await waitUntil(() => fetchCalls === 2);
    const previewFor = (index: 0 | 1): SteamPagePreview => ({
      canonicalUrl: targets[index]!.canonicalUrl,
      ...(targets[index]!.appid ? { appid: targets[index]!.appid } : {}),
      title: `Game ${index + 1}`,
      body: "",
      price: { kind: "unknown" },
      rating: {},
    });

    // 遅いレスポンスが2件目なら、1件目の下書きを先に送る
    const firstTarget = targets[resolveOrder[0]]!;
    gates.get(firstTarget.canonicalUrl)!.resolve(previewFor(resolveOrder[0]));
    if (resolveOrder[0] === 0) {
      await waitUntil(() => initialKeys.length === 1);
      assert.deepEqual(initialKeys, ["steam:0"]);
      assert.deepEqual(finalKeys, []);
    } else {
      // 遅いレスポンスが先頭なら、2件目が届いていても順番を崩さない
      await flush();
      assert.deepEqual(initialKeys, []);
    }

    const secondTarget = targets[resolveOrder[1]]!;
    gates.get(secondTarget.canonicalUrl)!.resolve(previewFor(resolveOrder[1]));
    await waitUntil(() => initialKeys.length === 2);
    assert.deepEqual(initialKeys, ["steam:0", "steam:1"]);
    releaseTranslation();
    await run;
    assert.deepEqual(finalKeys, ["steam:0", "steam:1"]);
    assert.equal(initialSentCalls, 1);
  };
  await runCase([0, 1]);
  await runCase([1, 0]);
});
