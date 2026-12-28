import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectSteamReplyTargets,
  extractSteamLinks,
  parseSteamUrl,
  steamPreviewToDocument,
} from "./steamPreviewSource.js";
import type { SteamPagePreview } from "../../steam/steamStoreParsing.js";
import { extractSteamLinksFromMessage } from "../shared/linkExtraction.js";

const ASCII_LENGTH_2000 = 2_000;
const DOT_PAIR_COUNT_2000 = 1_000;
const LONG_TEXT_LENGTH = 4_096;
const LONG_DOT_PAIR_COUNT = 2_048;
const LONG_EMBED_COUNT = 10;
const MAX_LONG_INPUT_ELAPSED_MS = 50;

test("Steam URLを公式ドメインだけ正規化し、重複除去して最大5件に制限する", () => {
  assert.deepEqual(extractSteamLinks([
    "store.steampowered.com/app/730/?utm_source=x",
    "https://store.steampowered.com/app/730/Counter_Strike_2/",
    "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
    "https://help.steampowered.com/en/",
    "https://a.steampowered.com/path",
    "https://store.steampowered.com/app/1/",
    "https://store.steampowered.com/app/2/",
    "https://store.steampowered.com/app/3/",
    "https://store.steampowered.com/app/4/",
  ].join(" ")).length, 9);

  assert.deepEqual(parseSteamUrl("https://store.steampowered.com/app/730/Counter_Strike_2/?cc=jp"), {
    canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
    appid: "730",
  });
  assert.deepEqual(extractSteamLinks('紹介文 <a href="https://store.steampowered.com/app/730/">Steam</a>'), [
    "https://store.steampowered.com/app/730/",
  ]);
  assert.equal(parseSteamUrl("https://example.com/https://store.steampowered.com/app/1/"), null);

  const targets = collectSteamReplyTargets([
    "https://store.steampowered.com/app/730/Counter_Strike_2/?utm_source=x",
    "https://store.steampowered.com/app/730/Counter_Strike_2/",
    "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
    "https://help.steampowered.com/en/",
    "https://a.steampowered.com/path",
    "https://store.steampowered.com/app/1/",
    "https://store.steampowered.com/app/2/",
  ]);
  assert.equal(targets.length, 5);
  assert.deepEqual(targets.map((target) => target.appid), ["730", undefined, undefined, undefined, "1"]);
  assert.equal(new Set(targets.map((target) => target.canonicalUrl)).size, 5);
});

test("Steamプレビュー文書はタイトルを翻訳対象にせず、価格・評価・Clientボタンを保持する", () => {
  const preview: SteamPagePreview = {
    canonicalUrl: "https://store.steampowered.com/app/730/Counter_Strike_2/",
    appid: "730",
    title: "Counter-Strike 2",
    body: "A competitive tactical shooter.",
    price: { kind: "paid", usd: 9.99 },
    rating: { label: "Mostly Positive", percent: 76, reviewCount: 78_889 },
    imageUrl: "https://cdn.example.test/header.jpg",
  };

  const document = steamPreviewToDocument(preview, 150.15015015015015);
  assert.equal(document.source, "steam");
  assert.deepEqual(document.secondaryAction, {
    label: "Steam Clientで開く",
    url: "https://ciellllllllll.github.io/L4Discord_Bot/open-client/?steam=730",
  });

  const parts = document.blocks
    .filter((block) => block.type === "text")
    .flatMap((block) => block.lines.flatMap((line) => line.parts));
  assert.equal(parts.find((part) => part.text === "Counter-Strike 2")?.translationKey, undefined);
  assert.equal(parts.some((part) => part.translationKey === "body"), true);
  assert.equal(parts.some((part) => part.translationKey === "rating"), true);
  assert.equal(parts.some((part) => part.text.includes("¥1,500円 ($9.99)")), true);
  assert.equal(
    steamPreviewToDocument({ ...preview, appid: undefined }, 150).secondaryAction,
    undefined,
  );
  assert.equal(
    steamPreviewToDocument(preview, null).blocks.some((block) => block.type === "text" && block.lines.some((line) => line.parts.some((part) => part.text.includes("為替未取得")))),
    true,
  );
  assert.equal(
    steamPreviewToDocument(preview, 0).blocks.some((block) => block.type === "text" && block.lines.some((line) => line.parts.some((part) => part.text.includes("為替未取得")))),
    true,
  );

  const freeDocument = steamPreviewToDocument({
    ...preview,
    price: { kind: "free" },
  }, 150);
  assert.equal(
    freeDocument.blocks.some((block) => block.type === "text" && block.lines.some((line) => line.parts.some((part) => part.text === "無料"))),
    true,
  );

  const unknownDocument = steamPreviewToDocument({
    ...preview,
    price: { kind: "unknown" },
  }, 150);
  assert.equal(
    unknownDocument.blocks.some((block) => block.type === "text" && block.lines.some((line) => line.parts.some((part) => part.text === "不明"))),
    true,
  );
});

test("Steamドメインを含まない長い空白なしASCIIでも抽出を線形時間で終える", () => {
  assert.deepEqual(extractSteamLinks("a".repeat(ASCII_LENGTH_2000)), []);
  assert.deepEqual(extractSteamLinks(".".repeat(ASCII_LENGTH_2000)), []);
  assert.deepEqual(extractSteamLinks("a.".repeat(DOT_PAIR_COUNT_2000)), []);

  const message = {
    content: "",
    embeds: Array.from(
      { length: LONG_EMBED_COUNT },
      () => ({ description: "a".repeat(LONG_TEXT_LENGTH) }),
    ),
  };
  const startedAt = performance.now();

  assert.deepEqual(extractSteamLinksFromMessage(message as never), []);
  assert.ok(performance.now() - startedAt < MAX_LONG_INPUT_ELAPSED_MS);
});

test("長いASCIIやドット列にSteamドメインが続く文章でもURLを線形時間で抽出する", () => {
  const longDotted = "a.".repeat(LONG_DOT_PAIR_COUNT) + "steampowered.com/app/730/";
  assert.deepEqual(extractSteamLinks(longDotted), [longDotted]);
  assert.deepEqual(
    extractSteamLinks("a".repeat(LONG_TEXT_LENGTH) + " steampowered.com/app/730/"),
    ["steampowered.com/app/730/"],
  );
  assert.deepEqual(
    extractSteamLinks("a".repeat(LONG_TEXT_LENGTH) + "steampowered.com/app/730/"),
    [],
  );

  const longPath = `steampowered.com/${"a.".repeat(LONG_DOT_PAIR_COUNT)}a`;
  assert.deepEqual(extractSteamLinks(longPath), [longPath]);
  assert.deepEqual(extractSteamLinks(`${longPath}\u3000next`), [longPath]);
});

test("Steam URLの境界・大文字小文字・サブドメイン・終端文字の扱いを保つ", () => {
  assert.deepEqual(extractSteamLinks("xstore.steampowered.com/app/730/"), [
    "xstore.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("あstore.steampowered.com/app/730/"), []);
  assert.deepEqual(extractSteamLinks("(store.steampowered.com/app/730/)"), [
    "store.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("<store.steampowered.com/app/730/>"), [
    "store.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks('"https://store.steampowered.com/app/730/"'), [
    "https://store.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("https://store.steampowered.com/app/730/。"), [
    "https://store.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("https://store.steampowered.com/app/730/）"), [
    "https://store.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("HTTPS://STORE.STEAMPOWERED.COM/app/730/"), [
    "HTTPS://STORE.STEAMPOWERED.COM/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("https://a.b-c.steampowered.com/app/730/"), [
    "https://a.b-c.steampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("https://steamcommunity.com/sharedfiles/filedetails/?id=1"), [
    "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
  ]);
  assert.deepEqual(extractSteamLinks("steamcommunity.com/sharedfiles/filedetails/?id=1"), [
    "steamcommunity.com/sharedfiles/filedetails/?id=1",
  ]);
  assert.deepEqual(extractSteamLinks("https://ſteampowered.com/app/730/"), [
    "https://ſteampowered.com/app/730/",
  ]);
  assert.deepEqual(extractSteamLinks("https://steamcommunity.com/\u3000next"), []);
  assert.deepEqual(extractSteamLinks("https://steamcommunity.com/"), []);
  assert.deepEqual(extractSteamLinks("https://steamcommunity.com"), []);
  assert.deepEqual(extractSteamLinks("store.steampowered.com.evil/x"), []);
  assert.deepEqual(extractSteamLinks("a.steampowered.com/x.steampowered.com/y"), [
    "a.steampowered.com/x.steampowered.com/y",
  ]);
  assert.deepEqual(
    extractSteamLinks("https://store.steampowered.com/app/730/ https://steamcommunity.com/id/1/"),
    ["https://store.steampowered.com/app/730/", "https://steamcommunity.com/id/1/"],
  );
  assert.deepEqual(
    extractSteamLinks("https://example.com/https://store.steampowered.com/app/1/"),
    ["https://store.steampowered.com/app/1/"],
  );
});
