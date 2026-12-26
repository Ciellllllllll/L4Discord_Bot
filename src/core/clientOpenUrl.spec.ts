import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildEpicClientOpenUrl, buildSteamClientOpenUrl } from "./clientOpenUrl.js";

const pageHtml = readFileSync(
  new URL("../../docs/open-client/index.html", import.meta.url),
  "utf8",
);

/** 中継ページのスクリプトを実行し、ページが移動しようとした URL を返す */
function openPage(pageUrl: string): string {
  const script = /<script>([\s\S]*)<\/script>/.exec(pageHtml)?.[1];
  assert.ok(script);

  const location = { search: new URL(pageUrl).search, href: pageUrl };
  const document = { getElementById: () => ({}) };
  runInNewContext(script, { location, document, URLSearchParams });
  return location.href;
}

test("Steam のボタンの URL から、クライアントのストアページが開く", () => {
  assert.equal(openPage(buildSteamClientOpenUrl("730")), "steam://store/730");
});

test("Epic のボタンの URL から、Launcher の同じストアページが開く", () => {
  const cases = [
    ["https://store.epicgames.com/ja/p/free-game", "ja/p/free-game"],
    ["https://store.epicgames.com/ja/p/game%2Fdlc", "ja/p/game%2Fdlc"],
    ["https://store.epicgames.com/ja/free-games", "ja/free-games"],
  ] as const;

  for (const [storeUrl, path] of cases) {
    assert.equal(
      openPage(buildEpicClientOpenUrl(storeUrl)),
      `com.epicgames.launcher://store/${path}`,
    );
  }
});

test("中継ページは、想定外の値では移動しない", () => {
  const queries = ["", "?steam=730/../x", "?steam=javascript:1", "?epic=//evil.test", "?epic=p/a?b=c"];
  for (const query of queries) {
    const pageUrl = `https://example.test/${query}`;
    assert.equal(openPage(pageUrl), pageUrl);
  }
});
