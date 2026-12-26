import assert from "node:assert/strict";
import test from "node:test";
import pino from "pino";
import { EpicStoreClient } from "./epicStoreClient.js";

/** Epic の応答を差し替えて、1件の作品から作られるストア URL を返す */
async function fetchStoreUrl(
  context: test.TestContext,
  offer: Record<string, unknown>,
): Promise<string | undefined> {
  const body = { data: { Catalog: { searchStore: { elements: [{ title: "Game", ...offer }] } } } };
  context.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(body)));

  const offers = await new EpicStoreClient(pino({ enabled: false })).fetchFreePromotions();
  return offers[0]?.url;
}

test("作品ページが未公開なら、無料ゲームの一覧ページを使う", async (context) => {
  const url = await fetchStoreUrl(context, {
    productSlug: "[]",
    urlSlug: "holidaysale-mysterygame12-2026",
    catalogNs: { mappings: [] },
  });
  assert.equal(url, "https://store.epicgames.com/ja/free-games");
});

test("productSlug が未公開の値でも、公開ページの対応付けがあれば使う", async (context) => {
  const url = await fetchStoreUrl(context, {
    productSlug: "[]",
    urlSlug: "internal-name",
    catalogNs: { mappings: [{ pageSlug: "published-game" }] },
  });
  assert.equal(url, "https://store.epicgames.com/ja/p/published-game");
});

test("作品ページが公開済みなら、productSlug のページを使う", async (context) => {
  const url = await fetchStoreUrl(context, {
    productSlug: "unbeatable-e0ea49",
    urlSlug: "holidaysale-mysterygame11-2026",
  });
  assert.equal(url, "https://store.epicgames.com/ja/p/unbeatable-e0ea49");
});
