import assert from "node:assert/strict";
import { test } from "node:test";
import { isHtmlContentType } from "./webPageFetcher.js";
import {
  collectWebReplyTargets,
  decodeHtml,
  extractWebLinks,
  parseWebPageHtml,
  parseWebUrl,
  webPreviewToDocument,
} from "./webPreviewSource.js";

const TEST_MAX_HTML_DEPTH = 512;
const TEST_MAX_SCAN_CHARS = 600_000;
const TEST_MAX_HTML_ATTRIBUTES_PER_TAG = 256;
const TEST_MAX_CREATED_ELEMENT_WEIGHT = 200_000;
const TEST_MAX_CHILDREN_LIST_WORK = 200_000_000;
const TEST_WEIGHT_HEAVY_TAG_COUNT = 778;
const TEST_WEIGHT_PLAIN_ELEMENT_COUNT = TEST_MAX_CREATED_ELEMENT_WEIGHT - 4
  - TEST_WEIGHT_HEAVY_TAG_COUNT * (1 + TEST_MAX_HTML_ATTRIBUTES_PER_TAG);
const TEST_FOSTER_SIBLING_COUNT = 4_987;
const TEST_FOSTER_INSERTION_COUNT = 15_625;
const TEST_DETACH_CHILD_COUNT = 20_000;

function nodeBoundaryHtml(outerBrs: number): string {
  const head = `<html><head><title>T</title><meta property="og:title" content="OG">`
    + `<meta property="og:description" content="D">`
    + `<meta property="og:image" content="https://e.example/i.png"></head><body>`;
  const nested = "<blockquote>".repeat(509) + "<br>".repeat(724) + "x"
    + "</blockquote>".repeat(509);
  return `${head}<article>${nested}${"<br>".repeat(outerBrs)}`
    + `<p>${"a".repeat(12_000)}</p></article></body></html>`;
}

function charBoundaryHtml(spaceCount: number): string {
  const head = `<html><head><title>T</title><meta property="og:title" content="OG">`
    + `<meta property="og:description" content="D">`
    + `<meta property="og:image" content="https://e.example/i.png"></head><body>`;
  return `${head}${" ".repeat(spaceCount)}x</body></html>`;
}

function tagAttributes(count: number): string {
  return Array.from({ length: count }, (_, i) => `a${i}`).join(" ");
}

function weightBoundaryHtml(extraElements: number): string {
  const heavyTag = `<i ${tagAttributes(TEST_MAX_HTML_ATTRIBUTES_PER_TAG)}></i>`;
  const plainElements = "<i></i>".repeat(TEST_WEIGHT_PLAIN_ELEMENT_COUNT + extraElements);
  return `<html><head><title>Weight</title></head><body>`
    + `${heavyTag.repeat(TEST_WEIGHT_HEAVY_TAG_COUNT)}${plainElements}</body></html>`;
}

function clonedFormattingHtml(paragraphCount: number): string {
  const attributes = `${Array.from({ length: 255 }, (_, i) => `a${i}`).join(" ")} id=0`;
  return `<html><head><title>Clone</title></head><body>`
    + `<p><b ${attributes}></p>${"<p>x</p>".repeat(paragraphCount)}</body></html>`;
}

function childrenListWorkBoundaryHtml(extraInsertion: boolean): string {
  const siblings = "<br>".repeat(TEST_FOSTER_SIBLING_COUNT);
  const insertions = "<i>x</i>".repeat(TEST_FOSTER_INSERTION_COUNT);
  return `<html><head><title>Work</title></head><body>${siblings}`
    + `<table>${insertions}${extraInsertion ? "<i>x</i>" : ""}</table></body></html>`;
}

void test("extracts https links but skips links wrapped in angle brackets", () => {
  assert.deepEqual(extractWebLinks([
    "見て https://example.com/a。",
    "<https://example.com/suppressed>",
    "http://example.com/plain",
    "[記事](https://example.com/masked)",
    "**https://example.com/bold**",
  ].join(" ")), [
    "https://example.com/a",
    "https://example.com/masked",
    "https://example.com/bold",
  ]);
});

void test("leaves links with dedicated or native expansions to their own handlers", () => {
  for (const url of [
    "https://x.com/user/status/1",
    "https://www.youtube.com/watch?v=abc",
    "https://youtu.be/abc",
    "https://www.tiktok.com/@u/video/1",
    "https://www.instagram.com/p/abc/",
    "https://github.com/octo/hello",
    "https://store.steampowered.com/app/10/",
    "https://discord.com/channels/1/2/3",
    "https://cdn.discordapp.com/attachments/1/2/a.txt",
    "https://tenor.com/view/cat-123",
    "https://open.spotify.com/track/abc",
    "https://example.com/photo.JPG",
    "https://example.com:8443/admin",
    "https://user:pass@example.com/",
    "https://localhost-without-dot/",
    `https://example.com/${"a".repeat(520)}`,
  ]) {
    assert.equal(parseWebUrl(url), null, url);
  }
  assert.deepEqual(parseWebUrl("https://news.example.jp/article/1#comments"), { url: "https://news.example.jp/article/1" });
  assert.deepEqual(parseWebUrl("https://notgithub.com/octo"), { url: "https://notgithub.com/octo" });
});

void test("deduplicates targets and keeps up to twenty of them", () => {
  assert.deepEqual(collectWebReplyTargets([
    "https://a.example/1", "https://a.example/1#x", "https://b.example/", "https://c.example/", "https://d.example/",
  ]).map((target) => target.url), ["https://a.example/1", "https://b.example/", "https://c.example/", "https://d.example/"]);
  assert.equal(collectWebReplyTargets(Array.from({ length: 30 }, (_, i) => `https://s${i}.example/`)).length, 20);
});

void test("decodes Shift_JIS pages using the meta charset", () => {
  const html = Buffer.concat([
    Buffer.from('<html><head><meta charset="Shift_JIS"><title>', "latin1"),
    Buffer.from([0x82, 0xa0]), // 「あ」
    Buffer.from("</title></head></html>", "latin1"),
  ]);
  assert.match(decodeHtml(html, "text/html"), /<title>あ<\/title>/);
  assert.match(decodeHtml(Buffer.from("<title>い</title>"), "text/html; charset=bogus-charset"), /い/);
  assert.equal(isHtmlContentType("text/html; charset=utf-8"), true);
  assert.equal(isHtmlContentType("application/pdf"), false);
});

void test("parses OGP metadata and the main article text", () => {
  const html = `<!doctype html><html><head>
    <title>Fallback title</title>
    <meta property="og:title" content="  Big   News  ">
    <meta property="og:description" content="Something happened.">
    <meta property="og:site_name" content="Example News">
    <meta property="og:image" content="/images/cover.png">
    <meta property="og:image:alt" content="Cover">
    </head><body>
    <nav><p>Menu item that should be ignored</p></nav>
    <article><h1>Big News</h1><p>${"First paragraph. ".repeat(10)}</p><p>Second paragraph.</p></article>
    <script>var ignored = true;</script>
    </body></html>`;
  const page = parseWebPageHtml(html, "https://news.example/post", "https://www.news.example/post?ref=1");
  assert.ok(page);
  assert.equal(page.title, "Big News");
  assert.equal(page.description, "Something happened.");
  assert.equal(page.siteName, "Example News");
  assert.equal(page.imageUrl, "https://www.news.example/images/cover.png");
  assert.equal(page.imageAlt, "Cover");
  assert.equal(page.largeImage, true);
  assert.match(page.text, /First paragraph/);
  assert.match(page.text, /Second paragraph/);
  assert.doesNotMatch(page.text, /Menu item|ignored = true/);
  assert.equal(page.url, "https://news.example/post");
});

void test("uses fallbacks, small thumbnails for summary cards, and rejects pages without a title", () => {
  const page = parseWebPageHtml(`<html><head><title>Plain page</title>
    <meta name="description" content="Desc">
    <meta name="twitter:card" content="summary">
    <meta name="twitter:image" content="http://insecure.example/a.png">
    </head><body><p>short</p></body></html>`, "https://plain.example/");
  assert.ok(page);
  assert.equal(page.title, "Plain page");
  assert.equal(page.description, "Desc");
  assert.equal(page.imageUrl, undefined);
  assert.equal(page.largeImage, false);
  assert.equal(page.text, "short");
  assert.equal(parseWebPageHtml("<html><body>no title</body></html>", "https://none.example/"), null);
});

void test("prefers property meta over name meta and keeps the key order", () => {
  const page = parseWebPageHtml(`<html><head>
    <title>Fallback Title</title>
    <meta name="og:title" content="Name Title">
    <meta property="og:title" content="Property Title">
    <meta property="og:description" content="">
    <meta name="og:description" content="Ignored Empty Property">
    <meta name="twitter:description" content="Twitter Description">
    <meta name="og:site_name" content="Name Site">
    <meta property="og:site_name" content="Property Site">
    <meta property="og:image:secure_url" content="   ">
    <meta property="og:image" content="https://images.example/cover.png">
    <meta property="og:image:alt">
    <meta name="og:image:alt" content="Cover Alt">
    <meta name="twitter:card" content="summary">
    </head><body><p>Body</p></body></html>`, "https://news.example/post");
  assert.ok(page);
  assert.equal(page.title, "Property Title");
  assert.equal(page.description, "Twitter Description");
  assert.equal(page.siteName, "Property Site");
  assert.equal(page.imageUrl, "https://images.example/cover.png");
  assert.equal(page.imageAlt, "Cover Alt");
  assert.equal(page.largeImage, false);
});

void test("ignores a second meta when the first content is empty and falls back to title", () => {
  const page = parseWebPageHtml(`<html><head>
    <title>Fallback Title</title>
    <meta property="og:title" content="  ">
    <meta property="og:title" content="Second Title">
    <meta name="og:title" content="Name Title">
    </head><body><p>Body</p></body></html>`, "https://news.example/post");
  assert.ok(page);
  assert.equal(page.title, "Fallback Title");
});

void test("caps the extracted text and keeps nested blocks as separate lines", () => {
  const nested = parseWebPageHtml(`<html><head><title>T</title></head><body><article>
    <blockquote>Outer<p>Inner</p></blockquote>
    <ul><li>Parent<ul><li>Child</li></ul></li></ul>
    </article></body></html>`, "https://news.example/post");
  assert.ok(nested);
  assert.equal(nested.text, "OuterInner\nInner\nParentChild\nChild");

  const longParagraph = "あ".repeat(100);
  const long = parseWebPageHtml(`<html><head><title>T</title></head><body><article>${
    Array.from({ length: 300 }, () => `<p>${longParagraph}</p>`).join("")
  }</article></body></html>`, "https://news.example/post");
  assert.ok(long);
  const expected = Array.from({ length: 300 }, () => longParagraph).join("\n").slice(0, 12_000);
  assert.equal(long.text.length, 12_000);
  assert.equal(long.text, expected);
});

void test("selects article, then main, role main, and body", () => {
  const longText = "本文".repeat(120);
  const short = "short";
  const articleWins = parseWebPageHtml(`<html><head><title>T</title></head><body>
    <main><p>${"main".repeat(100)}</p></main>
    <article><p>${longText}</p></article>
    </body></html>`, "https://news.example/post");
  assert.ok(articleWins);
  assert.equal(articleWins.text, longText);

  const shortArticleFallsToMain = parseWebPageHtml(`<html><head><title>T</title></head><body>
    <article><p>${short}</p></article>
    <main><p>${longText}</p></main>
    <p>${"body".repeat(100)}</p>
    </body></html>`, "https://news.example/post");
  assert.ok(shortArticleFallsToMain);
  assert.equal(shortArticleFallsToMain.text, longText);

  const roleMainUsed = parseWebPageHtml(`<html><head><title>T</title></head><body>
    <div role="main"><p>${longText}</p></div>
    <p>${"body".repeat(100)}</p>
    </body></html>`, "https://news.example/post");
  assert.ok(roleMainUsed);
  assert.equal(roleMainUsed.text, longText);

  const bodyUsed = parseWebPageHtml(`<html><head><title>T</title></head><body>
    <nav><article><p>${"nav".repeat(100)}</p></article></nav>
    <header><p>head</p></header>
    <p>${longText}</p>
    <footer><p>foot</p></footer>
    </body></html>`, "https://news.example/post");
  assert.ok(bodyUsed);
  assert.equal(bodyUsed.text, longText);
});

void test("builds an article card document with the large image above the text", () => {
  const document = webPreviewToDocument({
    url: "https://news.example/post",
    title: "Big News",
    description: "Something happened.",
    siteName: "Example News",
    imageUrl: "https://news.example/cover.png",
    largeImage: true,
    text: "body",
  });
  assert.equal(document.source, "web");
  assert.equal(document.openLabel, "リンクを開く");
  assert.equal(document.summaryAction, true);
  assert.deepEqual(document.blocks.map((block) => block.type), ["media", "text"]);
  const text = document.blocks[1];
  assert.ok(text?.type === "text");
  assert.equal(text.thumbnailUrl, undefined);
  assert.deepEqual(text.lines.map((line) => line.parts.map((part) => part.translationKey ?? null)), [["title"], ["description"], [null]]);
  assert.equal(text.lines[2]?.parts[0]?.text, "Example News · news.example");

  const small = webPreviewToDocument({
    url: "https://news.example/post", title: "T", imageUrl: "https://news.example/icon.png", largeImage: false, text: "",
  });
  assert.deepEqual(small.blocks.map((block) => block.type), ["text"]);
  assert.equal(small.blocks[0]?.type === "text" ? small.blocks[0].thumbnailUrl : undefined, "https://news.example/icon.png");
});

void test("accepts nesting at the depth limit and rejects one level deeper", () => {
  const atLimit = `<html><head><title>Depth</title></head><body>${
    "<div>".repeat(TEST_MAX_HTML_DEPTH - 2)
  }x${"</div>".repeat(TEST_MAX_HTML_DEPTH - 2)}</body></html>`;
  const overLimit = `<html><head><title>Depth</title></head><body>${
    "<div>".repeat(TEST_MAX_HTML_DEPTH - 1)
  }x${"</div>".repeat(TEST_MAX_HTML_DEPTH - 1)}</body></html>`;

  // 上限ちょうどは読み込めて、1段深いと失敗する。繰り返しても深さの数え上げが残らない
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const page = parseWebPageHtml(atLimit, "https://depth.example/");
    assert.ok(page);
    assert.equal(page.title, "Depth");
    assert.equal(page.text, "x");
    assert.throws(() => parseWebPageHtml(overLimit, "https://depth.example/"), RangeError);
  }
});

void test("stops scanning at the node limit and keeps the card metadata", () => {
  // 深さ509段と内側の<br>724個で499,556ノード。外側の<br>444個でちょうど500,000ノードになる
  const exact = parseWebPageHtml(nodeBoundaryHtml(444), "https://node.example/");
  assert.ok(exact);
  assert.equal(
    exact.text,
    `${"x" + "\nx".repeat(508)}\n${"a".repeat(12_000 - 1017 - 1)}`,
  );
  assert.equal(exact.title, "OG");
  assert.equal(exact.description, "D");
  assert.equal(exact.imageUrl, "https://e.example/i.png");

  // 上限を1ノード超えると、最後の本文ブロックを読む時間がなくなる
  const over = parseWebPageHtml(nodeBoundaryHtml(445), "https://node.example/");
  assert.ok(over);
  assert.equal(over.text, "x" + "\nx".repeat(508));
  assert.equal(over.title, "OG");
  assert.equal(over.description, "D");
  assert.equal(over.imageUrl, "https://e.example/i.png");
});

void test("stops scanning at the character limit and keeps the card metadata", () => {
  const exact = parseWebPageHtml(
    charBoundaryHtml(TEST_MAX_SCAN_CHARS - 1),
    "https://char.example/",
  );
  assert.ok(exact);
  assert.equal(exact.text, "x");
  assert.equal(exact.title, "OG");
  assert.equal(exact.description, "D");
  assert.equal(exact.imageUrl, "https://e.example/i.png");

  // 空白が1文字増えると、末尾の x を読む前に文字数の上限へ達する
  const over = parseWebPageHtml(
    charBoundaryHtml(TEST_MAX_SCAN_CHARS),
    "https://char.example/",
  );
  assert.ok(over);
  assert.equal(over.text, "");
  assert.equal(over.title, "OG");
  assert.equal(over.description, "D");
  assert.equal(over.imageUrl, "https://e.example/i.png");
});

void test("shares the scan limits across content root candidates", () => {
  const shortArticle = " ".repeat(400_000) + "a".repeat(150);
  const main = " ".repeat(300_000) + "b".repeat(150);
  const page = parseWebPageHtml(
    `<html><head><title>T</title></head><body><article>${shortArticle}</article>`
      + `<main>${main}</main></body></html>`,
    "https://candidates.example/",
  );
  assert.ok(page);
  assert.equal(page.text, "a".repeat(150));

  // 後の候補で途中までの本文を集めたときは、その時点の本文を返す
  const partialMain = `${"b".repeat(100)}${" ".repeat(TEST_MAX_SCAN_CHARS)}c`;
  const partial = parseWebPageHtml(
    `<html><head><title>T</title></head><body><article>${"a".repeat(150)}</article>`
      + `<main>${partialMain}</main></body></html>`,
    "https://candidates.example/",
  );
  assert.ok(partial);
  assert.equal(partial.text, "b".repeat(100));
});

void test("accepts attributes at the tag limit and rejects one more on start and end tags", () => {
  const atLimit = tagAttributes(TEST_MAX_HTML_ATTRIBUTES_PER_TAG);
  const overLimit = tagAttributes(TEST_MAX_HTML_ATTRIBUTES_PER_TAG + 1);
  const head = `<html><head><title>Attrs</title></head><body>`;
  const tail = `</body></html>`;

  // 上限ちょうどの属性は、開始タグでも終了タグでも読み込める
  for (const body of [
    `<div ${atLimit}>x</div>`,
    `<div>x</div ${atLimit}>`,
  ]) {
    const page = parseWebPageHtml(`${head}${body}${tail}`, "https://attrs.example/");
    assert.ok(page);
    assert.equal(page.title, "Attrs");
    assert.equal(page.text, "x");
  }

  // parse5 の Tokenizer が属性を数える _leaveAttrName を呼び続けることも確かめる
  // parse5 の更新で呼ばれなくなると、上限を1つ超える次の2つが失敗しなくなる
  assert.throws(
    () => parseWebPageHtml(`${head}<div ${overLimit}>x</div>${tail}`, "https://attrs.example/"),
    RangeError,
  );
  assert.throws(
    () => parseWebPageHtml(`${head}<div>x</div ${overLimit}>${tail}`, "https://attrs.example/"),
    RangeError,
  );
});

void test("accepts created element weight at the limit and rejects one more", () => {
  // 上限ちょうどは読み込めて、1つ超えると失敗する
  const atLimit = parseWebPageHtml(weightBoundaryHtml(0), "https://weight.example/");
  assert.ok(atLimit);
  assert.equal(atLimit.title, "Weight");
  assert.throws(
    () => parseWebPageHtml(weightBoundaryHtml(1), "https://weight.example/"),
    RangeError,
  );
});

void test("counts attributes when formatting elements are cloned", () => {
  // 属性を含む要素の量も、作った量として数える
  const atLimit = parseWebPageHtml(clonedFormattingHtml(774), "https://clone.example/");
  assert.ok(atLimit);
  assert.equal(atLimit.title, "Clone");
  assert.throws(
    () => parseWebPageHtml(clonedFormattingHtml(775), "https://clone.example/"),
    RangeError,
  );
});

void test("accepts child list work at the limit and rejects one more", () => {
  // 上限ちょうどは読み込めて、1つ超えると失敗する
  assert.equal(
    TEST_FOSTER_SIBLING_COUNT * TEST_FOSTER_INSERTION_COUNT
      + (TEST_FOSTER_INSERTION_COUNT * (TEST_FOSTER_INSERTION_COUNT + 1)) / 2,
    TEST_MAX_CHILDREN_LIST_WORK,
  );
  const atLimit = parseWebPageHtml(childrenListWorkBoundaryHtml(false), "https://work.example/");
  assert.ok(atLimit);
  assert.equal(atLimit.title, "Work");
  assert.throws(
    () => parseWebPageHtml(childrenListWorkBoundaryHtml(true), "https://work.example/"),
    RangeError,
  );
});

void test("counts child list work when detaching nodes", () => {
  // 子要素を外すときの処理量も数える
  const html = `<html><head><title>Detach</title></head><body>`
    + `<a><p>${"<br>".repeat(TEST_DETACH_CHILD_COUNT)}</a></p></body></html>`;
  assert.throws(() => parseWebPageHtml(html, "https://detach.example/"), RangeError);
});
