import assert from "node:assert/strict";
import test from "node:test";
import { parseHtml, selectFirst } from "../../../core/markup.js";
import { extractInstagramOgMeta } from "./instagramOgMeta.js";

const SYNTHETIC_HEAD_MIN_BYTES = 160 * 1024;
const PERFORMANCE_ITERATIONS = 10;
// 共有 CI ランナーでの並列実行ゆらぎを避けつつ、重い退行を検知できる上限にする。
const MAX_AVERAGE_ELAPSED_MS = 50;

function referenceExtract(html: string): Record<string, string> {
  const document = parseHtml(html);
  const meta: Record<string, string> = {};
  for (const key of ["og:url", "og:title", "og:description", "og:image"] as const) {
    const value = selectFirst(document, `meta[property="${key}"]`)?.attribs.content
      ?? selectFirst(document, `meta[name="${key}"]`)?.attribs.content;
    if (value) {
      meta[key] = value;
    }
  }
  return meta;
}

test("extractInstagramOgMeta reads meta tags regardless of attribute order, quoting, and case", () => {
  const html = [
    `<META CONTENT="https://www.instagram.com/p/AbCdE/" PROPERTY="og:url">`,
    `<meta content='Title &amp; Caption' property='og:title'>`,
    `<meta property=og:description content=Description>`,
    `<MeTa NaMe="og:image" CoNtEnT="https://cdn.example/a.jpg?x=1&amp;y=2">`,
  ].join("\n");

  assert.deepEqual(extractInstagramOgMeta(html), {
    "og:url": "https://www.instagram.com/p/AbCdE/",
    "og:title": "Title & Caption",
    "og:description": "Description",
    "og:image": "https://cdn.example/a.jpg?x=1&y=2",
  });
});

test("extractInstagramOgMeta ignores meta tags in comments, scripts, styles, and raw text", () => {
  const html = [
    `<!-- <meta property="og:url" content="comment"> -->`,
    `<script><!-- <script></script><meta property="og:title" content="script"></script> -->`,
    `<style>.x::before { content: "<meta property='og:title' content='style'>"; }</style>`,
    `<title><meta property="og:title" content="title"></title>`,
    `<textarea><meta property="og:title" content="textarea"></textarea>`,
    `<noscript><meta property="og:title" content="noscript"></noscript>`,
    `<svg><meta property="og:url" content="https://www.instagram.com/p/AbCdE/">`,
    `<template><meta property="og:description" content="outside-template"></template>`,
    `<meta property="og:title" content="real">`,
  ].join("\n");

  assert.deepEqual(extractInstagramOgMeta(html), {
    "og:url": "https://www.instagram.com/p/AbCdE/",
    "og:title": "real",
    "og:description": "outside-template",
  });
});

test("extractInstagramOgMeta keeps the first matching tag and falls back to name only when content is absent", () => {
  const firstWins = [
    `<meta property="og:title" content="first">`,
    `<meta property="og:title" content="second">`,
    `<meta property="og:url" content="https://www.instagram.com/p/FirstCode/">`,
    `<meta name="og:url" content="https://www.instagram.com/p/SecondCode/">`,
    `<meta name="og:image" content="https://cdn.example/name.jpg">`,
    `<meta property="og:image" content="https://cdn.example/property.jpg">`,
  ].join("");
  assert.deepEqual(extractInstagramOgMeta(firstWins), {
    "og:title": "first",
    "og:url": "https://www.instagram.com/p/FirstCode/",
    "og:image": "https://cdn.example/property.jpg",
  });

  assert.deepEqual(
    extractInstagramOgMeta(
      `<meta property="og:title"><meta property="og:title" content="second"><meta name="og:title" content="fallback">`,
    ),
    { "og:title": "fallback" },
  );
  assert.deepEqual(
    extractInstagramOgMeta(`<meta property="og:title" content=""><meta name="og:title" content="fallback">`),
    {},
  );
  assert.deepEqual(
    extractInstagramOgMeta(`<meta name="og:title"><meta name="og:title" content="second">`),
    {},
  );
});

test("extractInstagramOgMeta decodes HTML character references like parse5", () => {
  const html = [
    `<meta property="og:title" content="A &amp; B &quot;C&quot; &#39;D&#39; &lt;E&gt; &apos;F&apos;">`,
    `<meta property="og:description" content="&#x1f600; &#128; &#0; &copy; &NotEqualTilde; &ampx &amp= &amp">`,
    `<meta name="og:url" content="https://www.instagram.com/p/AbCdE/?a=1&amp;b=2">`,
    `<meta property="og:image" content="https://cdn.example/a.jpg?x=1&NewLine;y=2">`,
  ].join("\n");

  assert.deepEqual(extractInstagramOgMeta(html), {
    "og:title": `A & B "C" 'D' <E> 'F'`,
    "og:description": "\u{1f600} € \ufffd © ≂̸ &ampx &amp= &",
    "og:url": "https://www.instagram.com/p/AbCdE/?a=1&b=2",
    "og:image": "https://cdn.example/a.jpg?x=1\ny=2",
  });
});

test("extractInstagramOgMeta matches parse5 on boundary HTML snippets", () => {
  const snippets = [
    `<meta property="og:title" content="x">`,
    `<META PROPERTY="og:title" CONTENT="X">`,
    `<meta property="og:title" content="unclosed`,
    `<meta property="og:title" content="a\r\nb\u0000c">`,
    `<meta property="og:title" content=a/b>`,
    `<meta property="og:title" content=x/>`,
    `<meta/property="og:title" content="x">`,
    `<meta property="og:title" property="og:url" content="x">`,
    `<meta property="og:title" content="x" content="y">`,
    `<!--><meta property="og:title" content="a">`,
    `<!---><meta property="og:title" content="b">`,
    `<!-- x --!><meta property="og:title" content="c">`,
    `<!-- x -- ><meta property="og:title" content="d">-->`,
    `<script>var x = "</script >";<meta property="og:title" content="s"></script>`,
    `<script><!-- <script></script><meta property="og:title" content="s"> --></script><meta property="og:title" content="r">`,
    `<svg><![CDATA[<meta property="og:title" content="c">]]></svg><meta property="og:title" content="r">`,
    `<svg><meta property="og:title" content="s"></svg><meta property="og:title" content="r">`,
    `<select><meta property="og:title" content="s"></select><meta property="og:title" content="r">`,
    `<select><input><meta property="og:title" content="r"></select>`,
    `<?xml <meta property="og:title" content="p">?>`,
  ];

  for (const html of snippets) {
    assert.deepEqual(extractInstagramOgMeta(html), referenceExtract(html), html);
  }
});

// 比較用の検索は template の中を探さないため、期待値を直接書く
test("extractInstagramOgMeta reads meta tags inside template", () => {
  const html = `<template><meta property="og:title" content="t"></template>`;

  assert.deepEqual(extractInstagramOgMeta(html), { "og:title": "t" });
});

test("extractInstagramOgMeta finishes quickly on a synthetic head larger than 160KB", () => {
  const metaBlock = [
    `<meta property="og:title" content="Just An Egg &#x1f95a; on Instagram: &quot;caption&quot;">`,
    `<meta property="og:image" content="https://scontent.cdninstagram.com/v/egg.jpg?a=1&amp;b=2">`,
    `<meta property="og:url" content="https://www.instagram.com/p/AbCdE/">`,
    `<meta property="og:description" content="60M likes, 4,160 comments - egg on January 4, 2019: &quot;caption&quot;.">`,
  ].join("\n");
  const noise = `<div class="row"><span>Lorem ipsum dolor sit amet.</span><a href="https://example.com/?a=1&amp;b=2">link</a></div>\n`;
  const html = `<!DOCTYPE html><html><head>${metaBlock}<script>${"var x = 1;".repeat(2000)}</script>${noise.repeat(2000)}</head></html>`;
  assert.ok(Buffer.byteLength(html, "utf8") > SYNTHETIC_HEAD_MIN_BYTES);

  const expected = referenceExtract(html);
  assert.deepEqual(extractInstagramOgMeta(html), expected);
  const startedAt = performance.now();
  for (let i = 0; i < PERFORMANCE_ITERATIONS; i += 1) {
    assert.deepEqual(extractInstagramOgMeta(html), expected);
  }
  const averageElapsedMs = (performance.now() - startedAt) / PERFORMANCE_ITERATIONS;
  assert.ok(averageElapsedMs < MAX_AVERAGE_ELAPSED_MS, `average elapsed: ${averageElapsedMs.toFixed(2)}ms`);
});
