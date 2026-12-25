import assert from "node:assert/strict";
import { test } from "node:test";
import { ButtonStyle, ComponentType } from "discord.js";
import { PREVIEW_SHOW_ORIGINAL_ID, PREVIEW_SUMMARY_ID } from "../shared/previewRenderer.js";
import {
  buildWebReplyPayloads,
  loadWebPage,
  sendWebLinkExpansion,
  type WebPreviewBuildResult,
} from "./webLinkExpansion.js";
import type { WebFetchResult, WebPageFetcher } from "./webPageFetcher.js";

const HTML = `<html><head>
  <meta property="og:title" content="Big News">
  <meta property="og:description" content="Something happened.">
  <meta property="og:image" content="https://news.example/cover.png">
  </head><body><article><p>Body</p></article></body></html>`;

function fetcher(html = HTML, contentType = "text/html; charset=utf-8"): WebPageFetcher {
  return async (url) => ({
    status: "ok",
    response: { status: 200, finalUrl: url, contentType, body: Buffer.from(html) },
  });
}

function buttons(components: unknown): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const component = value as Record<string, unknown>;
    if (component.type === ComponentType.Button) found.push(component);
    for (const child of (component.components as unknown[] | undefined) ?? []) visit(child);
  };
  for (const component of components as unknown[]) visit(component);
  return found;
}

void test("treats a too deeply nested page as a request failure", async () => {
  const html = `<html><head><title>Deep</title></head><body>${"<div>".repeat(600)}</body></html>`;
  const target = { url: "https://news.example/deep" };
  await assert.rejects(loadWebPage(target, fetcher(html)), RangeError);
  const [result] = await buildWebReplyPayloads([target], { fetcher: fetcher(html) });
  assert.equal(result?.status, "error");
  if (result?.status !== "error") {
    return;
  }
  assert.equal(result.reason, "request_failed");
});

void test("treats pages over the parsing limits as a request failure", async () => {
  const attributes = Array.from({ length: 257 }, (_, i) => `a${i}`).join(" ");
  const heavyAttributes = `${Array.from({ length: 255 }, (_, i) => `a${i}`).join(" ")} id=0`;
  const pages = [
    `<html><head><title>Attrs</title></head><body><div ${attributes}>x</div></body></html>`,
    `<html><head><title>Weight</title></head><body>`
      + `<p><b ${heavyAttributes}></p>${"<p>x</p>".repeat(775)}</body></html>`,
    `<html><head><title>Work</title></head><body>`
      + `<table>${"x<b></b>".repeat(20_001)}</table></body></html>`,
  ];
  for (const html of pages) {
    const target = { url: "https://news.example/limits" };
    await assert.rejects(loadWebPage(target, fetcher(html)), RangeError);
    const [result] = await buildWebReplyPayloads([target], { fetcher: fetcher(html) });
    assert.equal(result?.status, "error");
    if (result?.status !== "error") {
      continue;
    }
    assert.equal(result.reason, "request_failed");
  }
});

void test("loads pages and reports non-HTML or untitled pages as errors", async () => {
  const target = { url: "https://news.example/post" };
  const ok = await loadWebPage(target, fetcher());
  assert.equal(ok.status, "ok");
  assert.deepEqual(await loadWebPage(target, fetcher(HTML, "application/pdf")), { status: "error", reason: "not_html" });
  assert.deepEqual(await loadWebPage(target, fetcher("<html></html>")), { status: "error", reason: "no_title" });
  assert.deepEqual(
    await loadWebPage(target, async () => ({ status: "error", reason: "http_error", statusCode: 404 })),
    { status: "error", reason: "http_error", statusCode: 404 },
  );
});

void test("builds a Components v2 card with open, show-original and AI summary buttons in order", async () => {
  const [result] = await buildWebReplyPayloads([{ url: "https://news.example/post" }], {
    fetcher: fetcher(),
    translate: async () => ({
      model: "translator",
      translations: {
        title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "大ニュース" },
      },
    }),
  });
  assert.equal(result?.status, "success");
  if (result?.status !== "success") return;
  const container = result.payload.components[0] as { type: number; components: Array<Record<string, unknown>> };
  assert.equal(container.type, ComponentType.Container);
  assert.equal(container.components[0]?.type, ComponentType.MediaGallery);
  assert.match(JSON.stringify(container), /大ニュース/);
  assert.deepEqual(buttons(result.payload.components).map((button) => [button.label, button.style, button.url ?? button.custom_id]), [
    ["リンクを開く", ButtonStyle.Link, "https://news.example/post"],
    ["原文を表示", ButtonStyle.Secondary, PREVIEW_SHOW_ORIGINAL_ID],
    ["AI要約", ButtonStyle.Primary, PREVIEW_SUMMARY_ID],
  ]);
  assert.equal(result.payload.previewState?.document.source, "web");
});

void test("omits the show-original button when nothing was translated", async () => {
  const [result] = await buildWebReplyPayloads([{ url: "https://news.example/post" }], {
    fetcher: fetcher(),
    translate: async () => ({ translations: {} }),
  });
  assert.equal(result?.status, "success");
  if (result?.status !== "success") return;
  assert.deepEqual(buttons(result.payload.components).map((button) => button.label), ["リンクを開く", "AI要約"]);
  assert.equal(result.payload.previewState, undefined);
});

void test("sends only successful cards under stable web keys and saves translated state", async () => {
  const [success] = await buildWebReplyPayloads([{ url: "https://news.example/post" }], {
    fetcher: fetcher(),
    translate: async () => ({
      translations: { title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "大ニュース" } },
    }),
  });
  const sent: Array<{ key: string; payload: Record<string, unknown> }> = [];
  const saved: unknown[] = [];
  await sendWebLinkExpansion({ guildId: "guild", channelId: "channel" } as never, [
    { target: { url: "https://down.example/" }, status: "error", reason: "timeout" },
    success!,
  ], {
    db: {} as never,
    log: { warn() {} },
    replyExpansion: async (_message, key, payload) => {
      sent.push({ key, payload: payload as Record<string, unknown> });
      return { id: "reply-1" } as never;
    },
    saveState: async (_db, state) => { saved.push(state); },
  });
  assert.deepEqual(sent.map((entry) => entry.key), ["web:1"]);
  assert.equal("previewState" in sent[0]!.payload, false);
  assert.equal((saved[0] as { messageId: string }).messageId, "reply-1");
});

void test("sends an open-link fallback card for failed links when failures are included", async () => {
  const sent: Array<{ key: string; payload: unknown }> = [];
  await sendWebLinkExpansion({ guildId: "guild", channelId: "channel" } as never, [
    { target: { url: "https://down.example/page" }, status: "error", reason: "timeout" },
  ], {
    db: {} as never,
    log: { warn() {} },
    replyExpansion: async (_message, key, payload) => { sent.push({ key, payload }); return { id: "reply-1" } as never; },
    saveState: async () => { throw new Error("failure cards have no state"); },
  }, { includeFailures: true });
  assert.deepEqual(sent.map((entry) => entry.key), ["web:0"]);
  const payload = sent[0]!.payload as { components: unknown };
  assert.match(JSON.stringify(payload.components), /down\.example/);
  assert.deepEqual(buttons(payload.components).map((button) => [button.label, button.url]), [
    ["リンクを開く", "https://down.example/page"],
  ]);
});

void test("marks only transient failure cards as retryable", async () => {
  const retries: Array<[string, boolean | undefined]> = [];
  await sendWebLinkExpansion({ guildId: "guild", channelId: "channel" } as never, [
    { target: { url: "https://slow.example/" }, status: "error", reason: "timeout" },
    { target: { url: "https://busy.example/" }, status: "error", reason: "http_error", statusCode: 503 },
    { target: { url: "https://gone.example/" }, status: "error", reason: "http_error", statusCode: 404 },
    { target: { url: "https://file.example/" }, status: "error", reason: "not_html" },
  ], {
    db: {} as never,
    log: { warn() {} },
    replyExpansion: async (_message, key, _payload, _quoted, options) => {
      retries.push([key, options?.retry]);
      return { id: key } as never;
    },
  }, { includeFailures: true });
  assert.deepEqual(retries, [["web:0", true], ["web:1", true], ["web:2", false], ["web:3", false]]);
});

void test("reports the ready prefix and keeps a failed result in order", async () => {
  const gates = new Map<string, (result: WebFetchResult) => void>();
  const fetcher: WebPageFetcher = (url) => new Promise<WebFetchResult>((resolve) => {
    gates.set(url, resolve);
  });
  const ok = (url: string, title: string): WebFetchResult => ({
    status: "ok",
    response: {
      status: 200,
      finalUrl: url,
      contentType: "text/html",
      body: Buffer.from(`<title>${title}</title>`),
    },
  });
  const updates: string[][] = [];
  const pending = buildWebReplyPayloads([
    { url: "https://a.example/" },
    { url: "https://b.example/" },
    { url: "https://c.example/" },
  ], {
    fetcher,
    onInitial: (results) => {
      updates.push(results.map((result) => `${result.target.url}:${result.status}`));
    },
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  };
  assert.deepEqual(updates, [], "no callback before a prefix link resolves");
  gates.get("https://a.example/")!(ok("https://a.example/", "A"));
  await flush();
  assert.deepEqual(updates, [["https://a.example/:success"]]);
  gates.get("https://c.example/")!(ok("https://c.example/", "C"));
  await flush();
  assert.deepEqual(
    updates,
    [["https://a.example/:success"]],
    "a later link waits for the earlier links",
  );
  gates.get("https://b.example/")!({ status: "error", reason: "timeout" });
  await flush();
  assert.deepEqual(updates, [
    ["https://a.example/:success"],
    [
      "https://a.example/:success",
      "https://b.example/:error",
      "https://c.example/:success",
    ],
  ]);
  const results: WebPreviewBuildResult[] = await pending;
  assert.deepEqual(results.map((result) => result.status), ["success", "error", "success"]);
});

void test("collects links beyond the fetch cap into one overflow card only when failures are included", async () => {
  const sent: Array<{ key: string; payload: unknown }> = [];
  const deps = {
    db: {} as never,
    log: { warn() {} },
    replyExpansion: async (_message: unknown, key: string, payload: unknown) => { sent.push({ key, payload }); return { id: key } as never; },
  };
  const overflow = [{ url: "https://d.example/x" }, { url: "https://e.example/y" }];
  await sendWebLinkExpansion({ guildId: "guild" } as never, [], deps, { overflow });
  assert.equal(sent.length, 0);
  await sendWebLinkExpansion({ guildId: "guild" } as never, [], deps, { includeFailures: true, overflow });
  assert.deepEqual(sent.map((entry) => entry.key), ["web:overflow"]);
  const text = JSON.stringify(sent[0]!.payload);
  assert.match(text, /ほかのリンク/);
  assert.match(text, /\[d\.example\]\(<https:\/\/d\.example\/x>\)/);
  assert.match(text, /e\.example/);
});
